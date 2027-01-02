import { issuedMonthOfAccessKey } from '../../../../shared/src/acquisition-reform.js';
import { businessDateOf, DEFAULT_BUSINESS_TIME_ZONE, isBusinessTimeZone } from '../../../../shared/src/business-date.js';
import { FinanceLedgerService } from '../../finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../../finance/setup/index.js';
import { receiptBilledCents } from '../receipts/receipt-credits.js';
import { PurchasePayableError } from './payable.errors.js';
import { payableInstallments, termsFor } from './payable-terms.js';
import { reformCharges } from '../../fiscal/tax-rules/index.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceActor, FinanceLedgerServiceDeps } from '../../finance/ledger/ledger.service.js';
import type { FinanceSetupRepository } from '../../finance/setup/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../purchases.types.js';
import type { ConfirmedReceipt } from '../receipts/receipt.types.js';
import type { PayableNote, PayableNoteStore, PurchasePayableRepository } from './payable.repository.js';

/**
 * F5-C4: a conta a pagar do recebimento confirmado — UMA por recebimento e UMA por nota (decisão 7 do plano), na MESMA
 * transação do confirm (chamada pela porta `ReceiptPayablePort` da C2/C3, depois do estoque e do pedido: T7).
 *
 * Regras:
 * - recebimento com nota recebida (entrada por XML da C3, ou nota ligada depois a um recebimento manual): a nota é travada
 *   (`FOR UPDATE` — a mesma trava da tela da F4 "lançar conta a pagar"); se ela JÁ tem conta (lançada pela F4 ou ligada antes),
 *   o recebimento só liga (`created: false`); senão nasce a conta de origem `nota_recebida` (a mesma da F4, `origin_ref` = id da
 *   nota: a tela da F4 passa a ver "já virou conta" e o índice único da F4 recusa a segunda) pelo total da nota (vNF) e a nota
 *   é ligada a ela (`fiscal_received_documents.payable_document_id`, gravado uma vez);
 * - FIX-CUSTO-2027 (R-F6-35): nota emitida desde o início da cobrança da CBS → a conta é pelo valor DEVIDO (`vNFTot`, ou vNF + CBS + IBS +
 *   monofásico + Imposto Seletivo quando a nota não o traz, dito na observação da conta), nunca pelo vNF, que não tem esses impostos.
 *   Vem da própria entrada por XML ou da captura da nota; sem nenhum dos dois → 409 PURCHASE_PAYABLE_NOTE_TOTAL_UNAVAILABLE;
 * - recebimento sem nota: conta de origem `compra`, `origin_ref` = id do recebimento (índice único
 *   `fin_documents_purchase_receipt_payable_key`), pelo custo total do recebimento (o que entrou: no recebimento parcial, só a
 *   parte recebida). FIX-F6-RISCO b: desde o início da cobrança da CBS, pelo valor cobrado que a pessoa informou; sem ele, continua pelo custo e
 *   a observação da conta diz que falta. A conta nunca muda sozinha depois (R-F6-46);
 * - parcelas da condição de pagamento do pedido (sem pedido: o prazo do cadastro do fornecedor; sem nada: à vista), sobre a
 *   data da emissão da nota (com nota) ou a data de hoje no fuso da empresa (sem nota); a soma das parcelas é o total, ao centavo;
 * - categoria: "Fornecedores e insumos" do plano padrão (senão "Custo das mercadorias", senão a primeira despesa ativa do grupo
 *   Custos); sem nenhuma → 409 PURCHASE_PAYABLE_CATEGORY_MISSING (nada é gravado; a transação inteira volta);
 * - pelo `FinanceLedgerService.createDocument` da F3 com a chave `purchase-payable:<recebimento>` (repetir não duplica), ator =
 *   quem confirmou com autoridade do sistema (a permissão de compras já foi conferida pela rota; a conta não tem centro de custo);
 *   trilha `purchases.payable.create` (ou `purchases.payable.link`) e a da F3 na mesma transação;
 * - total zero (bonificação): nenhuma conta (`payableDocumentId: null`).
 */
export const PURCHASE_PAYABLE_KEY_PREFIX = 'purchase-payable:';
const PREFERRED_CATEGORY_KEYS = ['fornecedores_insumos', 'custo_mercadorias'] as const;

export interface ReceiptPayableBackend<Tx> {
  readonly notes: PayableNoteStore<Tx>;
  readonly repository: PurchasePayableRepository<Tx>;
  /** O razão da F3 (a trilha vem do contexto da requisição). */
  readonly ledger: Omit<FinanceLedgerServiceDeps<Tx>, 'audit'>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Cria o plano padrão do financeiro da empresa (idempotente) quando ela ainda não tem nenhuma categoria. */
  provision?(tx: Tx, scope: PurchaseScope): Promise<void>;
}

export type EnsuredPayable = { payableDocumentId: string | null; created: boolean };

const ENTERABLE = { model: 'nfe', status: 'autorizada' } as const;

/** Número da nota pela chave (posições 26–34, nNF). */
export function noteNumberOf(accessKey: string): string | null {
  if (accessKey.length !== 44) return null;
  const number = accessKey.slice(25, 34).replace(/^0+/u, '');
  return number === '' ? null : number;
}

