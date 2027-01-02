import { sql } from 'drizzle-orm';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import {
  FINANCE_DIRECTIONS,
  FINANCE_ORIGINS,
  FINANCE_PAYMENT_METHODS,
  FISCAL_FINANCE_ORIGINS,
  MAX_CONSUMER_FINE_BP,
  addMonthsClamped,
  businessToday,
  computeAmountDue,
} from '../../../../shared/src/finance.js';
import { splitInstallments, sumCents } from '../../../../shared/src/money.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { MONEY_ROUNDING_RULE_VERSION } from '../../../../shared/src/rounding.js';

import { accountingEventId, actorKindOf, AutoAccountingEventSink, buildAccountingEvent, competenceOf, fiscalAccountingFactId, linesFromLedgerEntries, PostgresAccountingEventRepository }
  from '../../accounting-events/index.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { cancellationDate, openDay, reversalPosting } from '../period-lock/reversal-date.js';
import { DrizzleFinanceSetupRepository } from '../setup/setup.repository.js';
import { FinanceServiceError, translateFinanceServiceError } from './finance.errors.js';
import {
  adjustmentEntries,
  cancellationEntries,
  deductionEntries,
  documentEntries,
  inheritedAllocations,
  mirrorEntries,
  renegotiationAllocations,
  settlementEntries,
  transferEntries,
} from './ledger-postings.js';
import { DrizzleFinanceLedgerRepository } from './ledger.repository.js';
import { applyChargesCredit, chargesCredit, chargesCreditShare, ownCharges } from './settlement-imputation.js';
import { FinanceLedgerError, NO_CASH_SETTLEMENT_SOURCES, SETTLEMENT_SOURCES, isLedgerUuid, isNoCashSource, openCentsOf, periodClosedError } from './ledger.types.js';
import { assertOriginAllows, isLockedOrigin } from './origin-locks.js';
import { partyReach } from '../../parties/party-reach.js';

import type { PartyRole } from '../../parties/parties.types.js';
import type { ReachableParty } from '../../parties/party-reach.js';
import type { CancellationDateRule, ReversalDateRule, ReversalPosting } from '../period-lock/reversal-date.js';
import type { AmountDue, FinanceDirection, FinanceOrigin, FinancePaymentMethod } from '../../../../shared/src/finance.js';
import type { AccountingEventDraft, AccountingEventPayload, AccountingEventRecordResult, AccountingEventSink } from '../../accounting-events/index.js';
import type { FinanceSystemCategoryKey } from '../setup/system-categories.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceBankAccount, FinanceScope, FinanceSetupRepository } from '../setup/setup.repository.js';
import type { BankAccountCashSummary, BankAccountLedgerProbe } from '../setup/setup.service.js';
import type { SystemCategoryIds } from './ledger-postings.js';
import type { FinanceLedgerRepository } from './ledger.repository.js';
import type {
  DocumentAggregate,
  DocumentRow,
  InstallmentRow,
  LateFactRef,
  LateFactSubject,
  LedgerEntryRow,
  NewAllocation,
  NewDocument,
  NewInstallment,
  NewLateFact,
  NewLedgerEntry,
  NewSettlement,
  NewTransfer,
  NoCashSettlementSource,
  SettlementRow,
  SettlementSource,
  TransferRow,
} from './ledger.types.js';

/**
 * F3-B3: serviço de lançamentos. TODA movimentação do financeiro passa por aqui: grava o título, a
 * baixa, o estorno, a transferência e as linhas do razão (só inserção) na MESMA transação de quem chama
 * (`tx`, já no escopo da empresa), com o evento da trilha na mesma transação — se a trilha falhar, nada
 * fica. O repositório (B2) e o banco conferem as invariantes; aqui ficam as regras de negócio:
 *
 * - juros e multa pelo calendário bancário (`computeAmountDue`, A2) quando a baixa não traz os valores, menos o
 *   que baixas anteriores da parcela já pagaram adiantado de multa e juros (F3-ARRED, `chargesCredit`);
 * - baixa sem principal só com multa ou juros explícitos (imputação juros → multa → principal do pagamento a
 *   menor, CC art. 354; F3-ARRED): a parcela segue aberta;
 * - multa acima de 2 % em título a receber de pessoa física → 422 `FINANCE_CONSUMER_FINE_LIMIT` (CDC
 *   art. 52 § 1º); o padrão da empresa acima de 2 % vira 2 % para ela;
 * - escopo do ator (conta bancária e centro de custo do perfil) falha fechado → 403 `FINANCE_SCOPE_DENIED`
 *   (rateio sem centro conta como fora de um escopo restrito);
 * - travas por origem (`origin-locks.ts`) → 409 `FINANCE_TITLE_LOCKED_BY_ORIGIN`;
 * - idempotência: a chave vira o id (HKDF); repetir com o mesmo corpo devolve o mesmo resultado
 *   (`replayed: true`), com outro corpo → 422 `IDEMPOTENCY_KEY_REUSED`. A baixa trava a parcela antes de
 *   procurar a chave (o clique duplo espera e devolve a baixa do primeiro); título, transferência e
 *   renegociação gravam num ponto de salvamento e, se outra conexão gravou a mesma chave primeiro,
 *   devolvem o dela;
 * - mês fechado (R27 DIN-1): movimento de pessoa com data até o fechamento → 409 `FINANCE_PERIOD_CLOSED`; fato que chega sozinho (aviso de
 *   pagamento, nota, recorrência) entra no dia aberto e vira pendência com a data dele (`fin_late_facts`); estorno entra no dia de
 *   `period-lock/reversal-date.ts`. O banco recusa de novo qualquer gravação com data em mês fechado.
 */

/** F4-H4: `fiscal` = o contrato F3↔F4 (retenção, devolução e a conta a pagar da nota recebida). */
export const FINANCE_VIAS = ['api', 'venda', 'comissao', 'pdv', 'contrato', 'cobranca', 'conciliacao', 'lote', 'migracao', 'recorrencia', 'agente', 'fiscal'] as const;
export type FinanceVia = (typeof FINANCE_VIAS)[number];

/**
 * `lateFacts`: a pessoa só confirma um fato que já aconteceu fora do sistema (pagamento do lote, pagamento sem título): com data em mês
 * fechado, entra no dia aberto com pendência, como os fatos automáticos (`access: 'system'`).
 */
export type FinanceActor = { actorId: string; access: EffectiveAccess | 'system'; via: FinanceVia; lateFacts?: 'data_aberta' };

/** A importação de dados antigos nunca muda a data sozinha: a linha é recusada com o motivo. */
const acceptsLateFacts = (actor: FinanceActor) => (actor.access === 'system' || actor.lateFacts === 'data_aberta') && actor.via !== 'migracao';

export type InstallmentPlan =
  | Array<{ dueDate: string; amountCents: number; discountCents?: number; discountUntil?: string }>
  | { count: number; firstDueDate: string; every: 'mes' | 'semana' | 'quinzena' | { days: number } };

export interface CreateDocumentInput {
  direction: FinanceDirection;
  partyId?: string;
  description: string;
  documentNumber?: string;
  competenceDate: string;
  origin: FinanceOrigin;
  originRef?: string;
  ownerId: string;
  allocations: Array<{ categoryId: string; costCenterId?: string; amountCents: number }>;
  installments: InstallmentPlan;
  fineBp?: number;
  interestMonthlyBp?: number;
  expectedBankAccountId?: string;
  paymentMethod?: FinancePaymentMethod;
  notes?: string;
  idempotencyKey: string;
  settleNow?: { paidOn: string; bankAccountId: string; method: FinancePaymentMethod };
}

export type DocumentPatchInput = {
  description?: string;
  documentNumber?: string | null;
  notes?: string | null;
  competenceDate?: string;
  allocations?: Array<{ categoryId: string; costCenterId?: string | null; amountCents: number }>;
};

export interface SettleInput {
  installmentId: string;
  paidOn: string;
  bankAccountId: string;
  method: FinancePaymentMethod;
  principalCents?: number;
  fineCents?: number;
  interestCents?: number;
  discountCents?: number;
  source: SettlementSource;
  sourceRef?: string;
  idempotencyKey: string;
}

/** F4-H4: o que a baixa sem caixa grava (para quem chama montar o evento contábil com as linhas do razão). */
export type NoCashSettlementFacts = { settlement: NewSettlement; document: DocumentRow; entries: readonly NewLedgerEntry[] };
export type NoCashReversalFacts = { original: SettlementRow; reversal: NewSettlement; document: DocumentRow; entries: readonly NewLedgerEntry[]; occurredOn: string };

export interface NoCashSettlementInput {
  /** Id determinístico de quem chama (idempotência do fato). */
  id: string;
  installmentId: string;
  source: NoCashSettlementSource;
  /** A nota que gerou a baixa (id do documento fiscal). */
  sourceRef: string;
  amountCents: number;
  /** Data do fato (competência da dedução). */
  paidOn: string;
  categoryKey: FinanceSystemCategoryKey;
  /** R27-B6: a parte do valor que não é da `categoryKey` (tributo devolvido junto com a venda). Soma até `amountCents`. */
  split?: ReadonlyArray<{ categoryKey: FinanceSystemCategoryKey; amountCents: number }>;
  event: (facts: NoCashSettlementFacts) => AccountingEventPayload;
}

export interface NoCashReversalInput {
  settlementId: string;
  reason: string;
  /** O dia do fato que desfaz a baixa (cancelamento homologado). Padrão: hoje. */
  happenedOn?: string;
  /** O abatimento cai junto com a nota de venda cancelada: com o título em mês fechado, sai no dia aberto; senão, corrige o próprio mês (`cancellationDate`). */
  withCancelledSale?: true;
  event: (facts: NoCashReversalFacts) => AccountingEventPayload;
}

export type NoCashSettlementView = { settlement: SettlementRow; entries: LedgerEntryRow[]; replayed: boolean };

export type DocumentView = DocumentAggregate & { replayed: boolean };
export type SettlementView = { settlement: SettlementRow; installment: InstallmentRow; entries: LedgerEntryRow[]; replayed: boolean };
export type InstallmentView = InstallmentRow;
export type TransferView = { transfer: TransferRow; entries: LedgerEntryRow[]; replayed: boolean };

/** Grava o evento na trilha na transação da mudança (falha → a mudança é desfeita junto). */
export type FinanceLedgerAuditWriter<Tx> = (event: AuditEvent, tx: Tx, actor: FinanceActor) => Promise<void>;

export type FinanceParty = { id: string; kind: 'pf' | 'pj' | 'estrangeiro'; documentKind: 'cpf' | 'cnpj' | null } & Pick<ReachableParty, 'ownerId' | 'roles'>;

const CHOSEN_PARTY_ORIGINS: ReadonlySet<FinanceOrigin> = new Set(['manual', 'importacao', 'agente']);

/** Pessoa do título (para o teto da multa de pessoa física). `null` = não é desta empresa. */
export interface FinancePartyReader<Tx> {
  find(tx: Tx, scope: FinanceScope, partyId: string): Promise<FinanceParty | null>;
  /** F3-FIX11: nomes (para mostrar na tela, ex.: fornecedor do item do lote), sem trava. Pessoa apagada não volta. */
  names?(tx: Tx, scope: FinanceScope, partyIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

export interface FinanceLedgerServiceDeps<Tx> {
  ledger: FinanceLedgerRepository<Tx>;
  setup: FinanceSetupRepository<Tx>;
  parties: FinancePartyReader<Tx>;
  audit: FinanceLedgerAuditWriter<Tx>;
  /** Ponto de salvamento: erro dentro desfaz só o que foi feito nele (a transação de quem chama continua). */
  savepoint<T>(tx: Tx, work: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * F3-AE: log de eventos contábeis (outbox), gravado na MESMA transação do fato. Sem ele, o padrão
   * (`AutoAccountingEventSink`) grava na tabela `accounting_events` quando a transação é do Postgres e num
   * log em memória desta instância no app de teste.
   */
  events?: AccountingEventSink<Tx>;
  now?: () => Date;
  /** R27 DIN-1: só os testes trocam; a regra que vale está em `REVERSAL_DATE_RULE`. */
  reversalDateRule?: ReversalDateRule;
  /** Só os testes trocam; a regra que vale está em `CANCELLATION_DATE_RULE`. */
  cancellationDateRule?: CancellationDateRule;
}

/** O que outro módulo (conciliação, cobrança, lote, contas) descreve para o razão gravar como evento contábil. */
export type AccountingEventRequest = Omit<AccountingEventDraft, 'actor'> & { actor: FinanceActor | { actorId: string; actorKind: AccountingEventDraft['actor']['actorKind'] } };

const ID_INFO = {
  document: 'dz23:fin-document:v1',
  installment: 'dz23:fin-installment:v1',
  settlement: 'dz23:fin-settlement:v1',
  transfer: 'dz23:fin-transfer:v1',
  transferReversal: 'dz23:fin-transfer-reversal:v1',
  renegotiation: 'dz23:fin-renegotiation:v1',
} as const;

/** F3-AE: ids dos fatos que não têm linha própria (reprogramação), para a chave de idempotência do evento. */
const ACCOUNTING_ID_INFO = { reschedule: 'dz23:acc-fact-reschedule:v1' } as const;

const UNDONE_NOTE = 'O lançamento foi desfeito; não há mais o que conferir nele.';
/** O mesmo dinheiro já está na pendência do título. */
const SAME_FACT_NOTE = 'Mesmo fato da pendência do título, que tem o valor inteiro.';

const MAX_OWNER_TRANSFER = 200;
const MAX_IDS = 360;

const lower = (value: string) => value.toLowerCase();
const lowerOrNull = (value: string | null | undefined) => (value === null || value === undefined ? null : value.toLowerCase());
const invalid = (message: string) => new FinanceServiceError('FINANCE_INPUT_INVALID', message);
const isConsumer = (party: FinanceParty) => party.kind === 'pf' || party.documentKind === 'cpf';

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}
function requireText(value: unknown, label: string, max: number): string {
  if (!isText(value, max)) throw invalid(`${label}: informe um texto de até ${max} caracteres.`);
  return value;
}
function requireDate(value: unknown, label: string): string {
  if (typeof value !== 'string' || !isValidIsoDate(value)) throw invalid(`${label}: use uma data válida (AAAA-MM-DD).`);
  return value;
}
function requireKey(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 200) throw invalid('Chave de idempotência: use de 8 a 200 caracteres.');
  return value;
}
function optionalCents(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid(`${label}: valor em centavos inválido.`);
  return value;
}
function requireOneOf<T extends string>(value: unknown, options: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(options as readonly string[]).includes(value)) throw invalid(`${label}: valor fora da lista.`);
  return value as T;
}
function requireIds(value: unknown, label: string, max: number): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) throw invalid(`${label}: escolha de 1 a ${max}.`);
  const ids = value.map((id) => {
    if (!isLedgerUuid(id)) throw invalid(`${label}: identificador inválido.`);
    return lower(id);
  });
  if (new Set(ids).size !== ids.length) throw invalid(`${label}: item repetido.`);
  return ids;
}

