import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';

import {
  ACCOUNTING_FISCAL_ENVIRONMENTS,
  ACCOUNTING_WITHHOLDING_KINDS,
  withholdingRecordedAccountingEvent,
  withholdingReversedAccountingEvent,
} from '../../accounting-events/index.js';
import { FinanceLedgerError, isLedgerUuid } from '../ledger/ledger.types.js';
import { FINANCE_SYSTEM_CATEGORIES } from '../setup/system-categories.js';

import type { AccountingFiscalEnvironment, AccountingWithholdingKind } from '../../accounting-events/index.js';
import type { FinanceLedgerRepository } from '../ledger/ledger.repository.js';
import type { FinanceActor, FinanceLedgerService } from '../ledger/ledger.service.js';
import type { DocumentAggregate, DocumentStatus, FinanceDirection, FinanceScope, SettlementRow } from '../ledger/ledger.types.js';

/**
 * F4-H4 (ADR-0006 §2.2): o lado da F3 do contrato da RETENÇÃO NA FONTE. A F4 chama na MESMA transação em que a nota passa a
 * `autorizada` (só com o protocolo da fonte); a F3 grava, para cada tributo retido e parcela, uma BAIXA SEM CAIXA (fonte
 * `retencao`, sem conta bancária) que quita principal da parcela no valor retido e lança SÓ COMPETÊNCIA na categoria de
 * sistema "Impostos retidos na fonte" (grupo `deducoes`), com o evento `finance.withholding.recorded`. Nenhuma linha de caixa:
 * o saldo da conta e o fluxo de caixa realizado não mudam. No cancelamento da nota, `reverseWithholding` estorna cada baixa
 * (`finance.withholding.reversed`, ligado ao original). A F3 nunca calcula imposto: o valor vem da porta.
 *
 * - Idempotência: id da baixa = `deterministicUuid('dz23:fin-withholding:v1', [inquilino, empresa, nota, parcela, tributo])`.
 *   Repetir → `replayed: true`, um evento só. Mesmo id com outro valor → 409 `FINANCE_WITHHOLDING_CONFLICT` (é bug).
 * - Aberto insuficiente: a soma retida de uma parcela maior que o aberto dela → 409 `FINANCE_WITHHOLDING_EXCEEDS_OPEN` e NADA é
 *   gravado (`recordWithholdings` confere todas antes da primeira gravação).
 * - Notas recebidas (a empresa é tomadora e retém do fornecedor): a mesma porta reduz o título a pagar (sinal de dedução da
 *   direção). A guia do recolhimento do retido não é criada aqui (prazo e forma são lei: K1-A4-02).
 */
export const FISCAL_FINANCE_CONTRACT_VERSION = 'fiscal-finance-contract:v1' as const;
export const WITHHOLDING_KINDS = ACCOUNTING_WITHHOLDING_KINDS;
export type WithholdingKind = AccountingWithholdingKind;
export const WITHHOLDING_ID_INFO = 'dz23:fin-withholding:v1';
/** Ator do contrato: sistema, pelo canal `fiscal` do razão. */
export const FISCAL_FINANCE_ACTOR: FinanceActor = Object.freeze({ actorId: 'sistema:contrato-fiscal', access: 'system', via: 'fiscal' });

export { FINANCE_SYSTEM_CATEGORIES };

export type FinanceContractErrorCode = 'FINANCE_WITHHOLDING_EXCEEDS_OPEN' | 'FINANCE_WITHHOLDING_CONFLICT' | 'FINANCE_CONTRACT_INPUT_INVALID';

const ERRORS: Record<FinanceContractErrorCode, { status: number; message: string }> = {
  FINANCE_WITHHOLDING_EXCEEDS_OPEN: { status: 409, message: 'Confira o título e as baixas; a retenção ficou pendente de conferência.' },
  FINANCE_WITHHOLDING_CONFLICT: { status: 409, message: 'A mesma retenção chegou com outro valor; nada foi gravado. Avise o suporte (é defeito, não dado do usuário).' },
  FINANCE_CONTRACT_INPUT_INVALID: { status: 422, message: 'Dados do contrato fiscal inválidos. Nada foi gravado.' },
};