/** FIX-F6-RISCO b: de onde saiu o valor da conta do recebimento feito à mão de 2027 em diante (fica na observação da conta). */
function chargedText(charged: ConfirmedReceipt['charged']): string {
  if (!charged) return '';
  if (charged === 'nao_informado') return '; valor cobrado não informado: a conta saiu pelo custo digitado, que pode não ter a CBS e o IBS. Confira com o boleto ou a fatura';
  return charged.fromNote ? '; valor cobrado lido da nota ligada, com CBS e IBS' : '; valor cobrado informado por quem recebeu, com CBS e IBS';
}

export class ReceiptPayableService<Tx = unknown> {
  private readonly now: () => Date;

  constructor(private readonly deps: { backend: ReceiptPayableBackend<Tx>; now?: () => Date }) {
    this.now = deps.now ?? (() => new Date());
  }

  /** As notas recebidas (o vínculo nota × recebimento grava por aqui a conta da nota). */
  get notes(): PayableNoteStore<Tx> {
    return this.deps.backend.notes;
  }

  private ledgerFor(ctx: PurchaseActorContext): FinanceLedgerService<Tx> {
    const { backend } = this.deps;
    return new FinanceLedgerService<Tx>({ ...backend.ledger, audit: (event, transaction) => ctx.audit(event, backend.auditTransaction(transaction)) });
  }

  private actor(ctx: PurchaseActorContext, via: FinanceActor['via']): FinanceActor {
    return { actorId: ctx.actorId, access: 'system', via };
  }

  private async today(tx: Tx, scope: PurchaseScope): Promise<string> {
    const zone = await this.deps.backend.ledger.setup.businessTimeZone?.(tx, scope);
    return businessDateOf(this.now(), isBusinessTimeZone(zone) ? zone : DEFAULT_BUSINESS_TIME_ZONE);
  }

