import { issuedMonthOfAccessKey } from '../../../../shared/src/acquisition-reform.js';
import { businessDateOf, DEFAULT_BUSINESS_TIME_ZONE, isBusinessTimeZone } from '../../../../shared/src/business-date.js';
import { toCents } from '../../../../shared/src/money.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';

import { FinanceLedgerService, financeDocumentIdFor } from '../../finance/ledger/ledger.service.js';
import { CTE_XML_ROOTS, NFE_XML_ROOTS, NFSE_XML_ROOTS, tryParseFiscalXmlTree } from '../archive/xml-inspector.js';
import { generatesFinancialEffect } from '../issuance/financial-effects.js';
import { isOpenManualReceiptDbError } from '../../purchases/payables/open-manual-receipts.js';
import { readNoteAmountDue } from './reform-xml.js';
import { reformCharges } from '../tax-rules/index.js';
import { readBefore } from './read-before.js';

import type { NoteAmountDue } from '../../../../shared/src/acquisition-reform.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FiscalXmlNode, FiscalXmlTree } from '../archive/xml-inspector.js';
import type { FinanceLedgerServiceDeps } from '../../finance/ledger/ledger.service.js';

/**
 * F4-F3 (REQ-F4-014): nota RECEBIDA → CONTA A PAGAR sugerida.
 *
 * - `suggestPayable`: lê as duplicatas do XML guardado (`cobr/dup`: número, vencimento, valor) e devolve a sugestão; sem
 *   duplicata no XML (ou sem XML), uma parcela pelo valor da nota na data da emissão. Fornecedor pelo CNPJ do emitente (ainda
 *   não cadastrado: aparece "será cadastrado"). Boleto do DDA do mesmo fornecedor com o valor de uma parcela ou do total: só
 *   SUGESTÃO de vínculo (quem liga é a tela do DDA; nunca dois títulos).
 * - `createPayable`: cria o título A PAGAR pelo `FinanceLedgerService` da F3 com a origem `nota_recebida` (canal `fiscal`),
 *   categoria e centro escolhidos pela pessoa, as parcelas da sugestão (ou as informadas, que precisam somar o mesmo total),
 *   e liga a nota à conta (`fiscal_received_documents.payable_document_id`, que o banco não deixa trocar). Uma conta por nota:
 *   outra chave → 409 `PAYABLE_ALREADY_CREATED`; a mesma chave e o mesmo corpo → a mesma conta (`replayed`). Fornecedor
 *   inexistente → cadastrado como PJ (ou PF, se o emitente for CPF) com os dados do XML, papel fornecedor.
 * - Nota desconhecida ou "operação não realizada" pelo destinatário, cancelada, denegada ou sem valor: não vira conta (409).
 * - FIX-O8 (ruling R-F4-18, `generatesFinancialEffect`): nota recebida em HOMOLOGAÇÃO (coluna `environment` da própria nota,
 *   gravada pelo emissor que a entregou) não vira conta (409 `FISCAL_RECEIVED_PAYABLE_HOMOLOGATION`); simulação e produção viram.
 * - FIX-O8: duplicatas do XML que somam diferente do total da nota só viram conta com `acceptTotalMismatch: true` (senão 422
 *   `PAYABLE_TOTAL_MISMATCH` com `noteTotalCents` e `payableTotalCents`); a trilha guarda o total da nota, o lançado e quem
 *   aceitou. Parcelas informadas que somam o total da nota não precisam de aceite.
 * - FIX-CUSTO-2027 (R-F6-35): na NF-e emitida desde o início da cobrança da CBS o total da nota é o valor DEVIDO (`vNFTot`, ou vNF + CBS + IBS +
 *   Imposto Seletivo calculado, com aviso), nunca o vNF. Sem o XML para ler → 409 `FISCAL_RECEIVED_PAYABLE_TOTAL_UNAVAILABLE`.
 * Trilha `fiscal_received.payable.create` e a da F3 (`finance.document.create`) na MESMA transação.
 */

export const RECEIVED_PAYABLE_ACTION = 'fiscal_received.payable.create';
const MAX_INSTALLMENTS = 120;