function shiftDays(day: string, days: number): string {
  const [year, month, dayOfMonth] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, dayOfMonth + days)).toISOString().slice(0, 10);
}

type ResolvedInstallment = { number: number; dueDate: string; amountCents: number; discountCents: number; discountUntil: string | null };

/** Parcelas pedidas: a lista como veio, ou geradas (`splitInstallments`: centavos que sobram na 1ª). */
export function resolveInstallments(plan: InstallmentPlan, totalCents: number): ResolvedInstallment[] {
  if (Array.isArray(plan)) {
    if (plan.length === 0 || plan.length > MAX_IDS) throw invalid('Parcelas: de 1 a 360.');
    return plan.map((item, index) => ({
      number: index + 1,
      dueDate: requireDate(item?.dueDate, 'Vencimento'),
      amountCents: item.amountCents,
      discountCents: optionalCents(item.discountCents, 'Desconto') ?? 0,
      discountUntil: item.discountUntil === undefined || item.discountUntil === null ? null : requireDate(item.discountUntil, 'Desconto até'),
    }));
  }
  if (!plan || typeof plan !== 'object' || !Number.isInteger(plan.count) || plan.count < 1 || plan.count > MAX_IDS) throw invalid('Parcelas: de 1 a 360.');
  const first = requireDate(plan.firstDueDate, 'Primeiro vencimento');
  const step = (index: number): string => {
    if (plan.every === 'mes') return addMonthsClamped(first, index);
    if (plan.every === 'semana') return shiftDays(first, 7 * index);
    if (plan.every === 'quinzena') return shiftDays(first, 15 * index);
    if (plan.every && typeof plan.every === 'object' && Number.isInteger(plan.every.days) && plan.every.days >= 1 && plan.every.days <= 366) {
      return shiftDays(first, plan.every.days * index);
    }
    throw invalid('Periodicidade das parcelas: mês, semana, quinzena ou a cada N dias (1 a 366).');
  };
  return splitInstallments(totalCents, plan.count).map((amountCents, index) => ({ number: index + 1, dueDate: step(index), amountCents, discountCents: 0, discountUntil: null }));
}

/* ------------------------------------------------------------------------------------------------
 * Escopo do ator (conta bancária e centro de custo do perfil)
 * ---------------------------------------------------------------------------------------------- */

type ScopeList = ReadonlySet<string> | 'all';

function actorScopes(actor: FinanceActor): { costCenters: ScopeList; accounts: ScopeList } {
  if (actor.access === 'system') return { costCenters: 'all', accounts: 'all' };
  const access = actor.access as unknown;
  if (!access || typeof access !== 'object') return { costCenters: new Set(), accounts: new Set() };
  const effective = access as Partial<EffectiveAccess>;
  if (effective.isOwner === true) return { costCenters: 'all', accounts: 'all' };
  const list = (value: unknown): ScopeList => (value === 'all' ? 'all'
    : new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id !== '').map(lower) : []));
  const scopes = effective.scopes && typeof effective.scopes === 'object' ? effective.scopes : undefined;
  return { costCenters: list(scopes?.costCenterIds), accounts: list(scopes?.bankAccountIds) };
}

function assertCostCenters(actor: FinanceActor, allocations: ReadonlyArray<{ costCenterId?: string | null }>): void {
  const { costCenters } = actorScopes(actor);
  if (costCenters === 'all') return;
  for (const allocation of allocations) {
    if (!allocation.costCenterId || !costCenters.has(lower(allocation.costCenterId))) throw new FinanceServiceError('FINANCE_SCOPE_DENIED');
  }
}