  /** Categoria de despesa da conta da compra (plano padrão; senão a primeira ativa do grupo Custos). */
  async category(tx: Tx, scope: PurchaseScope): Promise<string> {
    const setup: FinanceSetupRepository<Tx> = this.deps.backend.ledger.setup;
    let categories = await setup.listCategories(tx, scope, { kind: 'despesa', active: true });
    if (categories.length === 0 && this.deps.backend.provision) {
      await this.deps.backend.provision(tx, scope);
      categories = await setup.listCategories(tx, scope, { kind: 'despesa', active: true });
    }
    for (const key of PREFERRED_CATEGORY_KEYS) {
      const id = defaultCategoryId(scope, key);
      if (categories.some((category) => category.id === id)) return id;
    }
    const costs = categories.filter((category) => category.dreGroup === 'custos')
      .sort((left, right) => left.position - right.position || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    if (!costs[0]) throw new PurchasePayableError('PURCHASE_PAYABLE_CATEGORY_MISSING');
    return costs[0].id;
  }

  /** A nota recebida travada (FOR UPDATE). Inexistente nesta empresa → 404. */
  async lockNote(tx: Tx, scope: PurchaseScope, noteId: string): Promise<PayableNote> {
    const note = await this.deps.backend.notes.find(tx, scope, noteId, { lock: true });
    if (!note) throw new PurchasePayableError('PURCHASE_PAYABLE_NOTE_NOT_FOUND');
    return note;
  }

  /** FIX-CUSTO-2027: o valor devido de uma nota de 2027 em diante; null = nota de 2026 (vale o total da nota, como sempre). */
  async amountDue(tx: Tx, scope: PurchaseScope, note: PayableNote, receipt: Pick<ConfirmedReceipt, 'noteAmountDue'> = {}): Promise<{ cents: number; source: 'vnftot' | 'calculado' } | null> {
    const due = receipt.noteAmountDue ?? note.amountDue ?? null;
    if (due) return due.source === 'vnf' ? null : { cents: due.cents, source: due.source };
    if (!reformCharges(note.issuedOn ?? issuedMonthOfAccessKey(note.accessKey) ?? await this.today(tx, scope))) return null;
    throw new PurchasePayableError('PURCHASE_PAYABLE_NOTE_TOTAL_UNAVAILABLE', undefined, { receivedDocumentId: note.id });
  }

  /**
   * FIX-REV-B M2: a nota JÁ tem conta (tela fiscal). O valor cobrado só é fonte segura para a devolução quando a nota lida e a conta dizem o
   * mesmo valor; senão null (a devolução volta pelo custo e a prévia dela avisa o que sobra). Nunca recusa: a nota ainda não lida também é null.
   */
  async chargedByAccount(tx: Tx, scope: PurchaseScope, note: PayableNote): Promise<{ cents: number } | null> {
    if (!note.payableDocumentId || !note.amountDue || note.amountDue.source === 'vnf') return null;
    const document = (await this.deps.backend.ledger.ledger.findDocument(tx, scope, note.payableDocumentId))?.document;
    return document?.status === 'ativo' && document.totalCents === note.amountDue.cents ? { cents: note.amountDue.cents } : null;
  }

  /** Na transação do confirm (porta da C2/C3). Uma conta por recebimento; uma por nota. */
  async ensurePayable(tx: Tx, ctx: PurchaseActorContext, receipt: ConfirmedReceipt): Promise<EnsuredPayable> {
    if (receipt.status !== 'confirmado') throw new PurchasePayableError('PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED', undefined, { status: receipt.status });
    if (receipt.payableDocumentId) return { payableDocumentId: receipt.payableDocumentId, created: false };
    const scope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    const auditTx = this.deps.backend.auditTransaction(tx);
    const note = receipt.receivedFiscalDocumentId ? await this.lockNote(tx, scope, receipt.receivedFiscalDocumentId) : null;
    if (note?.payableDocumentId) {
      await ctx.audit({ scope, action: 'purchases.payable.link', resource: 'purchase_receipts', recordId: receipt.id,
        summary: 'Recebimento ligado à conta a pagar que a nota recebida já tinha (uma conta por nota)',
        after: { payableDocumentId: note.payableDocumentId, receivedFiscalDocumentId: note.id, created: false } }, auditTx);
      return { payableDocumentId: note.payableDocumentId, created: false };
    }
    const due = note ? await this.amountDue(tx, scope, note, receipt) : null;
    const charged = !note && receipt.charged && receipt.charged !== 'nao_informado' ? receipt.charged : null;
    const totalCents = due ? due.cents : note && note.totalCents !== null && note.totalCents > 0 ? note.totalCents : charged ? charged.cents : receiptBilledCents(receipt);
    if (totalCents <= 0) return { payableDocumentId: null, created: false };
    if (note && (note.model !== ENTERABLE.model || note.status !== ENTERABLE.status)) {
      throw new PurchasePayableError('PURCHASE_PAYABLE_INVALID', 'A nota recebida não está autorizada: ela não vira conta a pagar. Confira a situação da nota.', { status: note.status });
    }
    const baseDate = note?.issuedOn ?? await this.today(tx, scope);
    const supplierDays = receipt.paymentTerms ? null : await this.deps.backend.repository.supplierTermsDays(tx, scope, receipt.supplierPartyId);
    const terms = termsFor(receipt.paymentTerms, supplierDays);
    const installments = payableInstallments(totalCents, terms, baseDate);
    const categoryId = await this.category(tx, scope);
    const origin = note ? 'nota_recebida' as const : 'compra' as const;
    const number = note ? noteNumberOf(note.accessKey) : receipt.purchaseOrderNumber;
    const description = (note
      ? `Nota recebida NF-e${number ? ` nº ${number}` : ''}${note.emitterName ? ` de ${note.emitterName}` : ''} (recebimento de compra)`
      : `Compra${receipt.purchaseOrderNumber ? ` do pedido ${receipt.purchaseOrderNumber}` : ' sem pedido'} — recebimento de compra`).slice(0, 300);
    const view = await this.ledgerFor(ctx).createDocument(tx, this.actor(ctx, note ? 'fiscal' : 'api'), scope, {
      direction: 'pagar', partyId: receipt.supplierPartyId, description, ...(number ? { documentNumber: number.slice(0, 60) } : {}), competenceDate: baseDate,
      origin, originRef: note ? note.id : receipt.id, ownerId: ctx.actorId, allocations: [{ categoryId, amountCents: totalCents }],
      installments: installments.map((item) => ({ dueDate: item.dueDate, amountCents: item.amountCents })),
      idempotencyKey: `${PURCHASE_PAYABLE_KEY_PREFIX}${receipt.id}`,
      notes: note
        ? `Recebimento de compra ${receipt.id}; chave de acesso ${note.accessKey}${due?.source === 'calculado' ? '; valor calculado (a nota não traz o total com CBS e IBS): confira com o boleto ou a fatura' : ''}`
        : `Recebimento de compra ${receipt.id}${chargedText(receipt.charged)}`,
    });
    if (note && !(await this.deps.backend.notes.setPayable(tx, scope, note.id, view.document.id, ctx.actorId))) {
      throw new PurchasePayableError('PURCHASE_PAYABLE_CONCURRENT_UPDATE');
    }
    await ctx.audit({ scope, action: 'purchases.payable.create', resource: 'purchase_receipts', recordId: receipt.id,
      summary: `Conta a pagar do recebimento lançada (${origin}, ${installments.length} parcela(s), ${totalCents} centavos)`,
      after: { payableDocumentId: view.document.id, origin, totalCents, receiptCostCents: receipt.totalCostCents, receivedFiscalDocumentId: note?.id ?? null,
        installments: installments.map((item) => ({ dueDate: item.dueDate, amountCents: item.amountCents })), categoryId, replayed: view.replayed,
        ...(due ? { amountDueSource: due.source, noteTotalCents: note?.totalCents ?? null } : {}),
        ...(!note && receipt.charged ? { chargedAmount: charged ? (charged.fromNote ? 'da_nota' : 'informado') : 'nao_informado' } : {}) } }, auditTx);
    return { payableDocumentId: view.document.id, created: !view.replayed };
  }
}