export interface ReceivedPayableSource {
  id: string;
  model: 'nfe' | 'cte' | 'nfse_nacional';
  accessKey: string;
  issuerCnpj: string;
  issuerName: string | null;
  totalCents: number | null;
  issuedAt: string | null;
  providerStatus: string;
  manifestationStatus: string;
  payableDocumentId: string | null;
  environment: string;
  /** Fuso do estabelecimento destinatário (data da emissão); sem ele, America/Sao_Paulo. */
  timeZone?: string;
  /** FIX-CUSTO-2027: valor devido gravado na captura; ausente/null = não lido. */
  amountDue?: NoteAmountDue | null;
}

export interface ReceivedDdaCandidate { id: string; amountCents: number; dueDate: string; beneficiaryName: string }

export interface ReceivedPayableBackend<Tx = unknown> {
  transaction<T>(scope: { tenantId: string; companyId: string }, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  received: {
    find(tx: Tx, scope: PayableScope, id: string, options?: { lock?: boolean }): Promise<ReceivedPayableSource | null>;
    /** Liga a nota à conta; `false` se ela já estava ligada (outra gravação chegou antes). */
    setPayable(tx: Tx, scope: PayableScope, id: string, financeDocumentId: string, actorId: string): Promise<boolean>;
  };
  /** Lido ANTES da transação: o arquivo vem do armazenamento, um terceiro. */
  xml: { read(scope: PayableScope, receivedId: string): Promise<Uint8Array | null> };
  suppliers: {
    findByDocument(tx: Tx, scope: PayableScope, document: string): Promise<{ id: string; name: string } | null>;
    create(tx: Tx, scope: PayableScope, input: { document: string; name: string }, actorId: string): Promise<{ id: string }>;
  };
  dda: { candidates(tx: Tx, scope: PayableScope, input: { beneficiaryDocument: string }): Promise<ReceivedDdaCandidate[]> };
  /** O razão da F3 (a trilha vem do contexto da requisição). */
  ledger: Omit<FinanceLedgerServiceDeps<Tx>, 'audit'>;
  /**
   * FIX-O10B (M-03): quantos recebimentos manuais em aberto (confirmados, sem nota, do fornecedor emitente) JÁ têm conta a pagar
   * ("compra"). Com algum, a conta da nota seria a segunda conta da mesma compra: a nota se liga ao recebimento em Compras.
   * JUNCAO-O11 (triagem O10, T6): obrigatório no contrato (antes opcional, e um dublê sem o método passava sem a regra).
   */
  openManualReceiptsWithPayable(tx: Tx, scope: PayableScope, receivedId: string): Promise<number>;
}

export type PayableScope = { tenantId: string; companyId: string };

export interface ReceivedPayableContext extends PayableScope {
  actorId: string;
  /** Perfil da pessoa (o razão confere o escopo de centro de custo); `system` só em rotina. */
  access: EffectiveAccess | 'system';
  requestId?: string;
  audit(event: AuditEvent, transaction: DatabaseTransaction | undefined): Promise<void>;
}

export interface PayableInstallmentSuggestion { number: string; dueDate: string; amountCents: number }

export interface PayableSuggestion {
  receivedId: string;
  payableDocumentId: string | null;
  totalCents: number;
  competenceDate: string;
  documentNumber: string | null;
  source: 'xml' | 'total';
  installments: PayableInstallmentSuggestion[];
  supplier: { document: string; name: string; partyId: string | null; willCreate: boolean };
  ddaMatches: Array<ReceivedDdaCandidate & { matches: 'parcela' | 'total'; installmentNumber: string | null }>;
  warnings: string[];
}

export interface CreatePayableInput {
  categoryId: string;
  costCenterId?: string;
  installments?: Array<{ dueDate: string; amountCents: number }>;
  idempotencyKey: string;
  /** FIX-O8: aceita lançar pela soma das duplicatas do XML quando ela difere do total da nota. */
  acceptTotalMismatch?: boolean;
}

export interface CreatedPayable {
  replayed: boolean;
  payable: {
    documentId: string; direction: 'pagar'; origin: 'nota_recebida'; originRef: string; totalCents: number; competenceDate: string; partyId: string | null;
    installments: Array<{ id: string; number: number; dueDate: string; amountCents: number }>;
  };
  supplier: { partyId: string; created: boolean };
}

const ERRORS = {
  FISCAL_RECEIVED_NOT_FOUND: { status: 404, message: 'Nota recebida não encontrada nesta empresa. Confira a lista de notas recebidas.' },
  PAYABLE_ALREADY_CREATED: { status: 409, message: 'Esta nota recebida já virou conta a pagar. Abra a conta pelo link da nota em vez de lançar outra.' },
  FISCAL_RECEIVED_PAYABLE_NOT_ALLOWED: {
    status: 409,
    message: 'Esta nota não vira conta a pagar: ela foi desconhecida, cancelada, denegada ou não tem valor. Confira a situação da nota e a manifestação.',
  },
  FISCAL_RECEIVED_PAYABLE_HOMOLOGATION: {
    status: 409,
    message: 'Nota de homologação (teste junto à SEFAZ, sem valor fiscal) não vira conta a pagar. Lance a conta pela nota de produção ou à mão em Contas a pagar.',
  },
  FISCAL_RECEIVED_PAYABLE_TOTAL_UNAVAILABLE: {
    status: 409,
    message: 'Esta nota já cobra CBS e IBS por fora, e o valor com CBS e IBS não foi lido do XML. Lançar pelo valor da lista deixaria a conta menor que a cobrança. '
      + 'Baixe o XML completo da nota e tente de novo.',
  },
  FISCAL_RECEIVED_PAYABLE_INVALID: { status: 422, message: 'Dados da conta a pagar inválidos: confira a categoria, os vencimentos e se as parcelas somam o valor da nota.' },
  FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT: {
    status: 409,
    message: 'Este fornecedor tem recebimento de compra lançado à mão, sem nota ligada, que já gerou conta a pagar: lançar a conta desta nota duplicaria a dívida. '
      + 'Ligue a nota ao recebimento em Compras → Notas para dar entrada (a nota passa a usar a conta que já existe) ou, se for outra compra, peça a quem aprova compras para registrar isso.',
  },
  PAYABLE_TOTAL_MISMATCH: {
    status: 422,
    message: 'As duplicatas do XML somam diferente do total da nota. Confira descontos e retenções na fatura; para lançar mesmo assim, confirme a '
      + 'divergência (acceptTotalMismatch: true) ou informe parcelas que somem o total da nota.',
  },
} as const;

export type ReceivedPayableErrorCode = keyof typeof ERRORS;
export const RECEIVED_PAYABLE_ERROR_CODES = Object.keys(ERRORS) as ReceivedPayableErrorCode[];
export const receivedPayableErrorStatus = (code: ReceivedPayableErrorCode): number => ERRORS[code].status;

export class ReceivedPayableError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ReceivedPayableErrorCode, readonly details?: Record<string, unknown>, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'ReceivedPayableError';
    this.statusCode = ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Leitura das duplicatas do XML (cobr/dup)
 * ---------------------------------------------------------------------------------------------- */

/** Grupo `cobr` da nota, na estrutura do modelo; `null` = raiz que não é nota fiscal aceita aqui. */
function billingGroup(tree: FiscalXmlTree): FiscalXmlNode | undefined | null {
  const root = tree.root;
  if (NFE_XML_ROOTS.has(root.name)) return tree.child(tree.descendant(root, 'infNFe'), 'cobr');
  if (CTE_XML_ROOTS.has(root.name)) {
    const infCte = tree.descendant(root, 'infCte');
    return tree.child(tree.child(infCte, 'infCTeNorm'), 'cobr');
  }
  if (NFSE_XML_ROOTS.has(root.name)) return undefined; // NFS-e: sem duplicatas no leiaute.
  return null;
}

/**
 * Duplicatas da NF-e (grupo `cobr/dup`, MOC 7.0 Anexo I: nDup, dVenc AAAA-MM-DD, vDup em reais com 2 casas) e do CT-e
 * (`infCTeNorm/cobr/dup`, MOC CT-e 4.00). O XML é dado do emitente: valor ou data fora do formato → `valid: false` (a
 * sugestão cai para uma parcela pelo total, com aviso). Centavos inteiros, sem float. FIX-O9 (item 1): lido pelo parser
 * seguro do projeto (até 1 MiB antes de interpretar, sem DOCTYPE nem entidade, comentário ignorado, CDATA como texto) e só
 * na estrutura do modelo; raiz desconhecida ou XML recusado → `valid: false`.
 */
export function readPayableInstallments(body: Uint8Array): { installments: PayableInstallmentSuggestion[]; valid: boolean } {
  const tree = tryParseFiscalXmlTree(body);
  const billing = tree ? billingGroup(tree) : null;
  if (!tree || billing === null) return { installments: [], valid: false };
  if (billing === undefined) return { installments: [], valid: true };
  const installments: PayableInstallmentSuggestion[] = [];
  for (const dup of tree.children(billing, 'dup')) {
    const number = tree.childText(dup, 'nDup') ?? String(installments.length + 1);
    const dueDate = tree.childText(dup, 'dVenc');
    const value = tree.childText(dup, 'vDup');
    if (!dueDate || !isValidIsoDate(dueDate) || !value || !/^\d{1,13}(\.\d{1,2})?$/u.test(value) || !/^[\w./-]{1,60}$/u.test(number)) return { installments: [], valid: false };
    const amountCents = toCents(value);
    if (amountCents <= 0) return { installments: [], valid: false };
    installments.push({ number, dueDate, amountCents });
  }
  if (installments.length > MAX_INSTALLMENTS) return { installments: [], valid: false };
  return { installments, valid: true };
}

/** Número da nota pela chave (NF-e/CT-e: posições 26–34, nNF/nCT); NFS-e Nacional: sem número na chave. */
function numberFromKey(model: ReceivedPayableSource['model'], accessKey: string): string | null {
  if (model === 'nfse_nacional' || accessKey.length !== 44) return null;
  const number = accessKey.slice(25, 34).replace(/^0+/u, '');
  return number === '' ? null : number;
}

/** O relógio da nota recebida é o do estabelecimento destinatário (regra do documento fiscal, a mesma da emissão e da manifestação). */
const receivedTimeZone = (source: ReceivedPayableSource): string => (isBusinessTimeZone(source.timeZone) ? source.timeZone : DEFAULT_BUSINESS_TIME_ZONE);

function issueDate(source: ReceivedPayableSource): string | null {
  if (!source.issuedAt) return null;
  const parsed = Date.parse(source.issuedAt);
  if (!Number.isFinite(parsed)) return null;
  return businessDateOf(new Date(parsed), receivedTimeZone(source));
}

/** FIX-CUSTO-2027: o total que a conta usa. `source` null = nota de 2026 ou outro modelo (o total da nota, como sempre); `cents` null = não dá para saber. */
type NoteTotal = { cents: number | null; source: 'vnftot' | 'calculado' | null };

function noteTotalOf(received: ReceivedPayableSource, xml: Uint8Array | null, competenceDate: string): NoteTotal {
  if (received.model !== 'nfe') return { cents: received.totalCents, source: null };
  const date = issueDate(received) ?? issuedMonthOfAccessKey(received.accessKey) ?? competenceDate;
  const due = (xml ? readNoteAmountDue(xml, date) : null) ?? received.amountDue ?? null;
  if (due) return due.source === 'vnf' ? { cents: received.totalCents, source: null } : { cents: due.cents, source: due.source };
  return { cents: reformCharges(date) ? null : received.totalCents, source: null };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const BLOCKED_MANIFESTATIONS = new Set(['desconhecimento', 'nao_realizada']);
const invalid = (message: string) => new ReceivedPayableError('FISCAL_RECEIVED_PAYABLE_INVALID', undefined, message);

function checkedInput(input: CreatePayableInput): CreatePayableInput {
  if (!input || typeof input !== 'object') throw invalid('Envie a categoria e a chave de idempotência.');
  if (!UUID.test(input.categoryId ?? '')) throw invalid('Categoria: escolha uma categoria de despesa.');
  if (input.costCenterId !== undefined && !UUID.test(input.costCenterId)) throw invalid('Centro de custo: identificador inválido.');
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length < 16 || input.idempotencyKey.length > 128) throw invalid('Chave de idempotência: de 16 a 128 caracteres.');
  if (input.acceptTotalMismatch !== undefined && typeof input.acceptTotalMismatch !== 'boolean') throw invalid('acceptTotalMismatch: verdadeiro ou falso.');
  if (input.installments !== undefined) {
    if (!Array.isArray(input.installments) || input.installments.length === 0 || input.installments.length > MAX_INSTALLMENTS) throw invalid(`Parcelas: de 1 a ${MAX_INSTALLMENTS}.`);
    for (const row of input.installments) {
      if (!row || !isValidIsoDate(row.dueDate)) throw invalid('Vencimento: use AAAA-MM-DD.');
      if (typeof row.amountCents !== 'number' || !Number.isSafeInteger(row.amountCents) || row.amountCents <= 0) throw invalid('Valor da parcela: centavos inteiros maiores que zero.');
    }
  }
  return input;
}

export class ReceivedPayableService<Tx = unknown> {
  constructor(private readonly deps: { backend: ReceivedPayableBackend<Tx>; now?: () => Date }) {}