function assertAccounts(actor: FinanceActor, ids: ReadonlyArray<string | null | undefined>): void {
  const { accounts } = actorScopes(actor);
  if (accounts === 'all') return;
  for (const id of ids) if (id && !accounts.has(lower(id))) throw new FinanceServiceError('FINANCE_SCOPE_DENIED');
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

const isConflict = (error: unknown) => error instanceof FinanceLedgerError
  && (error.code === 'FINANCE_IDEMPOTENCY_CONFLICT' || error.code === 'FINANCE_DUPLICATE_SOURCE');

export class FinanceLedgerService<Tx = unknown> {
  /** F3-AE: onde os eventos contábeis deste serviço são gravados (na transação de cada fato). */
  readonly accountingEvents: AccountingEventSink<Tx>;

  constructor(private readonly deps: FinanceLedgerServiceDeps<Tx>) {
    this.accountingEvents = deps.events ?? new AutoAccountingEventSink(deps.now);
  }

  /**
   * F3-AE: grava o evento contábil de um fato de outro módulo (conciliação, pagamento sem título, lote,
   * saldo inicial) na transação dele, pelo mesmo log do razão. Repetir o mesmo fato não cria outro evento.
   */
  async recordAccountingEvent(tx: Tx, scope: FinanceScope, request: AccountingEventRequest): Promise<AccountingEventRecordResult> {
    const actor = 'actorKind' in request.actor ? request.actor : { actorId: request.actor.actorId, actorKind: actorKindOf(request.actor) };
    return this.accountingEvents.record(tx, buildAccountingEvent(scope, { ...request, actor, timeZone: await this.timeZone(tx, scope) }));
  }

  /* ------------------------------------------- títulos ---------------------------------------- */

  createDocument(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: CreateDocumentInput): Promise<DocumentView> {
    return this.guard(() => this.createDocumentIn(tx, actor, scope, input));
  }

  updateDocument(tx: Tx, actor: FinanceActor, scope: FinanceScope, id: string, patch: DocumentPatchInput): Promise<DocumentView> {
    return this.guard(() => this.updateDocumentIn(tx, actor, scope, id, patch));
  }

  /** Quanto pagar da parcela numa data (multa, juros pro rata e desconto; calendário bancário). */
  amountDue(tx: Tx, scope: FinanceScope, installmentId: string, payDate: string): Promise<AmountDue> {
    return this.guard(async () => {
      requireDate(payDate, 'Data do pagamento');
      const installment = await this.lockInstallment(tx, scope, installmentId);
      if (installment.status !== 'aberta' && installment.status !== 'parcial') throw new FinanceLedgerError('INSTALLMENT_NOT_OPEN');
      const aggregate = await this.loadDocument(tx, scope, installment.documentId);
      return this.computeDue(aggregate, installment, installment.amountCents - installment.paidCents, payDate);
    });
  }

  /* ------------------------------------------- baixas ----------------------------------------- */

  settle(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: SettleInput): Promise<SettlementView> {
    return this.guard(() => this.settleIn(tx, actor, scope, input));
  }

  reverseSettlement(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: { settlementId: string; reason: string; idempotencyKey: string }): Promise<SettlementView> {
    return this.guard(() => this.reverseSettlementIn(tx, actor, scope, input));
  }

  /* ------------------------------------------- F4-H4: baixa sem caixa (contrato fiscal) ------- */

  /**
   * Retenção na fonte ou abatimento por devolução (ADR-0006 §2.2/§2.4): baixa SEM CONTA que quita principal da parcela e
   * lança só competência na categoria de sistema. Id determinístico de quem chama: repetir com os mesmos dados devolve a
   * mesma baixa (`replayed`); outro dado no mesmo id → `IDEMPOTENCY_KEY_REUSED`. O evento contábil vem de quem chama
   * (`event`), montado com as linhas do razão desta baixa, e é gravado na mesma transação.
   */
  recordNoCashSettlement(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: NoCashSettlementInput): Promise<NoCashSettlementView> {
    return this.guard(() => this.recordNoCashIn(tx, actor, scope, input));
  }

  /** Estorno da baixa sem caixa (cancelamento da nota): espelha as linhas; repetir devolve o mesmo estorno. */
  reverseNoCashSettlement(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: NoCashReversalInput): Promise<NoCashSettlementView> {
    return this.guard(() => this.reverseNoCashIn(tx, actor, scope, input));
  }

  /* ------------------------------------------- parcelas --------------------------------------- */

  /** `happenedOn`: o dia do fato que cancela (nota cancelada); sem ele, a parcela sai da competência do título. */
  cancelInstallments(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: { installmentIds: string[]; reason: string; happenedOn?: string }): Promise<{ cancelled: number }> {
    return this.guard(() => this.cancelInstallmentsIn(tx, actor, scope, input));
  }

  reschedule(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: { installmentId: string; dueDate: string; reason: string }): Promise<InstallmentView> {
    return this.guard(async () => {
      const dueDate = requireDate(input.dueDate, 'Novo vencimento');
      const reason = requireText(input.reason, 'Motivo', 500);
      const installment = await this.lockInstallment(tx, scope, input.installmentId);
      const aggregate = await this.loadDocument(tx, scope, installment.documentId);
      assertCostCenters(actor, aggregate.allocations);
      assertAccounts(actor, [installment.expectedBankAccountId]);
      assertOriginAllows(aggregate.document, actor.via, 'reprogramar');
      if (installment.status !== 'aberta' && installment.status !== 'parcial') throw new FinanceLedgerError('INSTALLMENT_NOT_OPEN');
      await this.deps.ledger.updateInstallment(tx, scope, installment.id, { dueDate, updatedBy: actor.actorId });
      await this.audit(tx, actor, scope, { action: 'finance.installment.reschedule', resource: 'fin_installments', recordId: installment.id,
        summary: `Parcela ${installment.number} reprogramada: ${reason}`.slice(0, 500), before: { dueDate: installment.dueDate }, after: { dueDate, reason } });
      // F3-AE: sem valor (informa a F8 e a F4). F3-FIX7b (lote 7): o fato sai do estado da parcela ANTES da mudança
      // (vencimento e versão `updated_at`) e do vencimento novo — sem o instante: a transação que falhou e é refeita
      // grava o MESMO evento; outra reprogramação parte de outra versão e vira outro fato.
      await this.emit(tx, actor, scope, 'finance.installment.reschedule', {
        type: 'finance.installment.rescheduled', occurredOn: await this.today(tx, scope), competence: competenceOf(aggregate.document.competenceDate),
        source: { domain: 'finance', entity: 'fin_installments', entityId: installment.id,
          eventId: deterministicUuid(ACCOUNTING_ID_INFO.reschedule, [installment.id, installment.dueDate, dueDate, installment.updatedAt]) },
        direction: aggregate.document.direction, lines: [],
        refs: { documentId: aggregate.document.id, installmentIds: [installment.id], previousDueDate: installment.dueDate, newDueDate: dueDate },
      });
      return this.lockInstallment(tx, scope, installment.id);
    });
  }

  renegotiate(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: {
    installmentIds: string[]; adjustmentCents: number; reason: string; installments: InstallmentPlan; idempotencyKey: string;
  }): Promise<DocumentView> {
    return this.guard(() => this.renegotiateIn(tx, actor, scope, input));
  }

  /* ------------------------------------------- contas ----------------------------------------- */

  transfer(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: {
    fromAccountId: string; toAccountId: string; amountCents: number; transferDate: string; description: string; idempotencyKey: string;
  }): Promise<TransferView> {
    return this.guard(() => this.transferIn(tx, actor, scope, input));
  }

  reverseTransfer(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: { transferId: string; reason: string }): Promise<TransferView> {
    return this.guard(() => this.reverseTransferIn(tx, actor, scope, input));
  }

  /* ------------------------------------------- dono ------------------------------------------- */

  transferOwner(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: { documentIds: string[]; ownerId: string }): Promise<{ moved: number }> {
    return this.guard(async () => {
      const ids = requireIds(input.documentIds, 'Títulos', MAX_OWNER_TRANSFER);
      const ownerId = requireText(input.ownerId, 'Novo responsável', 200);
      // FIX-F6-RISCO: parcelas antes dos títulos (a ordem de todo o financeiro); a parcela baixada no meio não troca de dono.
      const installmentIds: string[] = [];
      for (const id of ids) installmentIds.push(...(await this.loadDocument(tx, scope, id)).installments.map((row) => row.id));
      await this.deps.ledger.lockInstallments(tx, scope, installmentIds);
      await this.deps.ledger.lockDocuments(tx, scope, ids);
      const aggregates: DocumentAggregate[] = [];
      for (const id of ids) {
        const aggregate = await this.loadDocument(tx, scope, id);
        assertCostCenters(actor, aggregate.allocations);
        assertOriginAllows(aggregate.document, actor.via, 'dono');
        aggregates.push(aggregate);
      }
      let moved = 0;
      for (const aggregate of aggregates) {
        const open = aggregate.installments.filter((row) => (row.status === 'aberta' || row.status === 'parcial') && row.ownerId !== ownerId);
        if (aggregate.document.ownerId === ownerId && open.length === 0) continue;
        if (aggregate.document.ownerId !== ownerId) await this.deps.ledger.updateDocument(tx, scope, aggregate.document.id, { ownerId, updatedBy: actor.actorId });
        for (const row of open) await this.deps.ledger.updateInstallment(tx, scope, row.id, { ownerId, updatedBy: actor.actorId });
        moved += 1;
        await this.audit(tx, actor, scope, { action: 'finance.owner_transfer', resource: 'fin_documents', recordId: aggregate.document.id,
          summary: 'Responsável do título trocado', before: { ownerId: aggregate.document.ownerId }, after: { ownerId, installments: open.map((row) => row.number) } });
      }
      return { moved };
    });
  }

  /* =========================================== internos ======================================= */

  private async createDocumentIn(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: CreateDocumentInput): Promise<DocumentView> {
    if (!input || typeof input !== 'object') throw invalid('Envie os dados do título.');
    const key = requireKey(input.idempotencyKey);
    const direction = requireOneOf(input.direction, FINANCE_DIRECTIONS, 'Direção');
    const origin = requireOneOf(input.origin, FINANCE_ORIGINS, 'Origem');
    // F3-TARIFA: o título da tarifa do provedor (e da devolução dela) só nasce da liquidação da cobrança (`via: 'cobranca'`).
    // F4-H4: o crédito da devolução (`nota_fiscal`) e a conta da nota recebida (`nota_recebida`) só nascem pelo fiscal.
    if ((isLockedOrigin(origin) && actor.via !== origin) || origin === 'renegociacao' || (origin === 'migracao' && actor.via !== 'migracao')
      || (origin === 'cobranca' && actor.via !== 'cobranca') || ((FISCAL_FINANCE_ORIGINS as readonly string[]).includes(origin) && actor.via !== 'fiscal')) {
      throw new FinanceServiceError('FINANCE_ORIGIN_RESERVED');
    }
    if (!Array.isArray(input.allocations) || input.allocations.length === 0) throw invalid('Rateio: informe ao menos uma categoria com valor.');
    for (const allocation of input.allocations) {
      if (!allocation || typeof allocation.amountCents !== 'number' || !Number.isSafeInteger(allocation.amountCents) || allocation.amountCents <= 0) {
        throw invalid('Valor do rateio: centavos inteiros maiores que zero.');
      }
    }
    const allocations: NewAllocation[] = input.allocations.map((allocation, index) => ({ line: index + 1, categoryId: allocation.categoryId,
      costCenterId: allocation.costCenterId ?? null, amountCents: allocation.amountCents }));
    const totalCents = sumCents(allocations.map((allocation) => allocation.amountCents));
    const installments = resolveInstallments(input.installments, totalCents);
    if (input.settleNow) {
      requireDate(input.settleNow.paidOn, 'Data do pagamento');
      requireOneOf(input.settleNow.method, FINANCE_PAYMENT_METHODS, 'Forma de pagamento');
    }

    // F3-FIX2: o escopo do perfil vem ANTES do replay (a chave é da empresa; repetir a de outra pessoa não devolve título fora do escopo).
    assertCostCenters(actor, allocations);
    assertAccounts(actor, [input.expectedBankAccountId, input.settleNow?.bankAccountId]);
    const existing = await this.deps.ledger.findByIdempotencyKey(tx, scope, 'document', key);
    if (existing) return this.replayDocument(tx, scope, existing, input, allocations, installments);

    const accounts = await this.accounts(tx, scope);
    if (input.expectedBankAccountId) this.usableAccount(accounts, input.expectedBankAccountId);
    if (input.settleNow) this.usableAccount(accounts, input.settleNow.bankAccountId);

    const party = input.partyId ? await this.party(tx, scope, input.partyId) : null;
    // Título lançado à mão, por arquivo ou pela Sofia: a pessoa é escolhida aqui. Nas outras origens ela vem de um documento já aceito.
    if (party && CHOSEN_PARTY_ORIGINS.has(input.origin) && !(actor.access === 'system' || partyReach(actor.actorId, actor.access, scope)(party))) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
    const consumer = direction === 'receber' && party !== null && isConsumer(party);
    if (input.fineBp !== undefined && consumer && input.fineBp > MAX_CONSUMER_FINE_BP) throw new FinanceServiceError('FINANCE_CONSUMER_FINE_LIMIT');
    const settings = await this.deps.setup.getSettings(tx, scope);
    const fineBp = input.fineBp ?? (consumer ? Math.min(settings.defaultFineBp, MAX_CONSUMER_FINE_BP) : settings.defaultFineBp);
    const interestMonthlyBp = input.interestMonthlyBp ?? settings.defaultInterestMonthlyBp;

    const documentId = deterministicUuid(ID_INFO.document, [scope.tenantId, scope.companyId, key]);
    const posting = await this.postingDate(tx, actor, scope, requireDate(input.competenceDate, 'Data de competência'));
    const document: NewDocument = {
      id: documentId, direction, partyId: lowerOrNull(input.partyId), description: input.description, documentNumber: input.documentNumber ?? null,
      competenceDate: posting.date, origin, originRef: input.originRef ?? null, totalCents, installmentsCount: installments.length, fineBp, interestMonthlyBp,
      renegotiationId: null, ownerId: input.ownerId, notes: input.notes ?? null, idempotencyKey: key, createdBy: actor.actorId,
    };
    const rows: NewInstallment[] = installments.map((installment) => ({
      id: deterministicUuid(ID_INFO.installment, [documentId, String(installment.number)]), number: installment.number, dueDate: installment.dueDate,
      amountCents: installment.amountCents, discountCents: installment.discountCents, discountUntil: installment.discountUntil,
      expectedBankAccountId: lowerOrNull(input.expectedBankAccountId), paymentMethod: input.paymentMethod ?? null, ownerId: input.ownerId, createdBy: actor.actorId,
    }));

    const entries = documentEntries({ document, allocations, actorId: actor.actorId });
    try {
      await this.deps.savepoint(tx, async (inner) => {
        await this.deps.ledger.insertDocument(inner, scope, document, allocations, rows);
        await this.deps.ledger.insertEntries(inner, scope, entries);
      });
    } catch (error) {
      if (!isConflict(error)) throw error;
      const winner = await this.deps.ledger.findByIdempotencyKey(tx, scope, 'document', key);
      if (!winner) throw error;
      return this.replayDocument(tx, scope, winner, input, allocations, installments);
    }
    await this.audit(tx, actor, scope, { action: 'finance.document.create', resource: 'fin_documents', recordId: documentId,
      summary: `Título ${direction === 'receber' ? 'a receber' : 'a pagar'} lançado: ${input.description}`.slice(0, 500),
      after: { direction, origin, totalCents, installments: installments.length, fineBp, interestMonthlyBp, competenceDate: posting.date, partyId: document.partyId, ...lateAudit(posting) } });
    await this.recordLateFact(tx, actor, scope, posting, { subjectKind: 'titulo', subjectId: documentId, documentId, direction, amountCents: totalCents, ownerId: input.ownerId });
    await this.emit(tx, actor, scope, 'finance.document.create', {
      type: 'finance.document.created', occurredOn: await this.today(tx, scope), competence: competenceOf(posting.date),
      source: { domain: 'finance', entity: 'fin_documents', entityId: documentId, eventId: documentId }, direction,
      lines: linesFromLedgerEntries(entries, direction),
      refs: { documentId, installmentIds: rows.map((row) => row.id), partyId: document.partyId, origin },
      correlation: { idempotencyKey: key },
    });

    if (input.settleNow) {
      for (const row of rows) {
        const { settlement } = await this.settleIn(tx, actor, scope, { installmentId: row.id, paidOn: input.settleNow.paidOn, bankAccountId: input.settleNow.bankAccountId,
          method: input.settleNow.method, principalCents: row.amountCents, fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual',
          idempotencyKey: settleNowKey(documentId, row.number) });
        // Uma pendência por fato: o título já tem a dele, com o mesmo dinheiro. A da baixa fica guardada, encerrada, com a data pedida (a repetição a lê).
        if (posting.factDate !== null) await this.resolvePending(tx, actor, scope, { subjectKind: 'baixa', subjectId: settlement.id }, SAME_FACT_NOTE);
      }
    }
    return { ...(await this.loadDocument(tx, scope, documentId)), replayed: false };
  }

  private async replayDocument(tx: Tx, scope: FinanceScope, id: string, input: CreateDocumentInput, allocations: NewAllocation[],
    installments: ResolvedInstallment[]): Promise<DocumentView> {
    const stored = await this.loadDocument(tx, scope, id);
    const doc = stored.document;
    const lateOn = await this.lateFactDate(tx, scope, 'titulo', doc.id);
    const same = doc.direction === input.direction && doc.partyId === lowerOrNull(input.partyId) && doc.description === input.description
      && doc.documentNumber === (input.documentNumber ?? null) && (doc.competenceDate === input.competenceDate || lateOn === input.competenceDate) && doc.origin === input.origin
      && doc.originRef === (input.originRef ?? null) && doc.notes === (input.notes ?? null)
      && (input.fineBp === undefined || doc.fineBp === input.fineBp) && (input.interestMonthlyBp === undefined || doc.interestMonthlyBp === input.interestMonthlyBp)
      && stored.allocations.length === allocations.length
      && allocations.every((allocation, index) => {
        const row = stored.allocations[index]!;
        return row.categoryId === lower(allocation.categoryId) && row.costCenterId === lowerOrNull(allocation.costCenterId) && row.amountCents === allocation.amountCents;
      })
      && stored.installments.length === installments.length
      && installments.every((installment, index) => {
        const row = stored.installments[index]!;
        return row.dueDate === installment.dueDate && row.amountCents === installment.amountCents && row.discountCents === installment.discountCents
          && row.discountUntil === installment.discountUntil && row.expectedBankAccountId === lowerOrNull(input.expectedBankAccountId)
          && row.paymentMethod === (input.paymentMethod ?? null);
      });
    const nowSettled = stored.settlements.filter((row) => row.kind === 'baixa' && row.idempotencyKey?.startsWith(`fin-doc:${doc.id}:`));
    const settledLate = new Map<string, string | null>();
    for (const row of input.settleNow ? nowSettled : []) settledLate.set(row.id, await this.lateFactDate(tx, scope, 'baixa', row.id));
    const settledMatches = input.settleNow
      ? nowSettled.length === stored.installments.length && nowSettled.every((row) => (row.paidOn === input.settleNow!.paidOn || settledLate.get(row.id) === input.settleNow!.paidOn)
        && row.bankAccountId === lower(input.settleNow!.bankAccountId) && row.method === input.settleNow!.method)
      : nowSettled.length === 0;
    if (!same || !settledMatches) throw new FinanceServiceError('IDEMPOTENCY_KEY_REUSED');
    return { ...stored, replayed: true };
  }

  private async updateDocumentIn(tx: Tx, actor: FinanceActor, scope: FinanceScope, id: string, patch: DocumentPatchInput): Promise<DocumentView> {
    if (!patch || typeof patch !== 'object' || Object.values(patch).every((value) => value === undefined)) throw new FinanceServiceError('FINANCE_PATCH_EMPTY');
    // FIX-F6-RISCO: "sem baixa nem parcela cancelada" só vale com o título travado (a baixa no meio usaria o rateio antigo).
    const before = await this.loadLockedDocument(tx, scope, id);
    const doc = before.document;
    assertCostCenters(actor, before.allocations);
    const allocations = patch.allocations?.map((allocation, index) => ({ line: index + 1, categoryId: allocation.categoryId, costCenterId: allocation.costCenterId ?? null,
      amountCents: allocation.amountCents }));
    if (allocations) assertCostCenters(actor, allocations);
    const competenceChanges = patch.competenceDate !== undefined && patch.competenceDate !== doc.competenceDate;
    const repost = allocations !== undefined || competenceChanges;
    if (repost) {
      assertOriginAllows(doc, actor.via, allocations ? 'rateio' : 'competencia');
      if (doc.status !== 'ativo') throw new FinanceServiceError('FINANCE_DOCUMENT_NOT_ACTIVE');
      if (doc.origin === 'renegociacao') {
        throw new FinanceServiceError('FINANCE_DOCUMENT_HAS_MOVEMENT', 'O título de uma renegociação herda o rateio e a competência das parcelas antigas e não muda. Lance um ajuste se precisar.');
      }
      const moved = before.installments.some((row) => row.status === 'cancelada' || row.status === 'renegociada');
      // F3-FIX2: rateio OU competência só antes de qualquer baixa (o que a mensagem FINANCE_DOCUMENT_HAS_MOVEMENT promete).
      if (moved || before.settlements.length > 0) throw new FinanceServiceError('FINANCE_DOCUMENT_HAS_MOVEMENT');
    }
    await this.deps.ledger.updateDocument(tx, scope, doc.id, {
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.documentNumber !== undefined ? { documentNumber: patch.documentNumber } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
      ...(patch.competenceDate !== undefined ? { competenceDate: patch.competenceDate } : {}),
      ...(allocations !== undefined ? { allocations } : {}),
      updatedBy: actor.actorId,
    });
    let reposted: NewLedgerEntry[] = [];
    let revision = 0;
    if (repost) {
      const existing = await this.deps.ledger.listEntries(tx, scope, { documentId: doc.id });
      const reversed = new Set(existing.map((row) => row.reversalOf).filter((value): value is string => value !== null));
      const active = existing.filter((row) => row.basis === 'competencia' && row.sourceKind === 'documento' && row.reversalOf === null && !reversed.has(row.id));
      const after = await this.loadDocument(tx, scope, doc.id);
      revision = existing.length;
      reposted = [
        ...mirrorEntries({ originals: active, actorId: actor.actorId, description: `Relançamento: ${doc.description}` }),
        ...documentEntries({ document: after.document, allocations: after.allocations, actorId: actor.actorId, revision }),
      ];
      await this.deps.ledger.insertEntries(tx, scope, reposted);
    }
    const view = await this.loadDocument(tx, scope, doc.id);
    await this.audit(tx, actor, scope, { action: 'finance.document.update', resource: 'fin_documents', recordId: doc.id,
      summary: `Título alterado: ${view.document.description}`.slice(0, 500), before: documentAudit(before), after: documentAudit(view) });
    if (repost) {
      // F3-AE: só a mudança de valor (rateio/competência) é fato contábil; descrição, número e observação não.
      await this.emit(tx, actor, scope, 'finance.document.update', {
        type: 'finance.document.amended', occurredOn: await this.today(tx, scope), competence: competenceOf(view.document.competenceDate),
        source: { domain: 'finance', entity: 'fin_documents', entityId: doc.id, eventId: `${doc.id}:rev:${revision}` }, direction: doc.direction,
        lines: linesFromLedgerEntries(reposted, doc.direction),
        refs: { documentId: doc.id, partyId: doc.partyId, origin: doc.origin },
      });
    }
    return { ...view, replayed: false };
  }

  private async settleIn(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: SettleInput): Promise<SettlementView> {
    if (!input || typeof input !== 'object') throw invalid('Envie os dados da baixa.');
    const key = requireKey(input.idempotencyKey);
    const paidOn = requireDate(input.paidOn, 'Data da baixa');
    const method = requireOneOf(input.method, FINANCE_PAYMENT_METHODS, 'Forma de pagamento');
    const source = requireOneOf(input.source, SETTLEMENT_SOURCES, 'Origem da baixa');
    // F4-H4: retenção e devolução não têm dinheiro em conta: só pelo contrato fiscal (`recordNoCashSettlement`).
    if (isNoCashSource(source)) throw invalid('Origem da baixa: retenção e devolução só entram pela nota fiscal.');
    if (input.sourceRef !== undefined) requireText(input.sourceRef, 'Referência da origem', 200);
    if (!isLedgerUuid(input.bankAccountId)) throw invalid('Conta: identificador inválido.');
    const bankAccountId = lower(input.bankAccountId);
    const explicit = {
      principalCents: optionalCents(input.principalCents, 'Principal'), fineCents: optionalCents(input.fineCents, 'Multa'),
      interestCents: optionalCents(input.interestCents, 'Juros'), discountCents: optionalCents(input.discountCents, 'Desconto'),
    };

    // Trava a parcela ANTES de procurar a chave: o clique duplo espera aqui e encontra a baixa do primeiro.
    const installment = await this.lockInstallment(tx, scope, input.installmentId);
    // F3-FIX2: o escopo do perfil (centro do rateio e conta) vem ANTES do replay.
    // FIX-F6-RISCO: o rateio e o que já entrou no título inteiro são lidos com o título travado.
    const aggregate = await this.loadLockedDocument(tx, scope, installment.documentId);
    assertCostCenters(actor, aggregate.allocations);
    assertAccounts(actor, [input.bankAccountId]);
    const existing = await this.deps.ledger.findByIdempotencyKey(tx, scope, 'settlement', key);
    const lateOn = existing ? await this.lateFactDate(tx, scope, 'baixa', existing) : null;
    if (existing) return this.replaySettlement(tx, scope, existing, (row) => row.kind === 'baixa' && row.installmentId === installment.id && (row.paidOn === paidOn || lateOn === paidOn)
      && row.bankAccountId === lower(input.bankAccountId) && row.method === method && row.source === source && row.sourceRef === (input.sourceRef ?? null)
      && (Object.keys(explicit) as Array<keyof typeof explicit>).every((field) => explicit[field] === undefined || row[field] === explicit[field]));

    if (installment.status !== 'aberta' && installment.status !== 'parcial') throw new FinanceLedgerError('INSTALLMENT_NOT_OPEN');
    await this.lockAccounts(tx, scope, [input.bankAccountId]);
    this.usableAccount(await this.accounts(tx, scope), input.bankAccountId);
    // R27 DIN-1: multa e juros continuam contados até o dia em que se pagou (`paidOn`); a gravação entra no dia aberto.
    const posting = await this.postingDate(tx, actor, scope, paidOn);

    const open = installment.amountCents - installment.paidCents;
    const principalCents = explicit.principalCents ?? open;
    if (principalCents < 0) throw invalid('Principal: valor maior que zero.');
    if (principalCents > open) throw new FinanceLedgerError('SETTLEMENT_EXCEEDS_OPEN');
    const computed = this.computeDue(aggregate, installment, principalCents, paidOn);
    const fineCents = explicit.fineCents ?? computed.fineCents;
    const interestCents = explicit.interestCents ?? computed.interestCents;
    // F3-ARRED: principal 0 só quando o pagamento a menor foi imputado em multa ou juros (CC art. 354).
    if (principalCents === 0 && fineCents + interestCents <= 0) throw invalid('Principal: valor maior que zero.');
    const discountCents = explicit.discountCents ?? computed.discountCents;
    // Multa, juros ou desconto digitados diferentes da conta do servidor: vale o digitado, e a trilha guarda os dois.
    const typedCharges = fineCents !== computed.fineCents || interestCents !== computed.interestCents || discountCents !== computed.discountCents;
    const totalCents = sumCents([principalCents, fineCents, interestCents, -discountCents]);
    if (totalCents < 0) throw invalid('Desconto: não pode passar do valor pago.');

    const settlementId = deterministicUuid(ID_INFO.settlement, [scope.tenantId, scope.companyId, key]);
    // F3-FIX9: retrato dos encargos do PRÓPRIO principal quitado (condições e regra de hoje) — o crédito de encargos das
    // baixas seguintes sai daqui, não das condições que o título tiver depois.
    const own = ownCharges(principalCents, installment, paidOn, { fineBp: aggregate.document.fineBp, interestMonthlyBp: aggregate.document.interestMonthlyBp });
    const row: NewSettlement = { id: settlementId, installmentId: installment.id, kind: 'baixa', reversalOf: null, paidOn: posting.date, bankAccountId,
      principalCents, fineCents, interestCents, discountCents, totalCents, method, source, sourceRef: input.sourceRef ?? null, idempotencyKey: key, reason: null,
      createdBy: actor.actorId, ownFineCents: own.fineCents, ownInterestCents: own.interestCents, chargesRoundingRule: MONEY_ROUNDING_RULE_VERSION };
    const categories = fineCents + interestCents + discountCents > 0 ? await this.systemCategories(tx, scope, aggregate.document.direction) : null;
    const existingEntries = await this.deps.ledger.listEntries(tx, scope, { documentId: aggregate.document.id });
    const entries = settlementEntries({ document: aggregate.document, allocations: aggregate.allocations, installmentId: installment.id,
      settlement: { ...row, bankAccountId }, existing: existingEntries, categories, actorId: actor.actorId });
    try {
      await this.deps.savepoint(tx, async (inner) => {
        await this.deps.ledger.insertSettlement(inner, scope, row);
        await this.deps.ledger.insertEntries(inner, scope, entries);
      });
    } catch (error) {
      if (!isConflict(error)) throw error;
      const winner = await this.deps.ledger.findByIdempotencyKey(tx, scope, 'settlement', key);
      if (!winner) throw error;
      return this.replaySettlement(tx, scope, winner, (stored) => stored.installmentId === installment.id && stored.paidOn === posting.date
        && stored.bankAccountId === row.bankAccountId && stored.method === method && stored.principalCents === principalCents);
    }
    await this.audit(tx, actor, scope, { action: 'finance.settlement.create', resource: 'fin_settlements', recordId: settlementId,
      summary: `Baixa da parcela ${installment.number}: ${aggregate.document.description}`.slice(0, 500),
      after: { documentId: aggregate.document.id, installmentId: installment.id, paidOn: posting.date, bankAccountId: row.bankAccountId, method, source, principalCents, fineCents,
        interestCents, discountCents, totalCents, ...lateAudit(posting),
        ...(typedCharges ? { computedFineCents: computed.fineCents, computedInterestCents: computed.interestCents, computedDiscountCents: computed.discountCents } : {}) } });
    await this.recordLateFact(tx, actor, scope, posting, { subjectKind: 'baixa', subjectId: settlementId, documentId: aggregate.document.id,
      direction: aggregate.document.direction, amountCents: totalCents || principalCents, ownerId: installment.ownerId });
    if ((totalCents || principalCents) === principalCents) await this.keepOneLateFact(tx, actor, scope, posting, aggregate.document, settlementId);
    await this.emit(tx, actor, scope, 'finance.settlement.create', {
      type: 'finance.settlement.created', occurredOn: posting.date, competence: competenceOf(posting.date),
      source: { domain: 'finance', entity: 'fin_settlements', entityId: settlementId, eventId: settlementId }, direction: aggregate.document.direction,
      lines: linesFromLedgerEntries(entries, aggregate.document.direction),
      refs: { documentId: aggregate.document.id, installmentIds: [installment.id], settlementId, partyId: aggregate.document.partyId, origin: source, method },
      correlation: { idempotencyKey: key, causationId: input.sourceRef ?? null },
    });
    return this.settlementView(tx, scope, settlementId, false);
  }

  private async reverseSettlementIn(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: { settlementId: string; reason: string; idempotencyKey: string }): Promise<SettlementView> {
    const key = requireKey(input?.idempotencyKey);
    const reason = requireText(input.reason, 'Motivo do estorno', 500);
    const original = await this.deps.ledger.findSettlement(tx, scope, input.settlementId);
    if (!original) throw new FinanceServiceError('FINANCE_SETTLEMENT_NOT_FOUND');
    if (original.kind !== 'baixa') throw new FinanceServiceError('FINANCE_REVERSAL_OF_REVERSAL');
    // F4-H4: a baixa sem caixa da nota (retenção, devolução) só é desfeita pelo fiscal (cancelamento da nota).
    if (isNoCashSource(original.source)) throw new FinanceServiceError('FINANCE_SETTLEMENT_FROM_FISCAL');
    const installment = await this.lockInstallment(tx, scope, original.installmentId);
    // Onda 4 (pendência da F3-FIX2): o escopo do perfil (centro do rateio e conta da baixa) vem ANTES do replay.
    const aggregate = await this.loadLockedDocument(tx, scope, installment.documentId);
    assertCostCenters(actor, aggregate.allocations);
    assertAccounts(actor, [original.bankAccountId]);
    const existing = await this.deps.ledger.findByIdempotencyKey(tx, scope, 'settlement', key);
    if (existing) return this.replaySettlement(tx, scope, existing, (row) => row.kind === 'estorno' && row.reversalOf === original.id && row.reason === reason);

    if (aggregate.settlements.some((row) => row.reversalOf === original.id)) throw new FinanceLedgerError('SETTLEMENT_ALREADY_REVERSED');
    // F3-FIX16 (M2): baixa ligada a uma linha do extrato conciliada não é estornada aqui — o extrato ficaria "tratado" sem o
    // movimento no razão. Desfazer a conciliação estorna a baixa_nova sozinho (o banco confere de novo).
    if (await this.deps.ledger.settlementReconciled?.(tx, scope, original.id)) throw new FinanceLedgerError('SETTLEMENT_RECONCILED');
    if (installment.status === 'cancelada' || installment.status === 'renegociada') throw new FinanceLedgerError('INSTALLMENT_STATUS_INVALID');
    await this.lockAccounts(tx, scope, [original.bankAccountId]);

    const reversalId = deterministicUuid(ID_INFO.settlement, [scope.tenantId, scope.companyId, key]);
    const reversedOn = await this.reversedOn(tx, scope, original.paidOn);
    const row: NewSettlement = { id: reversalId, installmentId: original.installmentId, kind: 'estorno', reversalOf: original.id, paidOn: reversedOn,
      bankAccountId: original.bankAccountId, principalCents: original.principalCents, fineCents: original.fineCents, interestCents: original.interestCents,
      discountCents: original.discountCents, totalCents: original.totalCents, method: original.method, source: original.source, sourceRef: null,
      idempotencyKey: key, reason, createdBy: actor.actorId };
    const originals = (await this.deps.ledger.listEntries(tx, scope, { settlementId: original.id })).filter((entry) => entry.reversalOf === null);
    const entries = mirrorEntries({ originals, settlementId: reversalId, actorId: actor.actorId, entryDate: reversedOn, description: reversalText('Estorno', original.paidOn, reversedOn, reason) });
    try {
      await this.deps.savepoint(tx, async (inner) => {
        await this.deps.ledger.insertSettlement(inner, scope, row);
        await this.deps.ledger.insertEntries(inner, scope, entries);
      });
    } catch (error) {
      if (!isConflict(error)) throw error;
      const winner = await this.deps.ledger.findByIdempotencyKey(tx, scope, 'settlement', key);
      if (!winner) throw error;
      return this.replaySettlement(tx, scope, winner, (stored) => stored.kind === 'estorno' && stored.reversalOf === original.id && stored.reason === reason);
    }
    await this.audit(tx, actor, scope, { action: 'finance.settlement.reverse', resource: 'fin_settlements', recordId: reversalId,
      summary: `Baixa estornada: ${reason}`.slice(0, 500),
      before: { settlementId: original.id, totalCents: original.totalCents, paidOn: original.paidOn, bankAccountId: original.bankAccountId },
      after: { reversalOf: original.id, reason, installmentId: original.installmentId, paidOn: reversedOn } });
    for (const kind of ['fato_atrasado', 'credito_usado'] as const) await this.resolvePending(tx, actor, scope, { kind, subjectKind: 'baixa', subjectId: original.id }, UNDONE_NOTE);
    // F3-AE: o estorno é um evento novo ligado ao original (nunca edita o original). Baixa gravada sem
    // evento (cópia do legado depois da 001770) ganha o evento original antes, com autor 'migration'.
    await this.ensureSettlementEvent(tx, scope, aggregate, original, originals);
    await this.emit(tx, actor, scope, 'finance.settlement.reverse', {
      type: 'finance.settlement.reversed', occurredOn: await this.today(tx, scope), competence: competenceOf(reversedOn),
      source: { domain: 'finance', entity: 'fin_settlements', entityId: reversalId, eventId: reversalId }, direction: aggregate.document.direction,
      lines: linesFromLedgerEntries(entries, aggregate.document.direction),
      refs: { documentId: aggregate.document.id, installmentIds: [original.installmentId], settlementId: original.id, partyId: aggregate.document.partyId,
        origin: original.source, method: original.method },
      reversalOf: accountingEventId(scope, 'finance', original.id),
      correlation: { idempotencyKey: key },
    });
    return this.settlementView(tx, scope, reversalId, false);
  }

  private async cancelInstallmentsIn(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: { installmentIds: string[]; reason: string; happenedOn?: string }): Promise<{ cancelled: number }> {
    const ids = requireIds(input?.installmentIds, 'Parcelas', MAX_IDS);
    const reason = requireText(input.reason, 'Motivo do cancelamento', 500);
    const rows = await this.deps.ledger.lockInstallments(tx, scope, ids);
    if (rows.length !== ids.length) throw new FinanceLedgerError('FINANCE_INSTALLMENT_NOT_FOUND');
    const byDocument = new Map<string, InstallmentRow[]>();
    for (const row of rows) byDocument.set(row.documentId, [...(byDocument.get(row.documentId) ?? []), row]);

    // FIX-F6-RISCO: outra parcela do mesmo título pode estar sendo cancelada agora: o acumulado e a situação são do título.
    await this.deps.ledger.lockDocuments(tx, scope, [...byDocument.keys()]);
    // Confere tudo antes de gravar qualquer coisa.
    const plans: Array<{ aggregate: DocumentAggregate; targets: InstallmentRow[] }> = [];
    for (const [documentId, installments] of byDocument) {
      const aggregate = await this.loadDocument(tx, scope, documentId);
      assertCostCenters(actor, aggregate.allocations);
      assertOriginAllows(aggregate.document, actor.via, 'cancelar');
      const targets: InstallmentRow[] = [];
      for (const row of installments.sort((left, right) => left.number - right.number)) {
        if (row.status === 'cancelada') continue;
        if (row.status === 'renegociada') throw new FinanceLedgerError('INSTALLMENT_STATUS_INVALID');
        if (row.paidCents > 0 || row.status === 'paga') throw new FinanceLedgerError('INSTALLMENT_HAS_SETTLEMENTS');
        targets.push(row);
      }
      plans.push({ aggregate, targets });
    }

    let cancelled = 0;
    for (const { aggregate, targets } of plans) {
      const competence = aggregate.document.competenceDate;
      const posting: PostingDate = input.happenedOn !== undefined ? await this.reversalPosting(tx, scope, competence, input.happenedOn)
        : await this.cancellationPosting(tx, scope, competence);
      const cancelledOn = posting.date;
      let cancelledBefore = aggregate.installments.filter((row) => row.status === 'cancelada').reduce((sum, row) => sum + row.amountCents, 0);
      for (const row of targets) {
        await this.deps.ledger.updateInstallment(tx, scope, row.id, { status: 'cancelada', cancelReason: reason, updatedBy: actor.actorId });
        const entries = cancellationEntries({ document: aggregate.document, allocations: aggregate.allocations, installmentId: row.id,
          amountCents: row.amountCents, cancelledBeforeCents: cancelledBefore, actorId: actor.actorId, entryDate: cancelledOn });
        await this.deps.ledger.insertEntries(tx, scope, entries);
        cancelledBefore += row.amountCents;
        cancelled += 1;
        await this.audit(tx, actor, scope, { action: 'finance.installment.cancel', resource: 'fin_installments', recordId: row.id,
          summary: `Parcela ${row.number} cancelada: ${reason}`.slice(0, 500), before: { status: row.status }, after: { status: 'cancelada', reason, amountCents: row.amountCents } });
        await this.recordLateFact(tx, actor, scope, posting, { subjectKind: 'titulo', subjectId: row.id, documentId: aggregate.document.id, direction: aggregate.document.direction,
          amountCents: row.amountCents, ownerId: row.ownerId });
        // F3-AE: parcela só se cancela uma vez (status 'cancelada' é pulado acima): o id da parcela é a chave.
        await this.emit(tx, actor, scope, 'finance.installment.cancel', {
          type: 'finance.installment.cancelled', occurredOn: input.happenedOn !== undefined ? cancelledOn : await this.today(tx, scope), competence: competenceOf(cancelledOn),
          source: { domain: 'finance', entity: 'fin_installments', entityId: row.id, eventId: `${row.id}:cancel` }, direction: aggregate.document.direction,
          lines: linesFromLedgerEntries(entries, aggregate.document.direction),
          refs: { documentId: aggregate.document.id, installmentIds: [row.id], partyId: aggregate.document.partyId, origin: aggregate.document.origin },
        });
      }
      const targetIds = new Set(targets.map((row) => row.id));
      if (targets.length > 0 && aggregate.document.status === 'ativo'
        && aggregate.installments.every((row) => row.status === 'cancelada' || targetIds.has(row.id))) {
        await this.deps.ledger.updateDocument(tx, scope, aggregate.document.id, { status: 'cancelado', updatedBy: actor.actorId });
        await this.resolvePending(tx, actor, scope, { subjectKind: 'titulo', subjectId: aggregate.document.id }, UNDONE_NOTE);
      }
    }
    return { cancelled };
  }

  private async renegotiateIn(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: {
    installmentIds: string[]; adjustmentCents: number; reason: string; installments: InstallmentPlan; idempotencyKey: string;
  }): Promise<DocumentView> {
    const key = requireKey(input?.idempotencyKey);
    const ids = requireIds(input.installmentIds, 'Parcelas', MAX_IDS);
    const reason = requireText(input.reason, 'Motivo da renegociação', 500);
    if (typeof input.adjustmentCents !== 'number' || !Number.isSafeInteger(input.adjustmentCents)) throw invalid('Ajuste: centavos inteiros (pode ser negativo).');
    const renegotiationId = deterministicUuid(ID_INFO.renegotiation, [scope.tenantId, scope.companyId, key]);
    const documentKey = `fin-reneg:${renegotiationId}`;
    const documentId = deterministicUuid(ID_INFO.document, [scope.tenantId, scope.companyId, documentKey]);

    const rows = await this.deps.ledger.lockInstallments(tx, scope, ids);
    if (rows.length !== ids.length) throw new FinanceLedgerError('FINANCE_INSTALLMENT_NOT_FOUND');
    if (await this.deps.ledger.findByIdempotencyKey(tx, scope, 'renegotiation', key)) {
      // F3-FIX2: o escopo do perfil (centros dos títulos das parcelas) vem ANTES do replay.
      for (const originalId of new Set(rows.map((row) => row.documentId))) assertCostCenters(actor, (await this.loadDocument(tx, scope, originalId)).allocations);
      return this.replayRenegotiation(tx, scope, documentId, rows, reason, input.installments, input.adjustmentCents);
    }

    await this.deps.ledger.lockDocuments(tx, scope, rows.map((row) => row.documentId));
    const aggregates = new Map<string, DocumentAggregate>();
    for (const row of rows) {
      if (!aggregates.has(row.documentId)) {
        const aggregate = await this.loadDocument(tx, scope, row.documentId);
        assertCostCenters(actor, aggregate.allocations);
        assertOriginAllows(aggregate.document, actor.via, 'renegociar');
        aggregates.set(row.documentId, aggregate);
      }
      if (row.status !== 'aberta' && row.status !== 'parcial') throw new FinanceLedgerError('INSTALLMENT_NOT_OPEN');
    }
    const documents = [...aggregates.values()].map((aggregate) => aggregate.document);
    const first = documents[0]!;
    if (documents.some((doc) => doc.direction !== first.direction || doc.partyId !== first.partyId)) throw new FinanceServiceError('FINANCE_RENEGOTIATION_INVALID');
    const openCents = sumCents(rows.map((row) => openCentsOf(row)));
    const totalCents = openCents + input.adjustmentCents;
    if (!Number.isSafeInteger(totalCents) || totalCents <= 0) throw new FinanceServiceError('FINANCE_RENEGOTIATION_INVALID');

    const categories = await this.systemCategories(tx, scope, first.direction);
    const inherited = inheritedAllocations(rows.map((row) => ({ openCents: openCentsOf(row), allocations: aggregates.get(row.documentId)!.allocations })));
    const allocations = renegotiationAllocations({ inherited, adjustmentCents: input.adjustmentCents, interestCategoryId: categories.interest });
    assertCostCenters(actor, allocations);
    const plan = resolveInstallments(input.installments, totalCents);
    const owners = new Set(documents.map((doc) => doc.ownerId));
    const ownerId = owners.size === 1 ? first.ownerId : actor.actorId;
    // F3-FUSO: a competência da renegociação é o "hoje" da empresa (derivada do instante no fuso dela).
    const competenceDate = await this.today(tx, scope);
    const document: NewDocument = {
      id: documentId, direction: first.direction, partyId: first.partyId,
      description: `Renegociação de ${rows.length} parcela${rows.length === 1 ? '' : 's'}: ${first.description}`.slice(0, 300), documentNumber: null, competenceDate,
      origin: 'renegociacao', originRef: null, totalCents, installmentsCount: plan.length, fineBp: first.fineBp, interestMonthlyBp: first.interestMonthlyBp,
      renegotiationId, ownerId, notes: reason, idempotencyKey: documentKey, createdBy: actor.actorId,
    };
    const installments: NewInstallment[] = plan.map((installment) => ({ id: deterministicUuid(ID_INFO.installment, [documentId, String(installment.number)]),
      number: installment.number, dueDate: installment.dueDate, amountCents: installment.amountCents, discountCents: installment.discountCents,
      discountUntil: installment.discountUntil, ownerId, createdBy: actor.actorId }));

    const adjustments = adjustmentEntries({ document, renegotiationId, inherited, adjustmentCents: input.adjustmentCents, categories, actorId: actor.actorId });
    try {
      await this.deps.savepoint(tx, async (inner) => {
        await this.deps.ledger.insertRenegotiation(inner, scope, { id: renegotiationId, direction: first.direction, partyId: first.partyId,
          adjustmentCents: input.adjustmentCents, reason, idempotencyKey: key, createdBy: actor.actorId },
        rows.map((row) => ({ installmentId: row.id, openCents: openCentsOf(row) })));
        for (const row of rows) await this.deps.ledger.updateInstallment(inner, scope, row.id, { status: 'renegociada', updatedBy: actor.actorId });
        await this.deps.ledger.insertDocument(inner, scope, document, allocations, installments);
        await this.deps.ledger.insertEntries(inner, scope, adjustments);
        const renegotiated = new Set(rows.map((row) => row.id));
        for (const aggregate of aggregates.values()) {
          const stillOpen = aggregate.installments.some((row) => !renegotiated.has(row.id) && (row.status === 'aberta' || row.status === 'parcial'));
          if (!stillOpen && aggregate.document.status === 'ativo') {
            await this.deps.ledger.updateDocument(inner, scope, aggregate.document.id, { status: 'renegociado', updatedBy: actor.actorId });
          }
        }
      });
    } catch (error) {
      if (!(isConflict(error) || (error instanceof FinanceLedgerError && error.code === 'FINANCE_INSTALLMENT_ALREADY_RENEGOTIATED'))) throw error;
      if (!(await this.deps.ledger.findByIdempotencyKey(tx, scope, 'renegotiation', key))) throw error;
      return this.replayRenegotiation(tx, scope, documentId, await this.deps.ledger.lockInstallments(tx, scope, ids), reason, input.installments, input.adjustmentCents);
    }
    await this.audit(tx, actor, scope, { action: 'finance.renegotiation.create', resource: 'fin_renegotiations', recordId: renegotiationId,
      summary: `Renegociação de ${rows.length} parcela(s): ${reason}`.slice(0, 500),
      before: { installments: rows.map((row) => ({ id: row.id, openCents: openCentsOf(row) })) },
      after: { documentId, totalCents, adjustmentCents: input.adjustmentCents, installments: plan.length } });
    // F3-AE: o título novo (sem linha de competência própria: herda a das parcelas antigas) e a renegociação
    // (só a diferença, acréscimo ou abatimento, que é o que vai ao razão).
    const competence = competenceOf(competenceDate);
    await this.emit(tx, actor, scope, 'finance.renegotiation.create', {
      type: 'finance.document.created', occurredOn: await this.today(tx, scope), competence,
      source: { domain: 'finance', entity: 'fin_documents', entityId: documentId, eventId: documentId }, direction: first.direction, lines: [],
      refs: { documentId, installmentIds: installments.map((row) => row.id), renegotiationId, partyId: first.partyId, origin: 'renegociacao' },
      correlation: { idempotencyKey: documentKey },
    });
    await this.emit(tx, actor, scope, 'finance.renegotiation.create', {
      type: 'finance.renegotiation.created', occurredOn: await this.today(tx, scope), competence,
      source: { domain: 'finance', entity: 'fin_renegotiations', entityId: renegotiationId, eventId: renegotiationId }, direction: first.direction,
      lines: linesFromLedgerEntries(adjustments, first.direction),
      refs: { documentId, installmentIds: rows.map((row) => row.id).sort(), renegotiationId, partyId: first.partyId },
      correlation: { idempotencyKey: key },
    });
    return { ...(await this.loadDocument(tx, scope, documentId)), replayed: false };
  }

  private async replayRenegotiation(tx: Tx, scope: FinanceScope, documentId: string, rows: InstallmentRow[], reason: string, plan: InstallmentPlan,
    adjustmentCents: number): Promise<DocumentView> {
    const stored = await this.deps.ledger.findDocument(tx, scope, documentId);
    if (!stored) throw new FinanceServiceError('IDEMPOTENCY_KEY_REUSED');
    // F3-FIX2: o mesmo pedido = as MESMAS parcelas originais (qualquer ordem) e o MESMO ajuste, além do motivo e do plano.
    const saved = stored.document.renegotiationId ? await this.deps.ledger.findRenegotiation(tx, scope, stored.document.renegotiationId) : null;
    const asked = [...new Set(rows.map((row) => lower(row.id)))].sort();
    const sameOriginals = saved !== null && saved.adjustmentCents === adjustmentCents && saved.installmentIds.length === asked.length
      && saved.installmentIds.every((id, index) => id === asked[index]);
    const wanted = resolveInstallments(plan, stored.document.totalCents);
    const same = sameOriginals && stored.document.notes === reason && rows.every((row) => row.status === 'renegociada') && wanted.length === stored.installments.length
      && wanted.every((installment, index) => stored.installments[index]!.dueDate === installment.dueDate && stored.installments[index]!.amountCents === installment.amountCents);
    if (!same) throw new FinanceServiceError('IDEMPOTENCY_KEY_REUSED');
    return { ...stored, replayed: true };
  }

  private async transferIn(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: {
    fromAccountId: string; toAccountId: string; amountCents: number; transferDate: string; description: string; idempotencyKey: string;
  }): Promise<TransferView> {
    const key = requireKey(input?.idempotencyKey);
    if (!isLedgerUuid(input.fromAccountId) || !isLedgerUuid(input.toAccountId)) throw invalid('Contas: identificador inválido.');
    if (lower(input.fromAccountId) === lower(input.toAccountId)) throw invalid('Transferência: escolha contas diferentes.');
    if (typeof input.amountCents !== 'number' || !Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw invalid('Valor: centavos inteiros maiores que zero.');
    const transferDate = requireDate(input.transferDate, 'Data da transferência');
    const description = requireText(input.description, 'Descrição', 300);
    const existing = await this.deps.ledger.findByIdempotencyKey(tx, scope, 'transfer', key);
    let lateOn = existing ? await this.lateFactDate(tx, scope, 'transferencia', existing) : null;
    const matches = (row: TransferRow) => row.reversalOf === null && row.fromAccountId === lower(input.fromAccountId) && row.toAccountId === lower(input.toAccountId)
      && row.amountCents === input.amountCents && (row.transferDate === transferDate || lateOn === transferDate) && row.description === description;
    if (existing) return this.replayTransfer(tx, scope, existing, matches);
    assertAccounts(actor, [input.fromAccountId, input.toAccountId]);
    await this.lockAccounts(tx, scope, [input.fromAccountId, input.toAccountId]);
    const accounts = await this.accounts(tx, scope);
    this.usableAccount(accounts, input.fromAccountId);
    this.usableAccount(accounts, input.toAccountId);

    const id = deterministicUuid(ID_INFO.transfer, [scope.tenantId, scope.companyId, key]);
    const posting = await this.postingDate(tx, actor, scope, transferDate);
    const row: NewTransfer = { id, fromAccountId: lower(input.fromAccountId), toAccountId: lower(input.toAccountId), amountCents: input.amountCents, transferDate: posting.date,
      description, reversalOf: null, reason: null, idempotencyKey: key, createdBy: actor.actorId };
    const entries = transferEntries({ transfer: row, actorId: actor.actorId });
    try {
      await this.deps.savepoint(tx, async (inner) => {
        await this.deps.ledger.insertTransfer(inner, scope, row);
        await this.deps.ledger.insertEntries(inner, scope, entries);
      });
    } catch (error) {
      if (!isConflict(error)) throw error;
      const winner = await this.deps.ledger.findByIdempotencyKey(tx, scope, 'transfer', key);
      if (!winner) throw error;
      lateOn = await this.lateFactDate(tx, scope, 'transferencia', winner);
      return this.replayTransfer(tx, scope, winner, matches);
    }
    await this.audit(tx, actor, scope, { action: 'finance.transfer.create', resource: 'fin_transfers', recordId: id, summary: `Transferência entre contas: ${description}`.slice(0, 500),
      after: { fromAccountId: row.fromAccountId, toAccountId: row.toAccountId, amountCents: row.amountCents, transferDate: posting.date, ...lateAudit(posting) } });
    await this.recordLateFact(tx, actor, scope, posting, { subjectKind: 'transferencia', subjectId: id, documentId: null, direction: null, amountCents: row.amountCents,
      ownerId: actor.actorId });
    await this.emit(tx, actor, scope, 'finance.transfer.create', {
      type: 'finance.transfer.created', occurredOn: posting.date, competence: competenceOf(posting.date),
      source: { domain: 'finance', entity: 'fin_transfers', entityId: id, eventId: id }, direction: null, lines: linesFromLedgerEntries(entries, null),
      refs: { transferId: id }, correlation: { idempotencyKey: key },
    });
    return this.transferView(tx, scope, id, false);
  }

  private async reverseTransferIn(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: { transferId: string; reason: string }): Promise<TransferView> {
    const reason = requireText(input?.reason, 'Motivo do estorno', 500);
    const original = await this.deps.ledger.findTransfer(tx, scope, input.transferId);
    if (!original) throw new FinanceServiceError('FINANCE_TRANSFER_NOT_FOUND');
    if (original.reversalOf !== null) throw new FinanceServiceError('FINANCE_REVERSAL_OF_REVERSAL');
    assertAccounts(actor, [original.fromAccountId, original.toAccountId]);
    await this.lockAccounts(tx, scope, [original.fromAccountId, original.toAccountId]);
    const lines = await this.deps.ledger.listEntries(tx, scope, { transferId: original.id });
    if (lines.some((line) => line.reversalOf !== null)) throw new FinanceLedgerError('FINANCE_TRANSFER_ALREADY_REVERSED');
    const id = deterministicUuid(ID_INFO.transferReversal, [original.id]);
    const reversedOn = await this.reversedOn(tx, scope, original.transferDate);
    const row: NewTransfer = { id, fromAccountId: original.toAccountId, toAccountId: original.fromAccountId, amountCents: original.amountCents,
      transferDate: reversedOn, description: `Estorno: ${original.description}`.slice(0, 300), reversalOf: original.id, reason, idempotencyKey: null,
      createdBy: actor.actorId };
    const mirrored = mirrorEntries({ originals: lines, actorId: actor.actorId, entryDate: reversedOn,
      description: reversalText('Estorno de transferência', original.transferDate, reversedOn, reason) });
    await this.deps.ledger.insertTransfer(tx, scope, row);
    await this.deps.ledger.insertEntries(tx, scope, mirrored);
    await this.audit(tx, actor, scope, { action: 'finance.transfer.reverse', resource: 'fin_transfers', recordId: id, summary: `Transferência estornada: ${reason}`.slice(0, 500),
      before: { transferId: original.id, amountCents: original.amountCents, transferDate: original.transferDate }, after: { reversalOf: original.id, reason, transferDate: reversedOn } });
    await this.resolvePending(tx, actor, scope, { subjectKind: 'transferencia', subjectId: original.id }, UNDONE_NOTE);
    const originalEvent = accountingEventId(scope, 'finance', original.id);
    await this.ensureAccountingEvent(tx, scope, {
      type: 'finance.transfer.created', occurredOn: original.transferDate, competence: competenceOf(original.transferDate),
      source: { domain: 'finance', entity: 'fin_transfers', entityId: original.id, eventId: original.id }, direction: null, lines: linesFromLedgerEntries(lines, null),
      refs: { transferId: original.id }, correlation: { idempotencyKey: original.idempotencyKey },
    });
    await this.emit(tx, actor, scope, 'finance.transfer.reverse', {
      type: 'finance.transfer.reversed', occurredOn: await this.today(tx, scope), competence: competenceOf(reversedOn),
      source: { domain: 'finance', entity: 'fin_transfers', entityId: id, eventId: id }, direction: null, lines: linesFromLedgerEntries(mirrored, null),
      refs: { transferId: original.id }, reversalOf: originalEvent,
    });
    const transfer = (await this.deps.ledger.findTransfer(tx, scope, id))!;
    const entries = (await this.deps.ledger.listEntries(tx, scope, { transferId: original.id })).filter((line) => line.reversalOf !== null);
    return { transfer, entries, replayed: false };
  }

  /* ------------------------------------------- F4-H4: baixa sem caixa ------------------------- */

  private async recordNoCashIn(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: NoCashSettlementInput): Promise<NoCashSettlementView> {
    if (!input || typeof input !== 'object' || !isLedgerUuid(input.id)) throw invalid('Baixa sem caixa: identificador inválido.');
    const source = requireOneOf(input.source, NO_CASH_SETTLEMENT_SOURCES, 'Origem da baixa sem caixa');
    const paidOn = requireDate(input.paidOn, 'Data do fato');
    const sourceRef = requireText(input.sourceRef, 'Referência da nota', 200);
    if (typeof input.amountCents !== 'number' || !Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw invalid('Valor: centavos inteiros maiores que zero.');
    const id = lower(input.id);
    const installment = await this.lockInstallment(tx, scope, input.installmentId);
    const aggregate = await this.loadLockedDocument(tx, scope, installment.documentId);
    assertCostCenters(actor, aggregate.allocations);
    const existing = await this.deps.ledger.findSettlement(tx, scope, id);
    let lateOn = existing ? await this.lateFactDate(tx, scope, 'baixa', id) : null;
    const same = (row: SettlementRow) => row.kind === 'baixa' && row.installmentId === installment.id && row.source === source
      && row.principalCents === input.amountCents && (row.paidOn === paidOn || lateOn === paidOn) && row.sourceRef === sourceRef;
    if (existing) return this.noCashView(tx, scope, existing, same(existing));
    if (installment.status !== 'aberta' && installment.status !== 'parcial') throw new FinanceLedgerError('INSTALLMENT_NOT_OPEN');
    if (input.amountCents > installment.amountCents - installment.paidCents) throw new FinanceLedgerError('SETTLEMENT_EXCEEDS_OPEN');

    const posting = await this.postingDate(tx, actor, scope, paidOn);
    const split = (input.split ?? []).filter((part) => part.amountCents !== 0);
    const splitCents = split.reduce((sum, part) => sum + part.amountCents, 0);
    if (split.some((part) => !Number.isSafeInteger(part.amountCents) || part.amountCents < 0) || splitCents > input.amountCents) throw invalid('Separação do valor: centavos inteiros que somem até o valor da baixa.');
    const parts: Array<{ categoryId: string; amountCents: number }> = [];
    for (const part of [{ categoryKey: input.categoryKey, amountCents: input.amountCents - splitCents }, ...split]) {
      parts.push({ categoryId: (await this.deps.setup.ensureSystemCategory(tx, scope, part.categoryKey)).id, amountCents: part.amountCents });
    }
    const row: NewSettlement = { id, installmentId: installment.id, kind: 'baixa', reversalOf: null, paidOn: posting.date, bankAccountId: null, principalCents: input.amountCents,
      fineCents: 0, interestCents: 0, discountCents: 0, totalCents: input.amountCents, method: 'outro', source, sourceRef, idempotencyKey: null, reason: null,
      createdBy: actor.actorId, ownFineCents: 0, ownInterestCents: 0, chargesRoundingRule: MONEY_ROUNDING_RULE_VERSION };
    const entries = deductionEntries({ document: aggregate.document, allocations: aggregate.allocations, installmentId: installment.id, settlement: row, source,
      parts, actorId: actor.actorId });
    try {
      await this.deps.savepoint(tx, async (inner) => {
        await this.deps.ledger.insertSettlement(inner, scope, row);
        await this.deps.ledger.insertEntries(inner, scope, entries);
      });
    } catch (error) {
      if (!isConflict(error)) throw error;
      const winner = await this.deps.ledger.findSettlement(tx, scope, id);
      if (!winner) throw error;
      lateOn = await this.lateFactDate(tx, scope, 'baixa', id);
      return this.noCashView(tx, scope, winner, same(winner));
    }
    const label = source === 'retencao' ? 'Retenção na fonte' : 'Abatimento por devolução';
    await this.audit(tx, actor, scope, { action: 'finance.settlement.create', resource: 'fin_settlements', recordId: id,
      summary: `${label} na parcela ${installment.number}: ${aggregate.document.description}`.slice(0, 500),
      after: { documentId: aggregate.document.id, installmentId: installment.id, paidOn: posting.date, source, sourceRef, principalCents: input.amountCents, cash: false, ...lateAudit(posting) } });
    await this.recordLateFact(tx, actor, scope, posting, { subjectKind: 'baixa', subjectId: id, documentId: aggregate.document.id, direction: aggregate.document.direction,
      amountCents: input.amountCents, ownerId: installment.ownerId });
    await this.accountingEvents.record(tx, input.event({ settlement: row, document: aggregate.document, entries }));
    return this.noCashView(tx, scope, (await this.deps.ledger.findSettlement(tx, scope, id))!, true, false);
  }

  private async reverseNoCashIn(tx: Tx, actor: FinanceActor, scope: FinanceScope, input: NoCashReversalInput): Promise<NoCashSettlementView> {
    const reason = requireText(input?.reason, 'Motivo do estorno', 500);
    const original = isLedgerUuid(input.settlementId) ? await this.deps.ledger.findSettlement(tx, scope, input.settlementId) : null;
    if (!original) throw new FinanceServiceError('FINANCE_SETTLEMENT_NOT_FOUND');
    if (original.kind !== 'baixa') throw new FinanceServiceError('FINANCE_REVERSAL_OF_REVERSAL');
    if (!isNoCashSource(original.source)) throw invalid('Só a baixa sem caixa da nota (retenção ou devolução) é estornada por aqui.');
    const installment = await this.lockInstallment(tx, scope, original.installmentId);
    const aggregate = await this.loadLockedDocument(tx, scope, installment.documentId);
    assertCostCenters(actor, aggregate.allocations);
    const done = aggregate.settlements.find((row) => row.reversalOf === original.id);
    if (done) return this.noCashView(tx, scope, done, true);

    const reversalId = deterministicUuid(ID_INFO.settlement, [scope.tenantId, scope.companyId, `fin-nocash-reversal:${original.id}`]);
    const posting = input.withCancelledSale ? await this.cancellationPosting(tx, scope, original.paidOn, [aggregate.document.competenceDate]) : await this.reversalPosting(tx, scope, original.paidOn, input.happenedOn);
    const reversedOn = posting.date;
    const row: NewSettlement = { id: reversalId, installmentId: original.installmentId, kind: 'estorno', reversalOf: original.id, paidOn: reversedOn, bankAccountId: null,
      principalCents: original.principalCents, fineCents: 0, interestCents: 0, discountCents: 0, totalCents: original.totalCents, method: original.method,
      source: original.source, sourceRef: original.sourceRef, idempotencyKey: null, reason, createdBy: actor.actorId };
    const originals = (await this.deps.ledger.listEntries(tx, scope, { settlementId: original.id })).filter((entry) => entry.reversalOf === null);
    const entries = mirrorEntries({ originals, settlementId: reversalId, actorId: actor.actorId, entryDate: reversedOn, description: reversalText('Estorno', original.paidOn, reversedOn, reason) });
    try {
      await this.deps.savepoint(tx, async (inner) => {
        await this.deps.ledger.insertSettlement(inner, scope, row);
        await this.deps.ledger.insertEntries(inner, scope, entries);
      });
    } catch (error) {
      if (!(isConflict(error) || (error instanceof FinanceLedgerError && error.code === 'SETTLEMENT_ALREADY_REVERSED'))) throw error;
      const winner = await this.deps.ledger.findSettlement(tx, scope, reversalId);
      if (!winner) throw error;
      return this.noCashView(tx, scope, winner, true);
    }
    await this.audit(tx, actor, scope, { action: 'finance.settlement.reverse', resource: 'fin_settlements', recordId: reversalId, summary: `Baixa sem caixa estornada: ${reason}`.slice(0, 500),
      before: { settlementId: original.id, principalCents: original.principalCents, source: original.source, paidOn: original.paidOn },
      after: { reversalOf: original.id, reason, paidOn: reversedOn, ...lateAudit(posting) } });
    await this.resolvePending(tx, actor, scope, { subjectKind: 'baixa', subjectId: original.id }, UNDONE_NOTE);
    await this.recordLateFact(tx, actor, scope, posting, { subjectKind: 'baixa', subjectId: reversalId, documentId: aggregate.document.id, direction: aggregate.document.direction,
      amountCents: original.principalCents, ownerId: installment.ownerId });
    await this.accountingEvents.record(tx, input.event({ original, reversal: row, document: aggregate.document, entries,
      occurredOn: input.happenedOn !== undefined || input.withCancelledSale ? reversedOn : await this.today(tx, scope) }));
    return this.noCashView(tx, scope, (await this.deps.ledger.findSettlement(tx, scope, reversalId))!, true, false);
  }

  /** `matches` falso → a mesma chave com outro dado (bug de quem chama): recusa sem gravar. */
  private async noCashView(tx: Tx, scope: FinanceScope, settlement: SettlementRow, matches: boolean, replayed = true): Promise<NoCashSettlementView> {
    if (!matches) throw new FinanceServiceError('IDEMPOTENCY_KEY_REUSED');
    const entries = await this.deps.ledger.listEntries(tx, scope, { settlementId: settlement.id });
    return { settlement, entries, replayed };
  }

  /* ------------------------------------------- apoio ------------------------------------------ */

  private computeDue(aggregate: DocumentAggregate, installment: InstallmentRow, baseCents: number, payDate: string): AmountDue {
    const fullPayment = baseCents === installment.amountCents - installment.paidCents;
    const terms = { fineBp: aggregate.document.fineBp, interestMonthlyBp: aggregate.document.interestMonthlyBp };
    const due = computeAmountDue({ openCents: baseCents, dueDate: installment.dueDate, payDate, terms: {
      ...terms, discountCents: fullPayment ? installment.discountCents : 0, discountUntil: installment.discountUntil, graceDays: 0,
    } });
    // F3-ARRED: multa e juros que baixas anteriores já pagaram por este principal aberto não são cobrados de novo.
    // F3-FIX9: a porção baixada agora usa só a PARTE dela no crédito (proporcional ao aberto; o aberto inteiro leva tudo).
    const id = installment.id.toLowerCase();
    const credit = chargesCredit(aggregate.settlements.filter((row) => row.installmentId.toLowerCase() === id), installment, terms);
    return applyChargesCredit(due, chargesCreditShare(credit, baseCents, installment.amountCents - installment.paidCents));
  }

  private async lockInstallment(tx: Tx, scope: FinanceScope, id: string): Promise<InstallmentRow> {
    const [row] = isLedgerUuid(id) ? await this.deps.ledger.lockInstallments(tx, scope, [id]) : [];
    if (!row) throw new FinanceLedgerError('FINANCE_INSTALLMENT_NOT_FOUND');
    return row;
  }

  private async loadDocument(tx: Tx, scope: FinanceScope, id: string): Promise<DocumentAggregate> {
    const aggregate = await this.deps.ledger.findDocument(tx, scope, id);
    if (!aggregate) throw new FinanceLedgerError('FINANCE_DOCUMENT_NOT_FOUND');
    return aggregate;
  }

  /** Trava o título e só então o lê (a parcela, quando há, já está travada por quem chama). */
  private async loadLockedDocument(tx: Tx, scope: FinanceScope, id: string): Promise<DocumentAggregate> {
    await this.deps.ledger.lockDocuments(tx, scope, [id]);
    return this.loadDocument(tx, scope, id);
  }

  private async party(tx: Tx, scope: FinanceScope, id: string): Promise<FinanceParty> {
    const party = isLedgerUuid(id) ? await this.deps.parties.find(tx, scope, id) : null;
    if (!party) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
    return party;
  }

  private async accounts(tx: Tx, scope: FinanceScope): Promise<Map<string, FinanceBankAccount>> {
    return new Map((await this.deps.setup.listBankAccounts(tx, scope)).map((account) => [account.id, account]));
  }

  /**
   * F3-FIX7b (3): trava compartilhada (FOR SHARE) das contas cujo caixa vai mudar, ANTES de conferir que estão
   * ativas e de lançar. Todo caminho do razão que grava caixa passa aqui (baixa, "já pago", estorno da baixa,
   * transferência e estorno; conciliação, lote, cobrança, PDV e DDA baixam por este serviço). Ordem fixa (id) para
   * duas transferências opostas não se travarem.
   */
  private async lockAccounts(tx: Tx, scope: FinanceScope, ids: ReadonlyArray<string | null>): Promise<void> {
    for (const id of [...new Set(ids.filter(isLedgerUuid).map(lower))].sort()) await this.deps.setup.lockBankAccount(tx, scope, id, 'share');
  }

  private usableAccount(accounts: Map<string, FinanceBankAccount>, id: string): FinanceBankAccount {
    const account = isLedgerUuid(id) ? accounts.get(lower(id)) : undefined;
    if (!account) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
    if (!account.active) throw new FinanceServiceError('FINANCE_BANK_ACCOUNT_INACTIVE');
    return account;
  }

  private async systemCategories(tx: Tx, scope: FinanceScope, direction: FinanceDirection): Promise<SystemCategoryIds> {
    const [interest, discount] = direction === 'receber' ? ['juros_recebidos', 'descontos_concedidos'] : ['juros_pagos', 'descontos_obtidos'];
    return {
      interest: (await this.deps.setup.categoryBySystemKey(tx, scope, interest!)).id,
      discount: (await this.deps.setup.categoryBySystemKey(tx, scope, discount!)).id,
    };
  }

  private async replaySettlement(tx: Tx, scope: FinanceScope, id: string, matches: (row: SettlementRow) => boolean): Promise<SettlementView> {
    const stored = await this.deps.ledger.findSettlement(tx, scope, id);
    if (!stored || !matches(stored)) throw new FinanceServiceError('IDEMPOTENCY_KEY_REUSED');
    return this.settlementView(tx, scope, id, true);
  }

  private async settlementView(tx: Tx, scope: FinanceScope, id: string, replayed: boolean): Promise<SettlementView> {
    const settlement = (await this.deps.ledger.findSettlement(tx, scope, id))!;
    const installment = await this.lockInstallment(tx, scope, settlement.installmentId);
    const entries = await this.deps.ledger.listEntries(tx, scope, { settlementId: id });
    return { settlement, installment, entries, replayed };
  }

  private async replayTransfer(tx: Tx, scope: FinanceScope, id: string, matches: (row: TransferRow) => boolean): Promise<TransferView> {
    const stored = await this.deps.ledger.findTransfer(tx, scope, id);
    if (!stored || !matches(stored)) throw new FinanceServiceError('IDEMPOTENCY_KEY_REUSED');
    return this.transferView(tx, scope, id, true);
  }

  private async transferView(tx: Tx, scope: FinanceScope, id: string, replayed: boolean): Promise<TransferView> {
    const transfer = (await this.deps.ledger.findTransfer(tx, scope, id))!;
    const entries = (await this.deps.ledger.listEntries(tx, scope, { transferId: id })).filter((line) => line.reversalOf === null);
    return { transfer, entries, replayed };
  }

  private async audit(tx: Tx, actor: FinanceActor, scope: FinanceScope, event: Omit<AuditEvent, 'scope'>): Promise<void> {
    await this.deps.audit({ ...event, scope: { tenantId: scope.tenantId, companyId: scope.companyId } }, tx, actor);
  }

  /* ------------------------------------------- F3-AE: eventos contábeis ------------------------ */

  /** F3-FUSO: "hoje" da empresa para quem grava evento pelo razão (conciliação, por exemplo). */
  businessTodayOf(tx: Tx, scope: FinanceScope): Promise<string> {
    return this.today(tx, scope);
  }

  /** F3-FUSO: "hoje" da empresa — o instante do relógio no fuso dela (`public.companies.timezone`). */
  private async today(tx: Tx, scope: FinanceScope): Promise<string> {
    return businessToday(this.deps.now?.() ?? new Date(), await this.timeZone(tx, scope));
  }

  /* ------------------------------------------- R27 DIN-1: mês fechado -------------------------- */

  /** O dia em que o movimento entra. Ler "fechado até" segura o fechamento até o fim desta transação. */
  private async postingDate(tx: Tx, actor: FinanceActor, scope: FinanceScope, wanted: string): Promise<PostingDate> {
    const closed = await this.deps.ledger.closedThrough(tx, scope);
    if (closed === null || wanted > closed) return { date: wanted, factDate: null };
    if (!acceptsLateFacts(actor)) throw periodClosedError(closed);
    return { date: openDay(await this.today(tx, scope), closed), factDate: wanted };
  }

  private async reversedOn(tx: Tx, scope: FinanceScope, originalDate: string): Promise<string> {
    return (await this.reversalPosting(tx, scope, originalDate)).date;
  }

  /** O dia em que um estorno entra (regra única em `period-lock/reversal-date.ts`). */
  async reversalPosting(tx: Tx, scope: FinanceScope, originalDate: string, happenedOn?: string): Promise<ReversalPosting> {
    return reversalPosting({ originalDate, today: await this.today(tx, scope), closedThrough: await this.deps.ledger.closedThrough(tx, scope),
      ...(happenedOn === undefined ? {} : { happenedOn: requireDate(happenedOn, 'Data do fato') }), ...(this.deps.reversalDateRule ? { rule: this.deps.reversalDateRule } : {}) });
  }

  /** O dia em que sai o que nunca foi pago: parcela cancelada e abatimento de nota de venda cancelada (R-DIN-06 e 07, `cancellationDate`). */
  private async cancellationPosting(tx: Tx, scope: FinanceScope, originalDate: string, titleDates: readonly string[] = []): Promise<PostingDate> {
    return { date: cancellationDate({ originalDate, titleDates, today: await this.today(tx, scope), closedThrough: await this.deps.ledger.closedThrough(tx, scope),
      ...(this.deps.cancellationDateRule ? { rule: this.deps.cancellationDateRule } : {}) }), factDate: null };
  }

  /** Roda `work` num ponto de salvamento: a recusa desfaz só o que foi feito nele. */
  attempt<T>(tx: Tx, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.deps.savepoint(tx, work);
  }

  /** O que o sistema não desfaz sozinho: fica para uma pessoa conferir, com o valor e o responsável. Repetir não cria outra. */
  async openPending(tx: Tx, actor: FinanceActor, scope: FinanceScope, fact: Omit<NewLateFact, 'source' | 'postedOn' | 'createdBy'>): Promise<void> {
    if (await this.deps.ledger.findLateFact(tx, scope, fact)) return;
    await this.deps.ledger.insertLateFact(tx, scope, { ...fact, source: actor.via, postedOn: null, createdBy: actor.actorId });
    await this.audit(tx, actor, scope, { action: 'finance.late_fact.open', resource: 'fin_late_facts', recordId: fact.subjectId, summary: 'Pendência de conferência aberta no financeiro',
      after: { kind: fact.kind ?? 'fato_atrasado', documentId: fact.documentId, amountCents: fact.amountCents, factDate: fact.factDate } });
  }

  /** O evento contábil do cancelamento da nota já foi gravado? (A nota cancelada não entra mais no financeiro.) */
  async fiscalDocumentCancelled(tx: Tx, scope: FinanceScope, fiscalDocumentId: string): Promise<boolean> {
    return await this.accountingEvents.findBySource(tx, scope, 'fiscal', fiscalAccountingFactId.cancellation(fiscalDocumentId)) !== null;
  }

  /** Encerra a pendência do fato, se estiver aberta: ele foi desfeito, ou outra pendência já o representa. */
  async resolvePending(tx: Tx, actor: FinanceActor, scope: FinanceScope, ref: LateFactRef, note: string): Promise<void> {
    if (!await this.deps.ledger.resolveLateFact(tx, scope, ref, { resolvedBy: actor.actorId, note })) return;
    await this.audit(tx, actor, scope, { action: 'finance.late_fact.resolve', resource: 'fin_late_facts', recordId: ref.subjectId, summary: 'Pendência do financeiro resolvida pelo sistema',
      before: { status: 'aberta' }, after: { status: 'resolvida', kind: ref.kind ?? 'fato_atrasado', note } });
  }

  /** A linha do extrato que volta a ficar sem tratamento: a pendência dela, se houve, volta para a lista. */
  async reopenStatementLine(tx: Tx, actor: FinanceActor, scope: FinanceScope, lineId: string, note: string): Promise<void> {
    if (!await this.deps.ledger.reopenStatementLine(tx, scope, lineId)) return;
    await this.audit(tx, actor, scope, { action: 'finance.late_fact.reopen', resource: 'fin_late_facts', recordId: lineId, summary: 'Pendência do financeiro voltou para a lista',
      before: { status: 'resolvida' }, after: { status: 'aberta', note } });
  }

  /** A data pedida de um fato que entrou em outro dia (para a repetição reconhecer o mesmo pedido). */
  private async lateFactDate(tx: Tx, scope: FinanceScope, subjectKind: LateFactSubject, subjectId: string): Promise<string | null> {
    return (await this.deps.ledger.findLateFact(tx, scope, { subjectKind, subjectId }))?.factDate ?? null;
  }

  /**
   * Título e baixa do mesmo dinheiro, trazidos juntos por quem gravou os dois (linha do extrato, tarifa): a pendência é uma só, a do título, também com
   * o pagamento em partes (cada parte está dentro do valor do título). Só a baixa cujo total recebido difere do principal (juros, multa ou desconto
   * que não se compensam) fica com pendência própria; quitada toda por desconto, ou com acréscimo igual ao desconto, fica na do título.
   */
  private async keepOneLateFact(tx: Tx, actor: FinanceActor, scope: FinanceScope, posting: PostingDate, document: DocumentAggregate['document'], settlementId: string): Promise<void> {
    if (posting.factDate === null || document.createdBy !== actor.actorId) return;
    const title = await this.deps.ledger.findLateFact(tx, scope, { subjectKind: 'titulo', subjectId: document.id });
    if (title?.status !== 'aberta' || title.factDate !== posting.factDate) return;
    await this.resolvePending(tx, actor, scope, { subjectKind: 'baixa', subjectId: settlementId }, SAME_FACT_NOTE);
  }

  private async recordLateFact(tx: Tx, actor: FinanceActor, scope: FinanceScope, posting: PostingDate,
    fact: { subjectKind: LateFactSubject; subjectId: string; documentId: string | null; direction: FinanceDirection | null; amountCents: number; ownerId: string }): Promise<void> {
    if (posting.factDate === null) return;
    await this.deps.ledger.insertLateFact(tx, scope, { ...fact, source: actor.via, factDate: posting.factDate, postedOn: posting.date, createdBy: actor.actorId });
  }

  /** F3-FUSO/F3-FIX9: fuso de negócio da empresa (o mesmo do "hoje" e do `AccountingEvent.timezone`). */
  private timeZone(tx: Tx, scope: FinanceScope): Promise<string> {
    return businessTimeZoneOf(this.deps.setup, tx, scope);
  }

  /** Grava o evento do fato na transação do fato (falhou → o fato é desfeito por quem chama). */
  private async emit(tx: Tx, actor: FinanceActor, scope: FinanceScope, auditAction: string, draft: Omit<AccountingEventDraft, 'actor' | 'auditAction'>): Promise<void> {
    await this.accountingEvents.record(tx, buildAccountingEvent(scope, { ...draft, auditAction, actor: { actorId: actor.actorId, actorKind: actorKindOf(actor) },
      timeZone: await this.timeZone(tx, scope) }));
  }

  /**
   * F3-AE: o fato original de um estorno precisa ter evento (a FK `reversal_of` exige). Fato gravado fora do
   * serviço depois da 001770 (cópia do legado da C5) ganha aqui o evento que faltou, com autor 'migration'.
   */
  async ensureAccountingEvent(tx: Tx, scope: FinanceScope, draft: Omit<AccountingEventDraft, 'actor' | 'auditAction'>): Promise<void> {
    const found = await this.accountingEvents.findBySource(tx, scope, draft.source.domain, draft.source.eventId);
    if (found) return;
    await this.accountingEvents.record(tx, buildAccountingEvent(scope, { ...draft, auditAction: 'accounting.event.backfill',
      actor: { actorId: 'sistema:eventos-contabeis', actorKind: 'migration' }, timeZone: await this.timeZone(tx, scope) }));
  }

  private async ensureSettlementEvent(tx: Tx, scope: FinanceScope, aggregate: DocumentAggregate, original: SettlementRow, entries: readonly LedgerEntryRow[]): Promise<void> {
    await this.ensureAccountingEvent(tx, scope, {
      type: 'finance.settlement.created', occurredOn: original.paidOn, competence: competenceOf(original.paidOn),
      source: { domain: 'finance', entity: 'fin_settlements', entityId: original.id, eventId: original.id }, direction: aggregate.document.direction,
      lines: linesFromLedgerEntries(entries, aggregate.document.direction),
      refs: { documentId: aggregate.document.id, installmentIds: [original.installmentId], settlementId: original.id, partyId: aggregate.document.partyId,
        origin: original.source, method: original.method },
      correlation: { idempotencyKey: original.idempotencyKey },
    });
  }

  private async guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw translateFinanceServiceError(error);
    }
  }
}

/** F4-F3: id do título que `createDocument` grava para esta chave de idempotência (para conferir o replay sem ler o razão). */
export function financeDocumentIdFor(scope: FinanceScope, idempotencyKey: string): string {
  return deterministicUuid(ID_INFO.document, [scope.tenantId, scope.companyId, idempotencyKey]);
}

/** Chave da baixa de "já pago" (settleNow): uma por parcela do título. */
function settleNowKey(documentId: string, number: number): string {
  return `fin-doc:${documentId}:${number}`;
}

/** `factDate` preenchido = o fato é de um mês fechado e entrou em `date`. */
type PostingDate = { date: string; factDate: string | null };

const lateAudit = (posting: PostingDate) => (posting.factDate === null ? {} : { factDate: posting.factDate });
const brDate = (day: string) => day.split('-').reverse().join('/');

/** O estorno em outro dia leva a data do original à vista. */
const reversalText = (label: string, originalDate: string, reversedOn: string, reason: string) =>
  (originalDate === reversedOn ? `${label}: ${reason}` : `${label} do dia ${brDate(originalDate)}: ${reason}`);

function documentAudit(aggregate: DocumentAggregate): Record<string, unknown> {
  return { description: aggregate.document.description, documentNumber: aggregate.document.documentNumber, notes: aggregate.document.notes,
    competenceDate: aggregate.document.competenceDate,
    allocations: aggregate.allocations.map((row) => ({ categoryId: row.categoryId, costCenterId: row.costCenterId, amountCents: row.amountCents })) };
}

/* ------------------------------------------------------------------------------------------------
 * Pessoas, saldo da conta e montagem (Postgres e memória)
 * ---------------------------------------------------------------------------------------------- */

/**
 * Pessoa da empresa (`parties`, F2), sem as excluídas e (F3-FIX5) sem as anonimizadas pela LGPD: título, regra
 * e recorrência novos não apontam para titular anonimizado. O RLS confere a empresa de novo.
 * F3-FIX7b (13): a leitura TRAVA a pessoa (FOR SHARE) até o fim da transação. A guarda de exclusão do banco (001480)
 * sobe para FOR UPDATE e a anonimização faz UPDATE: quem chegar primeiro espera o outro e a conferência roda com a
 * foto nova — título novo não nasce para pessoa que está sendo excluída/anonimizada, e a guarda vê o título que
 * acabou de nascer.
 */
export class PostgresFinancePartyReader implements FinancePartyReader<DatabaseTransaction> {
  async find(tx: DatabaseTransaction, scope: FinanceScope, partyId: string): Promise<FinanceParty | null> {
    if (!isLedgerUuid(partyId)) return null;
    const result = await tx.execute(sql`
      SELECT party.id::text AS id, party.kind, party.document_kind, party.owner_id, party.roles
        FROM public.parties AS party
       WHERE party.tenant_id = ${scope.tenantId} AND party.company_id = ${scope.companyId} AND party.id = ${partyId}::uuid AND party.deleted_at IS NULL
         AND party.anonymized_at IS NULL
       LIMIT 1
       FOR SHARE
    `);
    const row = result.rows[0] as { id: string; kind: FinanceParty['kind']; document_kind: FinanceParty['documentKind']; owner_id: string; roles: PartyRole[] } | undefined;
    return row ? { id: row.id, kind: row.kind, documentKind: row.document_kind, ownerId: row.owner_id, roles: row.roles } : null;
  }

  async names(tx: DatabaseTransaction, scope: FinanceScope, partyIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const ids = [...new Set(partyIds.filter(isLedgerUuid).map(lower))];
    if (ids.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT party.id::text AS id, party.name
        FROM public.parties AS party
       WHERE party.tenant_id = ${scope.tenantId} AND party.company_id = ${scope.companyId} AND party.deleted_at IS NULL
         AND party.id = ANY (${`{${ids.join(',')}}`}::uuid[])
    `);
    return new Map((result.rows as Array<{ id: string; name: string }>).map((row) => [lower(row.id), row.name]));
  }
}

/** Pessoas em memória (app de teste): o teste registra quem existe em cada empresa. */
export class InMemoryFinancePartyReader implements FinancePartyReader<unknown> {
  private readonly parties = new Map<string, FinanceParty>();
  private readonly partyNames = new Map<string, string>();

  add(scope: FinanceScope, party: FinanceParty, name?: string): void {
    this.parties.set(`${scope.tenantId}\u0000${scope.companyId}\u0000${lower(party.id)}`, { ...party, id: lower(party.id) });
    if (name !== undefined) this.partyNames.set(`${scope.tenantId}\u0000${scope.companyId}\u0000${lower(party.id)}`, name);
  }

  async names(_tx: unknown, scope: FinanceScope, partyIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const names = new Map<string, string>();
    for (const id of partyIds) {
      const name = this.partyNames.get(`${scope.tenantId}\u0000${scope.companyId}\u0000${lower(id)}`);
      if (name !== undefined) names.set(lower(id), name);
    }
    return names;
  }

  async find(_tx: unknown, scope: FinanceScope, partyId: string): Promise<FinanceParty | null> {
    const party = this.parties.get(`${scope.tenantId}\u0000${scope.companyId}\u0000${lower(partyId)}`);
    return party ? { ...party } : null;
  }
}

/**
 * Saldo da conta pelo razão de verdade (para a B4 recusar desativar conta com saldo): Σ das linhas de
 * caixa da conta e a data da primeira. Serve à memória e a qualquer repositório do razão; no Postgres a
 * B4 tem a própria consulta (`PostgresBankAccountLedgerProbe`), que soma as mesmas linhas.
 */
export class LedgerBankAccountProbe<Tx> implements BankAccountLedgerProbe<Tx> {
  constructor(private readonly ledger: FinanceLedgerRepository<Tx>) {}

  async cashSummary(tx: Tx, scope: FinanceScope, accountId: string): Promise<BankAccountCashSummary> {
    const rows = (await this.ledger.listEntries(tx, scope, {})).filter((row) => row.basis === 'caixa' && row.bankAccountId === lower(accountId));
    return {
      movementCents: sumCents(rows.map((row) => row.amountCents)),
      firstEntryDate: rows.map((row) => row.entryDate).sort()[0] ?? null,
    };
  }
}

export function postgresFinanceLedgerDeps(options: { audit: FinanceLedgerAuditWriter<DatabaseTransaction>; now?: () => Date }): FinanceLedgerServiceDeps<DatabaseTransaction> {
  return {
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    parties: new PostgresFinancePartyReader(),
    audit: options.audit,
    savepoint: (tx, work) => tx.transaction(work),
    events: new PostgresAccountingEventRepository(),
    ...(options.now ? { now: options.now } : {}),
  };
}

export function inMemoryFinanceLedgerDeps(options: {
  ledger: FinanceLedgerRepository<unknown>; setup: FinanceSetupRepository<unknown>; parties: FinancePartyReader<unknown>; audit: FinanceLedgerAuditWriter<unknown>;
  now?: () => Date; events?: AccountingEventSink<unknown>;
}): FinanceLedgerServiceDeps<unknown> {
  return { ledger: options.ledger, setup: options.setup, parties: options.parties, audit: options.audit, savepoint: (tx, work) => work(tx),
    ...(options.events ? { events: options.events } : {}), ...(options.now ? { now: options.now } : {}) };
}