export class FinanceContractError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FinanceContractErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'FinanceContractError';
    this.statusCode = ERRORS[code].status;
  }
}

export interface RecordWithholdingInput {
  fiscalDocumentId: string;
  installmentId: string;
  kind: WithholdingKind;
  amountCents: number;
  /** Data do fato gerador da nota (competência da dedução). */
  factDate: string;
  /** Ambiente da nota (o evento leva; a contabilidade só considera produção). Campo novo opcional na ADR, obrigatório aqui. */
  fiscalEnvironment: AccountingFiscalEnvironment;
}

export type WithholdingResult = { settlementId: string; replayed: boolean };

/** Situação do título para o vínculo nota × liquidação (lida pela F3; a F4 só calcula o vínculo). */
export interface TitleSettlementState {
  documentId: string;
  direction: FinanceDirection;
  status: DocumentStatus;
  hasOpenInstallment: boolean;
  /** Σ (principal − desconto) das baixas COM caixa ativas (multa e juros fora; retenção fora). */
  cashSettledCents: number;
  discountCents: number;
  /** Σ das baixas `devolucao` ativas (abatimento por devolução). */
  returnedCents: number;
  cancelledInstallments: boolean;
  renegotiatedInstallments: boolean;
  lastSettlementId: string | null;
  settledOn: string | null;
  /** Retenções ativas DESTA nota neste título, por tributo. */
  withheld: Partial<Record<WithholdingKind, number>>;
}

export interface FinanceWithholdingPort<Tx> {
  openInstallments(tx: Tx, scope: FinanceScope, input: { financeDocumentId: string }): Promise<Array<{ installmentId: string; openCents: number; dueDate: string }>>;
  recordWithholding(tx: Tx, scope: FinanceScope, input: RecordWithholdingInput): Promise<WithholdingResult>;
  /** Todas as retenções de uma nota de uma vez: confere o aberto de todas antes de gravar a primeira. */
  recordWithholdings(tx: Tx, scope: FinanceScope, inputs: readonly RecordWithholdingInput[]): Promise<WithholdingResult[]>;
  /** A nota foi cancelada: o abatimento sai na mesma data da nota; com o título em mês fechado, os três saem no dia aberto (`cancellationDate`). */
  reverseWithholding(tx: Tx, scope: FinanceScope, input: { fiscalDocumentId: string; reason: string }): Promise<{ reversed: number }>;
  /** Títulos a receber da venda (direta ou de contrato) ou da venda do PDV que originou a nota. */
  titlesForSale(tx: Tx, scope: FinanceScope, input: { salesDocumentId: string | null; posSaleId: string | null }): Promise<string[]>;
  titleState(tx: Tx, scope: FinanceScope, input: { financeDocumentId: string; fiscalDocumentId: string }): Promise<TitleSettlementState | null>;
  /** Competência dos títulos da nota: o da venda (o mesmo que recebe a retenção) e os que têm retenção dela. */
  titleDates(tx: Tx, scope: FinanceScope, input: { fiscalDocumentId: string; salesDocumentId: string | null; posSaleId: string | null }): Promise<string[]>;
}

export function withholdingSettlementId(scope: FinanceScope, fiscalDocumentId: string, installmentId: string, kind: WithholdingKind): string {
  return deterministicUuid(WITHHOLDING_ID_INFO, [scope.tenantId, scope.companyId, fiscalDocumentId.toLowerCase(), installmentId.toLowerCase(), kind]);
}

const invalid = (message: string) => new FinanceContractError('FINANCE_CONTRACT_INPUT_INVALID', message);