  async suggestPayable(ctx: ReceivedPayableContext, receivedId: string): Promise<PayableSuggestion> {
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const xml = await readBefore(() => this.deps.backend.xml.read(scope, receivedId));
    return this.deps.backend.transaction(scope, async (tx) => {
      const received = await this.received(tx, scope, receivedId, false);
      return (await this.suggestion(tx, scope, received, xml())).suggestion;
    });
  }

  async createPayable(ctx: ReceivedPayableContext, receivedId: string, raw: CreatePayableInput): Promise<CreatedPayable> {
    const input = checkedInput(raw);
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const { backend } = this.deps;
    const xml = await readBefore(() => backend.xml.read(scope, receivedId));
    return backend.transaction<CreatedPayable>(scope, async (tx) => {
      const received = await this.received(tx, scope, receivedId, true);
      if (received.providerStatus !== 'autorizada' || BLOCKED_MANIFESTATIONS.has(received.manifestationStatus) || received.totalCents === null || received.totalCents <= 0) {
        throw new ReceivedPayableError('FISCAL_RECEIVED_PAYABLE_NOT_ALLOWED', { providerStatus: received.providerStatus, manifestationStatus: received.manifestationStatus });
      }
      if (!generatesFinancialEffect(received.environment)) throw new ReceivedPayableError('FISCAL_RECEIVED_PAYABLE_HOMOLOGATION', { environment: received.environment });
      // FIX-O10B (M-03): recebimento manual em aberto com conta → a conta da nota seria a segunda da mesma compra.
      const openWithPayable = await backend.openManualReceiptsWithPayable(tx, scope, received.id);
      if (openWithPayable > 0 && !received.payableDocumentId) {
        throw new ReceivedPayableError('FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT', { openManualReceipts: openWithPayable, linkScreen: '/dashboard/compras?aba=notas' });
      }
      const ledgerKey = `fiscal-recebida:${received.id}:${input.idempotencyKey}`;
      const expectedId = financeDocumentIdFor(scope, ledgerKey);
      if (received.payableDocumentId && received.payableDocumentId !== expectedId) {
        throw new ReceivedPayableError('PAYABLE_ALREADY_CREATED', { payableDocumentId: received.payableDocumentId });
      }
      const { suggestion, noteTotal } = await this.suggestion(tx, scope, received, xml());
      const noteTotalCents = noteTotal.cents;
      if (noteTotalCents === null || noteTotalCents <= 0) throw new ReceivedPayableError('FISCAL_RECEIVED_PAYABLE_TOTAL_UNAVAILABLE', { receivedId: received.id });
      const installments = input.installments ?? suggestion.installments.map((row) => ({ dueDate: row.dueDate, amountCents: row.amountCents }));
      const total = installments.reduce((sum, row) => sum + row.amountCents, 0);
      // Vale o total da nota; a soma das duplicatas do XML (quando difere dele) só com o aceite explícito da pessoa.
      if (total !== noteTotalCents && total !== suggestion.totalCents) throw invalid(`As parcelas somam ${total} centavos e a nota vale ${noteTotalCents}. Ajuste as parcelas.`);
      const totalMismatch = total === noteTotalCents ? null : { noteTotalCents, payableTotalCents: total, acceptedBy: ctx.actorId };
      if (totalMismatch && input.acceptTotalMismatch !== true) throw new ReceivedPayableError('PAYABLE_TOTAL_MISMATCH', { noteTotalCents, payableTotalCents: total });

      let partyId = suggestion.supplier.partyId;
      let created = false;
      if (!partyId) {
        partyId = (await backend.suppliers.create(tx, scope, { document: received.issuerCnpj, name: suggestion.supplier.name }, ctx.actorId)).id;
        created = true;
      }
      const ledger = new FinanceLedgerService<Tx>({ ...backend.ledger, audit: (event, transaction) => ctx.audit(event, backend.auditTransaction(transaction)) });
      const view = await ledger.createDocument(tx, { actorId: ctx.actorId, access: ctx.access, via: 'fiscal', lateFacts: 'data_aberta' }, scope, {
        direction: 'pagar', partyId, description: `Nota recebida ${received.model === 'cte' ? 'CT-e' : received.model === 'nfe' ? 'NF-e' : 'NFS-e'} de ${suggestion.supplier.name}`.slice(0, 300),
        ...(suggestion.documentNumber ? { documentNumber: suggestion.documentNumber } : {}), competenceDate: suggestion.competenceDate, origin: 'nota_recebida',
        originRef: received.id, ownerId: ctx.actorId, allocations: [{ categoryId: input.categoryId, ...(input.costCenterId ? { costCenterId: input.costCenterId } : {}), amountCents: total }],
        installments, idempotencyKey: ledgerKey,
        notes: `Chave de acesso ${received.accessKey}${noteTotal.source === 'calculado' ? '; valor calculado (a nota não traz o total com CBS e IBS): confira com o boleto ou a fatura' : ''}`,
      });
      if (!view.replayed) {
        if (!(await backend.received.setPayable(tx, scope, received.id, view.document.id, ctx.actorId))) {
          throw new ReceivedPayableError('PAYABLE_ALREADY_CREATED', { payableDocumentId: received.payableDocumentId });
        }
        await ctx.audit({ action: RECEIVED_PAYABLE_ACTION, resource: 'fiscal_received', recordId: received.id, scope,
          summary: `Nota recebida lançada como conta a pagar (${view.installments.length} parcela(s))`,
          after: { payableDocumentId: view.document.id, totalCents: total, noteTotalCents, totalMismatch, installments: view.installments.length, supplierCreated: created,
            source: suggestion.source, ...(noteTotal.source ? { amountDueSource: noteTotal.source } : {}) } },
        backend.auditTransaction(tx));
      }
      return {
        replayed: view.replayed,
        payable: {
          documentId: view.document.id, direction: 'pagar', origin: 'nota_recebida', originRef: received.id, totalCents: view.document.totalCents,
          competenceDate: view.document.competenceDate, partyId: view.document.partyId,
          installments: view.installments.map((row) => ({ id: row.id, number: row.number, dueDate: row.dueDate, amountCents: row.amountCents })),
        },
        supplier: { partyId, created },
      };
    }).catch((error: unknown) => {
      // FIX-O10B: a recusa do gatilho do banco (corrida que escapou da conferência acima) vira o mesmo 409.
      if (isOpenManualReceiptDbError(error)) throw new ReceivedPayableError('FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT', { linkScreen: '/dashboard/compras?aba=notas' });
      throw error;
    });
  }

  private async received(tx: Tx, scope: PayableScope, id: string, lock: boolean): Promise<ReceivedPayableSource> {
    const row = UUID.test(id ?? '') ? await this.deps.backend.received.find(tx, scope, id.toLowerCase(), { lock }) : null;
    if (!row) throw new ReceivedPayableError('FISCAL_RECEIVED_NOT_FOUND');
    return row;
  }

  private async suggestion(tx: Tx, scope: PayableScope, received: ReceivedPayableSource, xml: Uint8Array | null): Promise<{ suggestion: PayableSuggestion; noteTotal: NoteTotal }> {
    const warnings: string[] = [];
    const competenceDate = issueDate(received) ?? businessDateOf(this.deps.now?.() ?? new Date(), receivedTimeZone(received));
    const parsed = xml ? readPayableInstallments(xml) : { installments: [], valid: true };
    const noteTotal = noteTotalOf(received, xml, competenceDate);
    if (noteTotal.cents === null && received.totalCents !== null) {
      warnings.push('Esta nota já cobra CBS e IBS por fora, e o valor com eles não foi lido do XML. A conta só pode ser lançada depois que o XML completo for baixado.');
    }
    if (noteTotal.source === 'calculado') {
      warnings.push('A nota não traz o total com CBS e IBS: o valor foi calculado (valor da nota mais CBS, IBS e Imposto Seletivo). Confira com o boleto ou a fatura.');
    }
    if (!xml) warnings.push('O XML completo ainda não foi guardado: a sugestão usa uma parcela pelo valor da nota.');
    if (!parsed.valid) warnings.push('As duplicatas do XML estão fora do leiaute: a sugestão usa uma parcela pelo valor da nota.');
    if (!generatesFinancialEffect(received.environment)) warnings.push('Nota de homologação (teste, sem valor fiscal): ela não vira conta a pagar.');
    if (!received.payableDocumentId && (await this.deps.backend.openManualReceiptsWithPayable(tx, scope, received.id)) > 0) {
      warnings.push('Este fornecedor tem recebimento lançado à mão, sem nota, que já gerou conta a pagar: ligue a nota a ele em Compras → Notas para dar entrada em vez de lançar outra conta.');
    }
    const fromXml = parsed.valid && parsed.installments.length > 0;
    const unavailable = noteTotal.cents === null && received.totalCents !== null;
    const installments = fromXml ? parsed.installments : unavailable ? [] : [{ number: '1', dueDate: competenceDate, amountCents: noteTotal.cents ?? 0 }];
    const totalCents = installments.reduce((sum, row) => sum + row.amountCents, 0);
    if (fromXml && noteTotal.cents !== null && totalCents !== noteTotal.cents) {
      warnings.push(`As duplicatas do XML somam ${totalCents} centavos e a nota vale ${noteTotal.cents}: confira descontos e retenções na fatura. `
        + 'Para lançar pelas duplicatas, confirme a divergência.');
    }
    const supplier = await this.deps.backend.suppliers.findByDocument(tx, scope, received.issuerCnpj);
    const name = received.issuerName ?? `Fornecedor ${received.issuerCnpj}`;
    const dda = await this.deps.backend.dda.candidates(tx, scope, { beneficiaryDocument: received.issuerCnpj });
    const ddaMatches = dda.flatMap((boleto): PayableSuggestion['ddaMatches'] => {
      const installment = installments.find((row) => row.amountCents === boleto.amountCents);
      if (installment) return [{ ...boleto, matches: 'parcela' as const, installmentNumber: installment.number }];
      return boleto.amountCents === totalCents ? [{ ...boleto, matches: 'total' as const, installmentNumber: null }] : [];
    });
    return { noteTotal, suggestion: {
      receivedId: received.id, payableDocumentId: received.payableDocumentId, totalCents, competenceDate, documentNumber: numberFromKey(received.model, received.accessKey),
      source: fromXml ? 'xml' : 'total', installments, supplier: { document: received.issuerCnpj, name: supplier?.name ?? name, partyId: supplier?.id ?? null, willCreate: !supplier },
      ddaMatches, warnings,
    } };
  }
}