function checked(input: RecordWithholdingInput): RecordWithholdingInput {
  if (!input || typeof input !== 'object') throw invalid('Retenção vazia.');
  if (!isLedgerUuid(input.fiscalDocumentId) || !isLedgerUuid(input.installmentId)) throw invalid('Nota ou parcela: identificador inválido.');
  if (!(WITHHOLDING_KINDS as readonly string[]).includes(input.kind)) throw invalid('Tributo fora da lista de retenção na fonte (ADR-0006 §2.2).');
  if (typeof input.amountCents !== 'number' || !Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw invalid('Valor retido: centavos inteiros maiores que zero.');
  if (typeof input.factDate !== 'string' || !isValidIsoDate(input.factDate)) throw invalid('Data do fato: AAAA-MM-DD.');
  if (!(ACCOUNTING_FISCAL_ENVIRONMENTS as readonly string[]).includes(input.fiscalEnvironment)) throw invalid('Ambiente da nota inválido.');
  return { ...input, fiscalDocumentId: input.fiscalDocumentId.toLowerCase(), installmentId: input.installmentId.toLowerCase() };
}

export interface FinanceWithholdingServiceDeps<Tx> {
  ledger: FinanceLedgerService<Tx>;
  repository: FinanceLedgerRepository<Tx>;
  actor?: FinanceActor;
}

export class FinanceWithholdingService<Tx = unknown> implements FinanceWithholdingPort<Tx> {
  private readonly actor: FinanceActor;

  constructor(private readonly deps: FinanceWithholdingServiceDeps<Tx>) {
    this.actor = deps.actor ?? FISCAL_FINANCE_ACTOR;
  }

  async openInstallments(tx: Tx, scope: FinanceScope, input: { financeDocumentId: string }) {
    const aggregate = isLedgerUuid(input?.financeDocumentId) ? await this.deps.repository.findDocument(tx, scope, input.financeDocumentId) : null;
    if (!aggregate) throw new FinanceLedgerError('FINANCE_DOCUMENT_NOT_FOUND');
    return aggregate.installments
      .filter((row) => row.status === 'aberta' || row.status === 'parcial')
      .sort((left, right) => left.number - right.number)
      .map((row) => ({ installmentId: row.id, openCents: row.amountCents - row.paidCents, dueDate: row.dueDate }));
  }

  async recordWithholding(tx: Tx, scope: FinanceScope, input: RecordWithholdingInput): Promise<WithholdingResult> {
    const [result] = await this.recordWithholdings(tx, scope, [input]);
    return result!;
  }

  async recordWithholdings(tx: Tx, scope: FinanceScope, inputs: readonly RecordWithholdingInput[]): Promise<WithholdingResult[]> {
    if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > 400) throw invalid('Retenções: de 1 a 400 por nota.');
    const list = inputs.map(checked);
    const ids = list.map((input) => withholdingSettlementId(scope, input.fiscalDocumentId, input.installmentId, input.kind));
    if (new Set(ids).size !== ids.length) throw invalid('A mesma retenção (nota, parcela e tributo) veio repetida.');

    // 1. Confere TUDO antes de gravar: replay, conflito e o aberto de cada parcela.
    const installments = new Map((await this.deps.repository.lockInstallments(tx, scope, [...new Set(list.map((input) => input.installmentId))])).map((row) => [row.id, row]));
    await this.deps.repository.lockDocuments(tx, scope, [...installments.values()].map((row) => row.documentId));
    const pending = new Map<string, number>();
    const fresh: boolean[] = [];
    for (const [index, input] of list.entries()) {
      const existing = await this.deps.repository.findSettlement(tx, scope, ids[index]!);
      if (existing) {
        if (existing.kind !== 'baixa' || existing.source !== 'retencao' || existing.installmentId !== input.installmentId || existing.principalCents !== input.amountCents
          || existing.sourceRef !== input.fiscalDocumentId) {
          throw new FinanceContractError('FINANCE_WITHHOLDING_CONFLICT', undefined, { settlementId: ids[index] });
        }
        fresh.push(false);
        continue;
      }
      const installment = installments.get(input.installmentId);
      if (!installment) throw new FinanceLedgerError('FINANCE_INSTALLMENT_NOT_FOUND');
      const open = installment.status === 'aberta' || installment.status === 'parcial' ? installment.amountCents - installment.paidCents : 0;
      const wanted = (pending.get(installment.id) ?? 0) + input.amountCents;
      if (wanted > open) {
        throw new FinanceContractError('FINANCE_WITHHOLDING_EXCEEDS_OPEN', undefined, { installmentId: installment.id, openCents: open, withheldCents: wanted });
      }
      pending.set(installment.id, wanted);
      fresh.push(true);
    }

    // 2. Grava as novas (cada uma com o próprio evento, na mesma transação).
    const results: WithholdingResult[] = [];
    for (const [index, input] of list.entries()) {
      if (!fresh[index]) {
        results.push({ settlementId: ids[index]!, replayed: true });
        continue;
      }
      const view = await this.deps.ledger.recordNoCashSettlement(tx, this.actor, scope, {
        id: ids[index]!, installmentId: input.installmentId, source: 'retencao', sourceRef: input.fiscalDocumentId, amountCents: input.amountCents,
        paidOn: input.factDate, categoryKey: FINANCE_SYSTEM_CATEGORIES.withholding.key,
        event: ({ settlement, document, entries }) => withholdingRecordedAccountingEvent(scope, {
          settlementId: settlement.id, fiscalDocumentId: input.fiscalDocumentId, financeDocumentId: document.id, installmentId: input.installmentId, taxKind: input.kind,
          direction: document.direction, occurredOn: settlement.paidOn, fiscalEnvironment: input.fiscalEnvironment, ledgerEntries: entries,
          actor: { actorId: this.actor.actorId, actorKind: 'sistema' },
        }),
      });
      results.push({ settlementId: view.settlement.id, replayed: view.replayed });
    }
    return results;
  }

  async reverseWithholding(tx: Tx, scope: FinanceScope, input: { fiscalDocumentId: string; reason: string }): Promise<{ reversed: number }> {
    if (!input || !isLedgerUuid(input.fiscalDocumentId)) throw invalid('Nota: identificador inválido.');
    if (typeof input.reason !== 'string' || input.reason.trim() === '' || input.reason.length > 500) throw invalid('Motivo do estorno: até 500 caracteres.');
    const rows = await this.deps.repository.listSettlementsBySource(tx, scope, 'retencao', input.fiscalDocumentId.toLowerCase());
    const reversed = new Set(rows.filter((row) => row.kind === 'estorno').map((row) => row.reversalOf));
    let count = 0;
    for (const original of rows.filter((row) => row.kind === 'baixa' && !reversed.has(row.id))) {
      // O estorno aponta para o evento da retenção (FK `reversal_of`): sem ele, falha fechada (nada é estornado).
      const recorded = await this.deps.ledger.accountingEvents.findBySource(tx, scope, 'finance', original.id);
      if (!recorded) throw invalid('Retenção sem o evento contábil original: nada foi estornado.');
      const view = await this.deps.ledger.reverseNoCashSettlement(tx, this.actor, scope, {
        settlementId: original.id, reason: input.reason, withCancelledSale: true,
        event: ({ reversal, entries }) => withholdingReversedAccountingEvent(scope, { original: recorded, reversalSettlementId: reversal.id, occurredOn: reversal.paidOn,
          ledgerEntries: entries, actor: { actorId: this.actor.actorId, actorKind: 'sistema' } }),
      });
      if (!view.replayed) count += 1;
    }
    return { reversed: count };
  }

  async titlesForSale(tx: Tx, scope: FinanceScope, input: { salesDocumentId: string | null; posSaleId: string | null }): Promise<string[]> {
    const ids: string[] = [];
    if (input.salesDocumentId) ids.push(...await this.deps.repository.findDocumentsByOrigin(tx, scope, ['venda', 'contrato'], input.salesDocumentId.toLowerCase()));
    if (input.posSaleId) ids.push(...await this.deps.repository.findDocumentsByOrigin(tx, scope, ['pdv'], input.posSaleId.toLowerCase()));
    return [...new Set(ids)];
  }

  async titleState(tx: Tx, scope: FinanceScope, input: { financeDocumentId: string; fiscalDocumentId: string }): Promise<TitleSettlementState | null> {
    const aggregate = isLedgerUuid(input.financeDocumentId) ? await this.deps.repository.findDocument(tx, scope, input.financeDocumentId) : null;
    return aggregate ? titleStateOf(scope, aggregate, input.fiscalDocumentId.toLowerCase()) : null;
  }

  async titleDates(tx: Tx, scope: FinanceScope, input: { fiscalDocumentId: string; salesDocumentId: string | null; posSaleId: string | null }): Promise<string[]> {
    const withheld = await this.deps.repository.listSettlementsBySource(tx, scope, 'retencao', input.fiscalDocumentId.toLowerCase());
    const installments = withheld.length === 0 ? [] : await this.deps.repository.readInstallments(tx, scope, [...new Set(withheld.map((row) => row.installmentId))]);
    const ids = new Set([...(await this.titlesForSale(tx, scope, input)).slice(0, 1), ...installments.map((row) => row.documentId)]);
    const dates = new Set<string>();
    for (const id of ids) {
      const aggregate = await this.deps.repository.findDocument(tx, scope, id);
      if (aggregate) dates.add(aggregate.document.competenceDate);
    }
    return [...dates];
  }
}

/** Situação do título a partir do agregado (função pura). */
export function titleStateOf(scope: FinanceScope, aggregate: DocumentAggregate, fiscalDocumentId: string): TitleSettlementState {
  const reversed = new Set(aggregate.settlements.filter((row) => row.kind === 'estorno' && row.reversalOf).map((row) => row.reversalOf!));
  const active = aggregate.settlements.filter((row) => row.kind === 'baixa' && !reversed.has(row.id));
  const cash = active.filter((row) => row.bankAccountId !== null);
  const latest = [...cash].sort((left, right) => (left.paidOn === right.paidOn ? left.createdAt.localeCompare(right.createdAt) : left.paidOn.localeCompare(right.paidOn))).at(-1);
  const withheld: Partial<Record<WithholdingKind, number>> = {};
  for (const row of active.filter((settlement) => settlement.source === 'retencao' && settlement.sourceRef === fiscalDocumentId)) {
    const kind = kindOf(scope, fiscalDocumentId, row);
    if (kind) withheld[kind] = (withheld[kind] ?? 0) + row.principalCents;
  }
  return {
    documentId: aggregate.document.id, direction: aggregate.document.direction, status: aggregate.document.status,
    hasOpenInstallment: aggregate.installments.some((row) => row.status === 'aberta' || row.status === 'parcial'),
    cashSettledCents: cash.reduce((sum, row) => sum + row.principalCents - row.discountCents, 0),
    discountCents: cash.reduce((sum, row) => sum + row.discountCents, 0),
    returnedCents: active.filter((row) => row.source === 'devolucao').reduce((sum, row) => sum + row.principalCents, 0),
    cancelledInstallments: aggregate.installments.some((row) => row.status === 'cancelada'),
    renegotiatedInstallments: aggregate.installments.some((row) => row.status === 'renegociada'),
    lastSettlementId: latest?.id ?? null, settledOn: latest?.paidOn ?? null, withheld,
  };
}

function kindOf(scope: FinanceScope, fiscalDocumentId: string, row: SettlementRow): WithholdingKind | null {
  return WITHHOLDING_KINDS.find((kind) => withholdingSettlementId(scope, fiscalDocumentId, row.installmentId, kind) === row.id.toLowerCase()) ?? null;
}
