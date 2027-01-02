import { and, asc, eq, sql } from 'drizzle-orm';
import { boolean, bigint, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { chargesCredit } from '../../finance/ledger/settlement-imputation.js';
import { ReconciliationError, RECONCILIATION_ERRORS } from './reconciliation.types.js';

import type { SQL } from 'drizzle-orm';
import type { FinanceDirection } from '../../../../shared/src/finance.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import type { DocumentAggregate } from '../../finance/ledger/ledger.types.js';
import type { ImputationSettlement } from '../../finance/ledger/settlement-imputation.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type {
  BankTransactionStatus,
  BankTransactionView,
  InstallmentCandidate,
  NewReconciliation,
  NewReconciliationRule,
  ReconciliationErrorCode,
  ReconciliationItem,
  ReconciliationRecord,
  ReconciliationRule,
  RuleAction,
  RulePatch,
  SettlementLookupRow,
  TransferCandidate,
} from './reconciliation.types.js';

/**
 * F3-D4: repositório da conciliação (Postgres e memória com o MESMO contrato). Tudo roda na transação
 * de quem chama, já no escopo da empresa (`withTenantScope`: RLS por dz23.tenant_id/dz23.company_id).
 * Conciliações, itens e desfazimentos são SÓ inserção (o banco recusa o resto); a linha do extrato muda
 * só a situação. As recusas do banco (uma conciliação ativa por linha, baixa já ligada, irmã já
 * conciliada) viram `ReconciliationError` com o mesmo código da memória.
 */
export const finReconciliationRules = pgTable('fin_reconciliation_rules', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  bankAccountId: uuid('bank_account_id'),
  matchText: text('match_text').notNull(),
  direction: text('direction').$type<FinanceDirection>().notNull(),
  amountMinCents: bigint('amount_min_cents', { mode: 'number' }),
  amountMaxCents: bigint('amount_max_cents', { mode: 'number' }),
  partyId: uuid('party_id'),
  categoryId: uuid('category_id').notNull(),
  costCenterId: uuid('cost_center_id'),
  action: text('action').$type<RuleAction>().notNull(),
  hits: integer('hits').notNull(),
  active: boolean('active').notNull(),
  createdFromReconciliationId: uuid('created_from_reconciliation_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
});

export const finReconciliations = pgTable('fin_reconciliations', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  bankTransactionId: uuid('bank_transaction_id').notNull(),
  groupId: uuid('group_id').notNull(),
  kind: text('kind').$type<NewReconciliation['kind']>().notNull(),
  auto: boolean('auto').notNull(),
  ruleId: uuid('rule_id'),
  confidence: integer('confidence').notNull(),
  note: text('note'),
  idempotencyKey: text('idempotency_key'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
});

export const finReconciliationItems = pgTable('fin_reconciliation_items', {
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  reconciliationId: uuid('reconciliation_id').notNull(),
  line: integer('line').notNull(),
  settlementId: uuid('settlement_id'),
  transferId: uuid('transfer_id'),
  documentId: uuid('document_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.reconciliationId, table.line] })]);

export const finReconciliationUndos = pgTable('fin_reconciliation_undos', {
  reconciliationId: uuid('reconciliation_id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  reason: text('reason').notNull(),
  undoneAt: timestamp('undone_at', { withTimezone: true }).notNull().defaultNow(),
  undoneBy: text('undone_by').notNull(),
});

export interface SettlementLookup {
  ids?: readonly string[];
  bankAccountId?: string;
  totalCents?: number;
  from?: string;
  to?: string;
}

/** Baixas de uma conta, com o valor exato e a data na janela. */
export type SettlementWindow = { bankAccountId: string; totalCents: number; from: string; to: string };
export type TransferLookup = { excludeBankAccountId: string; postedOn: string; amountCents: number };

export interface InstallmentLookup {
  direction: FinanceDirection;
  maxOpenCents: number;
  dueFrom: string;
  dueTo: string;
  /** Data da linha (ordena pelo vencimento mais perto). */
  around: string;
  /** CPF/CNPJ da contraparte (só dígitos/letras): parcelas dessa pessoa entram mesmo fora da janela. */
  partyDocument: string | null;
}

export interface ReconciliationRepository<Tx = DatabaseTransaction> {
  /**
   * Linhas do extrato da empresa em ordem de id (inexistente some), travadas para mudança (FOR UPDATE);
   * `{ lock: false }` só lê (sugestões).
   */
  lockTransactions(tx: Tx, scope: FinanceScope, ids: readonly string[], options?: { lock?: boolean }): Promise<BankTransactionView[]>;
  setTransactionStatus(tx: Tx, scope: FinanceScope, id: string, status: BankTransactionStatus, actorId: string): Promise<void>;
  settlementLookup(tx: Tx, scope: FinanceScope, query: SettlementLookup): Promise<SettlementLookupRow[]>;
  installmentCandidates(tx: Tx, scope: FinanceScope, query: InstallmentLookup): Promise<InstallmentCandidate[]>;
  /** As três buscas de candidatos de VÁRIAS linhas do extrato, uma ida ao banco cada; a resposta vem na ordem dos pedidos. */
  settlementLookups(tx: Tx, scope: FinanceScope, queries: readonly SettlementWindow[]): Promise<SettlementLookupRow[][]>;
  installmentLookups(tx: Tx, scope: FinanceScope, queries: readonly InstallmentLookup[]): Promise<InstallmentCandidate[][]>;
  transferLookups(tx: Tx, scope: FinanceScope, queries: readonly TransferLookup[]): Promise<TransferCandidate[][]>;
  /** Linhas PENDENTES de outras contas, no dia, com o valor pedido (já com o sinal oposto). */
  transferCandidates(tx: Tx, scope: FinanceScope, query: TransferLookup): Promise<TransferCandidate[]>;
  /** A linha tem conciliação ativa que mexeu com dinheiro (fora "ignorada")? */
  hasActiveMoneyReconciliation(tx: Tx, scope: FinanceScope, transactionId: string): Promise<boolean>;
  /** Das linhas pedidas, as que têm conciliação ativa com dinheiro. */
  withActiveMoneyReconciliation(tx: Tx, scope: FinanceScope, transactionIds: readonly string[]): Promise<Set<string>>;

  listRules(tx: Tx, scope: FinanceScope, filter?: { active?: boolean }): Promise<ReconciliationRule[]>;
  findRule(tx: Tx, scope: FinanceScope, id: string): Promise<ReconciliationRule | null>;
  findActiveRule(tx: Tx, scope: FinanceScope, query: { bankAccountId: string | null; direction: FinanceDirection; matchText: string }): Promise<ReconciliationRule | null>;
  insertRule(tx: Tx, scope: FinanceScope, row: NewReconciliationRule): Promise<void>;
  updateRule(tx: Tx, scope: FinanceScope, id: string, patch: RulePatch): Promise<ReconciliationRule | null>;
  incrementRuleHits(tx: Tx, scope: FinanceScope, id: string, actorId: string): Promise<void>;

  insertReconciliation(tx: Tx, scope: FinanceScope, row: NewReconciliation, items: readonly ReconciliationItem[]): Promise<void>;
  insertUndo(tx: Tx, scope: FinanceScope, reconciliationId: string, reason: string, undoneBy: string): Promise<void>;
  findReconciliation(tx: Tx, scope: FinanceScope, id: string): Promise<ReconciliationRecord | null>;
  findByIdempotencyKey(tx: Tx, scope: FinanceScope, key: string): Promise<string | null>;
  activeReconciliationFor(tx: Tx, scope: FinanceScope, transactionId: string): Promise<ReconciliationRecord | null>;
  listGroup(tx: Tx, scope: FinanceScope, groupId: string): Promise<ReconciliationRecord[]>;
  /** Quantas conciliações (ativas ou desfeitas) a linha já teve (para ids determinísticos). */
  countReconciliations(tx: Tx, scope: FinanceScope, transactionId: string): Promise<number>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isReconciliationUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const lower = (value: string) => value.toLowerCase();
const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
const uuidArray = (ids: readonly string[]) => `{${ids.map(lower).join(',')}}`;
const documentKey = (value: string | null | undefined) => {
  const cleaned = (value ?? '').toUpperCase().replace(/[^0-9A-Z]/gu, '');
  return cleaned === '' ? null : cleaned;
};

// ---- Recusa do banco → erro do domínio ------------------------------------------------------------

type PgErrorLike = { code?: string; constraint?: string; hint?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

/** Marca do conflito de chave de idempotência (o serviço devolve o que a outra conexão gravou). */
export class ReconciliationIdempotencyConflict extends Error {
  constructor() {
    super('RECONCILIATION_IDEMPOTENCY_CONFLICT');
    this.name = 'ReconciliationIdempotencyConflict';
  }
}

export function translateReconciliationError(error: unknown): unknown {
  if (error instanceof ReconciliationError) return error;
  const failure = pgError(error);
  if (!failure) return error;
  const hinted = failure.hint?.startsWith('DZ23_') ? failure.hint.slice('DZ23_'.length) : undefined;
  if (hinted && hinted in RECONCILIATION_ERRORS) return new ReconciliationError(hinted as ReconciliationErrorCode);
  if (failure.code === '23505' && failure.constraint === 'fin_reconciliations_idempotency_key') return new ReconciliationIdempotencyConflict();
  if (failure.code === '23505' && failure.constraint === 'fin_reconciliation_undos_pkey') return new ReconciliationError('RECONCILIATION_ALREADY_UNDONE');
  if (failure.code === '23505' && failure.constraint === 'fin_reconciliation_rules_active_text_key') return new ReconciliationError('RECONCILIATION_RULE_DUPLICATE');
  if (failure.code === '23503') return new ReconciliationError('RECONCILIATION_INPUT_INVALID', 'Conta, pessoa, categoria, centro, baixa ou título não existe nesta empresa.');
  if (failure.code === '23514' || failure.code === '22P02') return new ReconciliationError('RECONCILIATION_INPUT_INVALID');
  return error;
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw translateReconciliationError(error);
  }
}

// ---- Postgres -----------------------------------------------------------------------------------

type RuleDbRow = typeof finReconciliationRules.$inferSelect;
type ReconciliationDbRow = typeof finReconciliations.$inferSelect;

function toRule(row: RuleDbRow): ReconciliationRule {
  return {
    id: row.id, bankAccountId: row.bankAccountId, matchText: row.matchText, direction: row.direction, amountMinCents: row.amountMinCents,
    amountMaxCents: row.amountMaxCents, partyId: row.partyId, categoryId: row.categoryId, costCenterId: row.costCenterId, action: row.action, hits: row.hits,
    active: row.active, createdFromReconciliationId: row.createdFromReconciliationId, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
    createdBy: row.createdBy, updatedBy: row.updatedBy,
  };
}

type TransactionDbRow = {
  id: string; bank_account_id: string; posted_on: string; amount_cents: string; description: string; counterparty_name: string | null;
  counterparty_document: string | null; status: BankTransactionStatus; duplicate_of: string | null; referenced_by: string | null;
};

type SettlementDbRow = {
  settlement_id: string; installment_id: string; document_id: string; direction: FinanceDirection; bank_account_id: string; paid_on: string; total_cents: string;
  source: SettlementLookupRow['source']; kind: SettlementLookupRow['kind']; party_id: string | null; description: string; document_origin: SettlementLookupRow['documentOrigin']; owner_id: string;
  expected_bank_account_id: string | null; cost_center_ids: Array<string | null>; reversed: boolean; linked: boolean;
};

/** Baixa lida do `jsonb` (bigint chega como número ou texto). */
function numericSettlement(item: ImputationSettlement): ImputationSettlement {
  const optional = (value: unknown) => (value === null || value === undefined ? null : Number(value));
  return { ...item, principalCents: Number(item.principalCents), fineCents: Number(item.fineCents), interestCents: Number(item.interestCents),
    ownFineCents: optional(item.ownFineCents), ownInterestCents: optional(item.ownInterestCents), chargesRoundingRule: item.chargesRoundingRule ?? null };
}

type InstallmentDbRow = {
  installment_id: string; document_id: string; direction: FinanceDirection; party_id: string | null; party_document: string | null; party_name: string | null;
  description: string; document_number: string | null; due_date: string; amount_cents: string; paid_cents: string; discount_cents: string;
  discount_until: string | null; fine_bp: number; interest_monthly_bp: number; owner_id: string; expected_bank_account_id: string | null;
  cost_center_ids: Array<string | null>;
  settlements: ImputationSettlement[] | null;
};

const ACTIVE = (alias: string) => sql.raw(`NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos AS u
  WHERE u.tenant_id = ${alias}.tenant_id AND u.company_id = ${alias}.company_id AND u.reconciliation_id = ${alias}.id)`);

type TransferDbRow = { id: string; bank_account_id: string; posted_on: string; amount_cents: string; description: string };

const SETTLEMENTS = sql`
      SELECT s.id::text AS settlement_id, s.installment_id::text AS installment_id, i.document_id::text AS document_id, d.direction,
             s.bank_account_id::text AS bank_account_id, s.paid_on::text AS paid_on, s.total_cents::text AS total_cents, s.source, s.kind,
             d.party_id::text AS party_id, d.description, d.origin AS document_origin, i.owner_id, i.expected_bank_account_id::text AS expected_bank_account_id,
             ARRAY(SELECT a.cost_center_id::text FROM public.fin_allocations AS a
                    WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id ORDER BY a.line) AS cost_center_ids,
             EXISTS (SELECT 1 FROM public.fin_settlements AS rev
                      WHERE rev.tenant_id = s.tenant_id AND rev.company_id = s.company_id AND rev.reversal_of = s.id) AS reversed,
             EXISTS (SELECT 1 FROM public.fin_reconciliation_items AS ri
                       JOIN public.fin_reconciliations AS r ON r.tenant_id = ri.tenant_id AND r.company_id = ri.company_id AND r.id = ri.reconciliation_id
                      WHERE ri.tenant_id = s.tenant_id AND ri.company_id = s.company_id AND ri.settlement_id = s.id AND ${ACTIVE('r')}) AS linked
        FROM public.fin_settlements AS s
        JOIN public.fin_installments AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id`;

const settlementRow = (row: SettlementDbRow): SettlementLookupRow => ({
      settlementId: row.settlement_id, installmentId: row.installment_id, documentId: row.document_id, direction: row.direction, bankAccountId: row.bank_account_id,
      paidOn: row.paid_on, totalCents: Number(row.total_cents), source: row.source, kind: row.kind, partyId: row.party_id, description: row.description, documentOrigin: row.document_origin,
      ownerId: row.owner_id, expectedBankAccountId: row.expected_bank_account_id, costCenterIds: row.cost_center_ids ?? [], reversed: row.reversed, linked: row.linked,
});

function installmentRow(row: InstallmentDbRow): InstallmentCandidate {
  const amountCents = Number(row.amount_cents);
  const paidCents = Number(row.paid_cents);
  return {
    installmentId: row.installment_id, documentId: row.document_id, direction: row.direction, partyId: row.party_id, partyDocument: row.party_document,
    partyName: row.party_name, description: row.description, documentNumber: row.document_number, dueDate: row.due_date, amountCents, paidCents,
    openCents: amountCents - paidCents, discountCents: Number(row.discount_cents), discountUntil: row.discount_until, fineBp: Number(row.fine_bp),
    interestMonthlyBp: Number(row.interest_monthly_bp), ownerId: row.owner_id, expectedBankAccountId: row.expected_bank_account_id,
    costCenterIds: row.cost_center_ids ?? [],
    // F3-FIX9 (4b): o devido da sugestão desconta o que baixas anteriores já pagaram de multa e juros.
    chargesCredit: chargesCredit((row.settlements ?? []).map(numericSettlement), { dueDate: row.due_date, amountCents },
      { fineBp: Number(row.fine_bp), interestMonthlyBp: Number(row.interest_monthly_bp) }),
  };
}

/** A mesma busca para vários pedidos numa consulta só: `body` lê os campos do pedido em `q`; cada pedido guarda a ordem e o LIMIT dele. */
async function perQuery<Row, Out>(tx: DatabaseTransaction, queries: readonly object[], fields: SQL, body: SQL, map: (row: Row) => Out): Promise<Out[][]> {
  const found: Out[][] = queries.map(() => []);
  if (queries.length === 0) return found;
  const asked = JSON.stringify(queries.map((query, position) => ({ ...query, position })));
  const result = await tx.execute(sql`
    SELECT q.position, pg_catalog.to_jsonb(x) AS item
      FROM pg_catalog.jsonb_to_recordset(${asked}::jsonb) AS q(position integer, ${fields})
     CROSS JOIN LATERAL (SELECT body.*, pg_catalog.row_number() OVER () AS place FROM (${body}) AS body) AS x
     ORDER BY q.position, x.place`);
  for (const row of result.rows as Array<{ position: number; item: Row }>) found[row.position]!.push(map(row.item));
  return found;
}

export class DrizzleReconciliationRepository implements ReconciliationRepository<DatabaseTransaction> {
  async lockTransactions(tx: DatabaseTransaction, scope: FinanceScope, ids: readonly string[], options: { lock?: boolean } = {}): Promise<BankTransactionView[]> {
    const wanted = [...new Set(ids.filter(isReconciliationUuid).map(lower))];
    if (wanted.length === 0) return [];
    const result = await tx.execute(sql`
      SELECT t.id::text AS id, t.bank_account_id::text AS bank_account_id, t.posted_on::text AS posted_on, t.amount_cents::text AS amount_cents, t.description,
             t.counterparty_name, t.counterparty_document, t.status, t.duplicate_of::text AS duplicate_of,
             (SELECT s.id::text FROM public.fin_bank_transactions AS s
               WHERE s.tenant_id = t.tenant_id AND s.company_id = t.company_id AND s.duplicate_of = t.id LIMIT 1) AS referenced_by
        FROM public.fin_bank_transactions AS t
       WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.id = ANY(${uuidArray(wanted)}::uuid[])
       ORDER BY t.id
       ${options.lock === false ? sql`` : sql`FOR UPDATE OF t`}
    `);
    return (result.rows as TransactionDbRow[]).map((row) => ({
      id: row.id, bankAccountId: row.bank_account_id, postedOn: row.posted_on, amountCents: Number(row.amount_cents), description: row.description,
      counterpartyName: row.counterparty_name, counterpartyDocument: row.counterparty_document, status: row.status, duplicateOf: row.duplicate_of,
      twinId: row.duplicate_of ?? row.referenced_by,
    }));
  }

  async setTransactionStatus(tx: DatabaseTransaction, scope: FinanceScope, id: string, status: BankTransactionStatus, actorId: string): Promise<void> {
    await guarded(() => tx.execute(sql`
      UPDATE public.fin_bank_transactions SET status = ${status}, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
    `));
  }

  async settlementLookup(tx: DatabaseTransaction, scope: FinanceScope, query: SettlementLookup): Promise<SettlementLookupRow[]> {
    const filters = [sql`s.tenant_id = ${scope.tenantId}`, sql`s.company_id = ${scope.companyId}`];
    if (query.ids) {
      const ids = query.ids.filter(isReconciliationUuid);
      if (ids.length === 0) return [];
      filters.push(sql`s.id = ANY(${uuidArray(ids)}::uuid[])`);
    } else {
      filters.push(sql`s.kind = 'baixa'`);
      if (query.bankAccountId) filters.push(sql`s.bank_account_id = ${query.bankAccountId}::uuid`);
      if (query.totalCents !== undefined) filters.push(sql`s.total_cents = ${query.totalCents}`);
      if (query.from) filters.push(sql`s.paid_on >= ${query.from}::date`);
      if (query.to) filters.push(sql`s.paid_on <= ${query.to}::date`);
    }
    const result = await tx.execute(sql`${SETTLEMENTS} WHERE ${sql.join(filters, sql` AND `)} ORDER BY s.paid_on, s.id LIMIT 200`);
    return (result.rows as SettlementDbRow[]).map(settlementRow);
  }

  async settlementLookups(tx: DatabaseTransaction, scope: FinanceScope, queries: readonly SettlementWindow[]): Promise<SettlementLookupRow[][]> {
    return perQuery<SettlementDbRow, SettlementLookupRow>(tx, queries, sql`"bankAccountId" uuid, "totalCents" bigint, "from" date, "to" date`, sql`${SETTLEMENTS}
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.kind = 'baixa' AND s.bank_account_id = q."bankAccountId"
         AND s.total_cents = q."totalCents" AND s.paid_on BETWEEN q."from" AND q."to"
       ORDER BY s.paid_on, s.id
       LIMIT 200`, settlementRow);
  }

  async installmentCandidates(tx: DatabaseTransaction, scope: FinanceScope, query: InstallmentLookup): Promise<InstallmentCandidate[]> {
    return (await this.installmentLookups(tx, scope, [query]))[0]!;
  }

  async installmentLookups(tx: DatabaseTransaction, scope: FinanceScope, queries: readonly InstallmentLookup[]): Promise<InstallmentCandidate[][]> {
    const asked = queries.map((query) => ({ ...query, partyDocument: documentKey(query.partyDocument) }));
    return perQuery<InstallmentDbRow, InstallmentCandidate>(tx, asked, sql`direction text, "maxOpenCents" bigint, "dueFrom" date, "dueTo" date, around date, "partyDocument" text`, sql`
      SELECT i.id::text AS installment_id, i.document_id::text AS document_id, d.direction, d.party_id::text AS party_id, p.document_value AS party_document,
             p.name AS party_name, d.description, d.document_number, i.due_date::text AS due_date, i.amount_cents::text AS amount_cents,
             i.paid_cents::text AS paid_cents, i.discount_cents::text AS discount_cents, i.discount_until::text AS discount_until, d.fine_bp,
             d.interest_monthly_bp, i.owner_id, i.expected_bank_account_id::text AS expected_bank_account_id,
             ARRAY(SELECT a.cost_center_id::text FROM public.fin_allocations AS a
                    WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id ORDER BY a.line) AS cost_center_ids,
             (SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', s.id::text, 'kind', s.kind, 'reversalOf', s.reversal_of::text,
                       'paidOn', s.paid_on::text, 'createdAt', pg_catalog.to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                       'principalCents', s.principal_cents, 'fineCents', s.fine_cents, 'interestCents', s.interest_cents,
                       'ownFineCents', s.own_fine_cents, 'ownInterestCents', s.own_interest_cents, 'chargesRoundingRule', s.charges_rounding_rule)
                       ORDER BY s.paid_on, s.created_at, s.id), '[]'::jsonb)
                FROM public.fin_settlements AS s
               WHERE s.tenant_id = i.tenant_id AND s.company_id = i.company_id AND s.installment_id = i.id) AS settlements
        FROM public.fin_installments AS i
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
        LEFT JOIN public.parties AS p ON p.tenant_id = d.tenant_id AND p.company_id = d.company_id AND p.id = d.party_id
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
         AND i.status IN ('aberta', 'parcial') AND d.status = 'ativo' AND d.direction = q.direction
         AND (i.amount_cents - i.paid_cents) BETWEEN 1 AND q."maxOpenCents"
         AND (i.due_date BETWEEN q."dueFrom" AND q."dueTo" OR p.document_value = q."partyDocument")
       ORDER BY pg_catalog.abs(i.due_date - q.around), i.id
       LIMIT 300`, installmentRow);
  }

  async transferCandidates(tx: DatabaseTransaction, scope: FinanceScope, query: TransferLookup): Promise<TransferCandidate[]> {
    return (await this.transferLookups(tx, scope, [query]))[0]!;
  }

  async transferLookups(tx: DatabaseTransaction, scope: FinanceScope, queries: readonly TransferLookup[]): Promise<TransferCandidate[][]> {
    return perQuery<TransferDbRow, TransferCandidate>(tx, queries, sql`"excludeBankAccountId" uuid, "postedOn" date, "amountCents" bigint`, sql`
      SELECT t.id::text AS id, t.bank_account_id::text AS bank_account_id, t.posted_on::text AS posted_on, t.amount_cents::text AS amount_cents, t.description
        FROM public.fin_bank_transactions AS t
       WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.status = 'pendente'
         AND t.bank_account_id <> q."excludeBankAccountId" AND t.posted_on = q."postedOn" AND t.amount_cents = q."amountCents"
       ORDER BY t.created_at, t.id
       LIMIT 20`, (row) => ({
      transactionId: row.id, bankAccountId: row.bank_account_id, postedOn: row.posted_on, amountCents: Number(row.amount_cents), description: row.description,
    }));
  }

  async hasActiveMoneyReconciliation(tx: DatabaseTransaction, scope: FinanceScope, transactionId: string): Promise<boolean> {
    return (await this.withActiveMoneyReconciliation(tx, scope, [transactionId])).size > 0;
  }

  async withActiveMoneyReconciliation(tx: DatabaseTransaction, scope: FinanceScope, transactionIds: readonly string[]): Promise<Set<string>> {
    if (transactionIds.length === 0) return new Set();
    const result = await tx.execute(sql`
      SELECT DISTINCT r.bank_transaction_id::text AS id FROM public.fin_reconciliations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.bank_transaction_id = ANY(${uuidArray(transactionIds)}::uuid[])
         AND r.kind <> 'ignorada' AND ${ACTIVE('r')}
    `);
    return new Set((result.rows as Array<{ id: string }>).map((row) => row.id));
  }

  async listRules(tx: DatabaseTransaction, scope: FinanceScope, filter: { active?: boolean } = {}): Promise<ReconciliationRule[]> {
    const conditions = [eq(finReconciliationRules.tenantId, scope.tenantId), eq(finReconciliationRules.companyId, scope.companyId)];
    if (filter.active !== undefined) conditions.push(eq(finReconciliationRules.active, filter.active));
    const rows = await tx.select().from(finReconciliationRules).where(and(...conditions)).orderBy(asc(finReconciliationRules.createdAt), asc(finReconciliationRules.id));
    return rows.map(toRule);
  }

  async findRule(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<ReconciliationRule | null> {
    if (!isReconciliationUuid(id)) return null;
    const rows = await tx.select().from(finReconciliationRules).where(and(eq(finReconciliationRules.tenantId, scope.tenantId),
      eq(finReconciliationRules.companyId, scope.companyId), eq(finReconciliationRules.id, lower(id)))).limit(1);
    return rows[0] ? toRule(rows[0]) : null;
  }

  async findActiveRule(tx: DatabaseTransaction, scope: FinanceScope, query: { bankAccountId: string | null; direction: FinanceDirection; matchText: string }): Promise<ReconciliationRule | null> {
    const result = await tx.execute(sql`
      SELECT r.id::text AS id FROM public.fin_reconciliation_rules AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.active AND r.direction = ${query.direction}
         AND r.match_text = ${query.matchText} AND r.bank_account_id IS NOT DISTINCT FROM ${query.bankAccountId}::uuid
       LIMIT 1
    `);
    const id = (result.rows[0] as { id: string } | undefined)?.id;
    return id ? this.findRule(tx, scope, id) : null;
  }

  async insertRule(tx: DatabaseTransaction, scope: FinanceScope, row: NewReconciliationRule): Promise<void> {
    await guarded(() => tx.insert(finReconciliationRules).values({ ...row, tenantId: scope.tenantId, companyId: scope.companyId, hits: 0 }));
  }

  async updateRule(tx: DatabaseTransaction, scope: FinanceScope, id: string, patch: RulePatch): Promise<ReconciliationRule | null> {
    if (!isReconciliationUuid(id)) return null;
    const { updatedBy, ...changes } = patch;
    const rows = await guarded(() => tx.update(finReconciliationRules).set({ ...changes, updatedBy })
      .where(and(eq(finReconciliationRules.tenantId, scope.tenantId), eq(finReconciliationRules.companyId, scope.companyId), eq(finReconciliationRules.id, lower(id))))
      .returning());
    return rows[0] ? toRule(rows[0]) : null;
  }

  async incrementRuleHits(tx: DatabaseTransaction, scope: FinanceScope, id: string, actorId: string): Promise<void> {
    await guarded(() => tx.execute(sql`
      UPDATE public.fin_reconciliation_rules SET hits = hits + 1, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
    `));
  }

  async insertReconciliation(tx: DatabaseTransaction, scope: FinanceScope, row: NewReconciliation, items: readonly ReconciliationItem[]): Promise<void> {
    await guarded(async () => {
      await tx.insert(finReconciliations).values({ ...row, tenantId: scope.tenantId, companyId: scope.companyId });
      if (items.length > 0) {
        await tx.insert(finReconciliationItems).values(items.map((item) => ({ ...item, reconciliationId: row.id, tenantId: scope.tenantId, companyId: scope.companyId })));
      }
    });
  }

  async insertUndo(tx: DatabaseTransaction, scope: FinanceScope, reconciliationId: string, reason: string, undoneBy: string): Promise<void> {
    await guarded(() => tx.insert(finReconciliationUndos).values({ reconciliationId, tenantId: scope.tenantId, companyId: scope.companyId, reason, undoneBy }));
  }

  async findReconciliation(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<ReconciliationRecord | null> {
    if (!isReconciliationUuid(id)) return null;
    const rows = await tx.select().from(finReconciliations).where(and(eq(finReconciliations.tenantId, scope.tenantId), eq(finReconciliations.companyId, scope.companyId),
      eq(finReconciliations.id, lower(id)))).limit(1);
    return rows[0] ? this.record(tx, scope, rows[0]) : null;
  }

  async findByIdempotencyKey(tx: DatabaseTransaction, scope: FinanceScope, key: string): Promise<string | null> {
    const rows = await tx.select({ id: finReconciliations.id }).from(finReconciliations).where(and(eq(finReconciliations.tenantId, scope.tenantId),
      eq(finReconciliations.companyId, scope.companyId), eq(finReconciliations.idempotencyKey, key))).limit(1);
    return rows[0]?.id ?? null;
  }

  async activeReconciliationFor(tx: DatabaseTransaction, scope: FinanceScope, transactionId: string): Promise<ReconciliationRecord | null> {
    const result = await tx.execute(sql`
      SELECT r.id::text AS id FROM public.fin_reconciliations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.bank_transaction_id = ${transactionId}::uuid AND ${ACTIVE('r')}
       ORDER BY r.created_at DESC LIMIT 1
    `);
    const id = (result.rows[0] as { id: string } | undefined)?.id;
    return id ? this.findReconciliation(tx, scope, id) : null;
  }

  async listGroup(tx: DatabaseTransaction, scope: FinanceScope, groupId: string): Promise<ReconciliationRecord[]> {
    const rows = await tx.select().from(finReconciliations).where(and(eq(finReconciliations.tenantId, scope.tenantId), eq(finReconciliations.companyId, scope.companyId),
      eq(finReconciliations.groupId, lower(groupId)))).orderBy(asc(finReconciliations.createdAt), asc(finReconciliations.id));
    const records: ReconciliationRecord[] = [];
    for (const row of rows) records.push(await this.record(tx, scope, row));
    return records;
  }

  async countReconciliations(tx: DatabaseTransaction, scope: FinanceScope, transactionId: string): Promise<number> {
    const result = await tx.execute(sql`
      SELECT pg_catalog.count(*)::int AS total FROM public.fin_reconciliations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND bank_transaction_id = ${transactionId}::uuid
    `);
    return Number((result.rows[0] as { total: number } | undefined)?.total ?? 0);
  }

  private async record(tx: DatabaseTransaction, scope: FinanceScope, row: ReconciliationDbRow): Promise<ReconciliationRecord> {
    const items = await tx.select().from(finReconciliationItems).where(and(eq(finReconciliationItems.tenantId, scope.tenantId),
      eq(finReconciliationItems.companyId, scope.companyId), eq(finReconciliationItems.reconciliationId, row.id))).orderBy(asc(finReconciliationItems.line));
    const undos = await tx.select().from(finReconciliationUndos).where(and(eq(finReconciliationUndos.tenantId, scope.tenantId),
      eq(finReconciliationUndos.companyId, scope.companyId), eq(finReconciliationUndos.reconciliationId, row.id))).limit(1);
    const undo = undos[0];
    return {
      id: row.id, bankTransactionId: row.bankTransactionId, groupId: row.groupId, kind: row.kind, auto: row.auto, ruleId: row.ruleId, confidence: row.confidence,
      note: row.note, idempotencyKey: row.idempotencyKey, createdBy: row.createdBy, createdAt: iso(row.createdAt),
      items: items.map((item) => ({ line: item.line, settlementId: item.settlementId, transferId: item.transferId, documentId: item.documentId })),
      undone: undo ? { reason: undo.reason, undoneAt: iso(undo.undoneAt), undoneBy: undo.undoneBy } : null,
    };
  }
}

// ---- Memória ------------------------------------------------------------------------------------

type Scoped<T> = T & { tenantId: string; companyId: string };
const sameScope = (row: { tenantId: string; companyId: string }, scope: FinanceScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;

export type InMemoryBankTransaction = Omit<BankTransactionView, 'status' | 'twinId'> & { status?: BankTransactionStatus };

/**
 * Memória (app de teste e testes de serviço). As linhas do extrato vivem aqui (o teste ou o app de teste
 * as põe com `putTransaction`); títulos e baixas são lidos do repositório do razão em memória; as pessoas
 * (nome e CPF/CNPJ) com `putParty`. Mesmas recusas do banco (guardas da migração 001100).
 */
export class InMemoryReconciliationRepository implements ReconciliationRepository<unknown> {
  private transactions: Array<Scoped<Omit<BankTransactionView, 'twinId'>> & { order: number }> = [];
  private readonly parties = new Map<string, { name: string; document: string | null }>();
  private rules: Array<Scoped<ReconciliationRule>> = [];
  private reconciliations: Array<Scoped<NewReconciliation> & { createdAt: string; items: ReconciliationItem[] }> = [];
  private undos: Array<Scoped<ReconciliationUndo & { reconciliationId: string }>> = [];
  private sequence = 0;
  private readonly now: () => Date;

  constructor(private readonly options: { ledger: FinanceLedgerRepository<unknown>; now?: () => Date }) {
    this.now = options.now ?? (() => new Date());
    // F3-FIX16 (M2): o razão em memória pergunta aqui se a baixa está conciliada (o Postgres lê as tabelas).
    const ledger = options.ledger as FinanceLedgerRepository<unknown> & { attachReconciliationProbe?: (probe: (scope: FinanceScope, settlementId: string) => boolean) => void };
    ledger.attachReconciliationProbe?.((scope, settlementId) => {
      const active = this.activeIds(scope);
      return this.reconciliations.some((row) => sameScope(row, scope) && active.has(row.id) && row.items.some((item) => item.settlementId?.toLowerCase() === settlementId));
    });
  }

  /** Para o teste: põe uma linha pendente do extrato; devolve o id. */
  putTransaction(scope: FinanceScope, row: InMemoryBankTransaction): string {
    if (row.duplicateOf) {
      const sister = this.transactions.find((item) => sameScope(item, scope) && item.id === lower(row.duplicateOf!) && item.bankAccountId === lower(row.bankAccountId));
      if (!sister || this.transactions.some((item) => sameScope(item, scope) && item.duplicateOf === lower(row.duplicateOf!))) throw new Error('irmã inexistente ou já usada');
    }
    this.sequence += 1;
    this.transactions.push({ ...row, id: lower(row.id), bankAccountId: lower(row.bankAccountId), duplicateOf: row.duplicateOf ? lower(row.duplicateOf) : null,
      status: row.status ?? 'pendente', tenantId: scope.tenantId, companyId: scope.companyId, order: this.sequence });
    return lower(row.id);
  }

  putParty(scope: FinanceScope, party: { id: string; name: string; document: string | null }): void {
    this.parties.set(`${scope.tenantId}\u0000${scope.companyId}\u0000${lower(party.id)}`, { name: party.name, document: documentKey(party.document) });
  }

  async lockTransactions(_tx: unknown, scope: FinanceScope, ids: readonly string[]): Promise<BankTransactionView[]> {
    const wanted = new Set(ids.filter(isReconciliationUuid).map(lower));
    return this.transactions.filter((row) => sameScope(row, scope) && wanted.has(row.id)).sort((left, right) => (left.id < right.id ? -1 : 1)).map((row) => {
      const { tenantId: _t, companyId: _c, order: _o, ...view } = row;
      const referencedBy = this.transactions.find((other) => sameScope(other, scope) && other.duplicateOf === row.id)?.id ?? null;
      return { ...view, twinId: row.duplicateOf ?? referencedBy };
    });
  }

  async setTransactionStatus(_tx: unknown, scope: FinanceScope, id: string, status: BankTransactionStatus): Promise<void> {
    const row = this.transactions.find((item) => sameScope(item, scope) && item.id === lower(id));
    if (row) row.status = status;
  }

  private async aggregates(tx: unknown, scope: FinanceScope): Promise<DocumentAggregate[]> {
    const ids = new Set<string>();
    for (let page = 1; page <= 100; page += 1) {
      const list = await this.options.ledger.listTitles(tx, scope, { page, pageSize: 200 }, { costCenterIds: 'all', bankAccountIds: 'all' });
      for (const row of list.items) ids.add(row.documentId);
      if (page * 200 >= list.total) break;
    }
    const result: DocumentAggregate[] = [];
    for (const id of ids) {
      const aggregate = await this.options.ledger.findDocument(tx, scope, id);
      if (aggregate) result.push(aggregate);
    }
    return result;
  }

  private activeIds(scope: FinanceScope): Set<string> {
    const undone = new Set(this.undos.filter((row) => sameScope(row, scope)).map((row) => row.reconciliationId));
    return new Set(this.reconciliations.filter((row) => sameScope(row, scope) && !undone.has(row.id)).map((row) => row.id));
  }

  async settlementLookup(tx: unknown, scope: FinanceScope, query: SettlementLookup): Promise<SettlementLookupRow[]> {
    const active = this.activeIds(scope);
    const linked = new Set(this.reconciliations.filter((row) => sameScope(row, scope) && active.has(row.id))
      .flatMap((row) => row.items.map((item) => item.settlementId)).filter((id): id is string => id !== null));
    const wanted = query.ids ? new Set(query.ids.filter(isReconciliationUuid).map(lower)) : null;
    const rows: SettlementLookupRow[] = [];
    for (const aggregate of await this.aggregates(tx, scope)) {
      const reversed = new Set(aggregate.settlements.map((row) => row.reversalOf).filter((id): id is string => id !== null));
      for (const settlement of aggregate.settlements) {
        if (wanted ? !wanted.has(settlement.id) : (settlement.kind !== 'baixa'
          || (query.bankAccountId !== undefined && settlement.bankAccountId !== lower(query.bankAccountId))
          || (query.totalCents !== undefined && settlement.totalCents !== query.totalCents)
          || (query.from !== undefined && settlement.paidOn < query.from) || (query.to !== undefined && settlement.paidOn > query.to))) continue;
        // F4-H4: baixa sem caixa (retenção, devolução) não tem conta e não casa com linha do extrato.
        if (settlement.bankAccountId === null) continue;
        const installment = aggregate.installments.find((row) => row.id === settlement.installmentId)!;
        rows.push({ settlementId: settlement.id, installmentId: settlement.installmentId, documentId: aggregate.document.id, direction: aggregate.document.direction,
          bankAccountId: settlement.bankAccountId, paidOn: settlement.paidOn, totalCents: settlement.totalCents, source: settlement.source, kind: settlement.kind,
          partyId: aggregate.document.partyId, description: aggregate.document.description, documentOrigin: aggregate.document.origin, ownerId: installment.ownerId,
          expectedBankAccountId: installment.expectedBankAccountId, costCenterIds: aggregate.allocations.map((row) => row.costCenterId),
          reversed: reversed.has(settlement.id), linked: linked.has(settlement.id) });
      }
    }
    return rows.sort((left, right) => (left.paidOn === right.paidOn ? (left.settlementId < right.settlementId ? -1 : 1) : left.paidOn < right.paidOn ? -1 : 1));
  }

  settlementLookups(tx: unknown, scope: FinanceScope, queries: readonly SettlementWindow[]): Promise<SettlementLookupRow[][]> {
    return Promise.all(queries.map((query) => this.settlementLookup(tx, scope, query)));
  }

  installmentLookups(tx: unknown, scope: FinanceScope, queries: readonly InstallmentLookup[]): Promise<InstallmentCandidate[][]> {
    return Promise.all(queries.map((query) => this.installmentCandidates(tx, scope, query)));
  }

  transferLookups(tx: unknown, scope: FinanceScope, queries: readonly TransferLookup[]): Promise<TransferCandidate[][]> {
    return Promise.all(queries.map((query) => this.transferCandidates(tx, scope, query)));
  }

  async installmentCandidates(tx: unknown, scope: FinanceScope, query: InstallmentLookup): Promise<InstallmentCandidate[]> {
    const document = documentKey(query.partyDocument);
    const rows: InstallmentCandidate[] = [];
    for (const aggregate of await this.aggregates(tx, scope)) {
      const doc = aggregate.document;
      if (doc.status !== 'ativo' || doc.direction !== query.direction) continue;
      const party = doc.partyId ? this.parties.get(`${scope.tenantId}\u0000${scope.companyId}\u0000${doc.partyId}`) : undefined;
      for (const installment of aggregate.installments) {
        const open = installment.amountCents - installment.paidCents;
        if ((installment.status !== 'aberta' && installment.status !== 'parcial') || open < 1 || open > query.maxOpenCents) continue;
        const inWindow = installment.dueDate >= query.dueFrom && installment.dueDate <= query.dueTo;
        if (!inWindow && !(document !== null && party?.document === document)) continue;
        rows.push({ installmentId: installment.id, documentId: doc.id, direction: doc.direction, partyId: doc.partyId, partyDocument: party?.document ?? null,
          partyName: party?.name ?? null, description: doc.description, documentNumber: doc.documentNumber, dueDate: installment.dueDate,
          amountCents: installment.amountCents, paidCents: installment.paidCents, openCents: open, discountCents: installment.discountCents,
          discountUntil: installment.discountUntil, fineBp: doc.fineBp, interestMonthlyBp: doc.interestMonthlyBp, ownerId: installment.ownerId,
          expectedBankAccountId: installment.expectedBankAccountId, costCenterIds: aggregate.allocations.map((row) => row.costCenterId),
          chargesCredit: chargesCredit(aggregate.settlements.filter((row) => row.installmentId === installment.id), installment,
            { fineBp: doc.fineBp, interestMonthlyBp: doc.interestMonthlyBp }) });
      }
    }
    const distance = (date: string) => Math.abs(Date.parse(`${date}T00:00:00Z`) - Date.parse(`${query.around}T00:00:00Z`));
    return rows.sort((left, right) => distance(left.dueDate) - distance(right.dueDate) || (left.installmentId < right.installmentId ? -1 : 1)).slice(0, 300);
  }

  async transferCandidates(_tx: unknown, scope: FinanceScope, query: TransferLookup): Promise<TransferCandidate[]> {
    return this.transactions.filter((row) => sameScope(row, scope) && row.status === 'pendente' && row.bankAccountId !== lower(query.excludeBankAccountId)
      && row.postedOn === query.postedOn && row.amountCents === query.amountCents)
      .sort((left, right) => left.order - right.order)
      .map((row) => ({ transactionId: row.id, bankAccountId: row.bankAccountId, postedOn: row.postedOn, amountCents: row.amountCents, description: row.description }));
  }

  async hasActiveMoneyReconciliation(tx: unknown, scope: FinanceScope, transactionId: string): Promise<boolean> {
    return (await this.withActiveMoneyReconciliation(tx, scope, [transactionId])).size > 0;
  }

  async withActiveMoneyReconciliation(_tx: unknown, scope: FinanceScope, transactionIds: readonly string[]): Promise<Set<string>> {
    const active = this.activeIds(scope);
    const wanted = new Set(transactionIds.map(lower));
    return new Set(this.reconciliations.filter((row) => sameScope(row, scope) && active.has(row.id) && wanted.has(row.bankTransactionId) && row.kind !== 'ignorada')
      .map((row) => row.bankTransactionId));
  }

  async listRules(_tx: unknown, scope: FinanceScope, filter: { active?: boolean } = {}): Promise<ReconciliationRule[]> {
    return this.rules.filter((row) => sameScope(row, scope) && (filter.active === undefined || row.active === filter.active)).map(stripScope);
  }

  async findRule(_tx: unknown, scope: FinanceScope, id: string): Promise<ReconciliationRule | null> {
    const row = this.rules.find((item) => sameScope(item, scope) && item.id === lower(id));
    return row ? stripScope(row) : null;
  }

  async findActiveRule(_tx: unknown, scope: FinanceScope, query: { bankAccountId: string | null; direction: FinanceDirection; matchText: string }): Promise<ReconciliationRule | null> {
    const row = this.rules.find((item) => sameScope(item, scope) && item.active && item.direction === query.direction && item.matchText === query.matchText
      && item.bankAccountId === (query.bankAccountId ? lower(query.bankAccountId) : null));
    return row ? stripScope(row) : null;
  }

  async insertRule(_tx: unknown, scope: FinanceScope, row: NewReconciliationRule): Promise<void> {
    if (this.rules.some((item) => item.id === row.id)) throw new ReconciliationError('RECONCILIATION_RULE_DUPLICATE');
    if (row.active && await this.findActiveRule(undefined, scope, row)) throw new ReconciliationError('RECONCILIATION_RULE_DUPLICATE');
    const at = this.now().toISOString();
    this.rules.push({ ...row, hits: 0, createdAt: at, updatedAt: at, updatedBy: null, tenantId: scope.tenantId, companyId: scope.companyId });
  }

  async updateRule(_tx: unknown, scope: FinanceScope, id: string, patch: RulePatch): Promise<ReconciliationRule | null> {
    const row = this.rules.find((item) => sameScope(item, scope) && item.id === lower(id));
    if (!row) return null;
    const next = { ...row, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)), updatedAt: this.now().toISOString() } as Scoped<ReconciliationRule>;
    if (next.active && this.rules.some((item) => item !== row && sameScope(item, scope) && item.active && item.direction === next.direction
      && item.matchText === next.matchText && item.bankAccountId === next.bankAccountId)) {
      throw new ReconciliationError('RECONCILIATION_RULE_DUPLICATE');
    }
    Object.assign(row, next);
    return stripScope(row);
  }

  async incrementRuleHits(_tx: unknown, scope: FinanceScope, id: string, actorId: string): Promise<void> {
    const row = this.rules.find((item) => sameScope(item, scope) && item.id === lower(id));
    if (row) Object.assign(row, { hits: row.hits + 1, updatedBy: actorId, updatedAt: this.now().toISOString() });
  }

  async insertReconciliation(tx: unknown, scope: FinanceScope, row: NewReconciliation, items: readonly ReconciliationItem[]): Promise<void> {
    if (row.idempotencyKey && this.reconciliations.some((item) => sameScope(item, scope) && item.idempotencyKey === row.idempotencyKey)) {
      throw new ReconciliationIdempotencyConflict();
    }
    const line = this.transactions.find((item) => sameScope(item, scope) && item.id === lower(row.bankTransactionId));
    if (!line) throw new ReconciliationError('RECONCILIATION_TRANSACTION_NOT_FOUND');
    const active = this.activeIds(scope);
    if (this.reconciliations.some((item) => sameScope(item, scope) && active.has(item.id) && item.bankTransactionId === line.id)) {
      throw new ReconciliationError('RECONCILIATION_ALREADY_RECONCILED');
    }
    const twin = line.duplicateOf ?? this.transactions.find((item) => sameScope(item, scope) && item.duplicateOf === line.id)?.id ?? null;
    if (row.kind !== 'ignorada' && twin && await this.hasActiveMoneyReconciliation(tx, scope, twin)) throw new ReconciliationError('RECONCILIATION_DUPLICATE_RECONCILED');
    const settlementIds = items.map((item) => item.settlementId).filter((id): id is string => id !== null);
    if (settlementIds.length > 0) {
      const lookup = await this.settlementLookup(tx, scope, { ids: settlementIds });
      for (const id of settlementIds) {
        const found = lookup.find((item) => item.settlementId === lower(id));
        if (!found || found.kind !== 'baixa' || found.reversed || found.linked || found.bankAccountId !== line.bankAccountId) {
          throw new ReconciliationError('RECONCILIATION_SETTLEMENT_UNAVAILABLE');
        }
      }
    }
    this.reconciliations.push({ ...row, items: items.map((item) => ({ ...item })), createdAt: this.now().toISOString(), tenantId: scope.tenantId, companyId: scope.companyId });
  }

  async insertUndo(_tx: unknown, scope: FinanceScope, reconciliationId: string, reason: string, undoneBy: string): Promise<void> {
    if (this.undos.some((row) => row.reconciliationId === lower(reconciliationId))) throw new ReconciliationError('RECONCILIATION_ALREADY_UNDONE');
    this.undos.push({ reconciliationId: lower(reconciliationId), reason, undoneBy, undoneAt: this.now().toISOString(), tenantId: scope.tenantId, companyId: scope.companyId });
  }

  async findReconciliation(_tx: unknown, scope: FinanceScope, id: string): Promise<ReconciliationRecord | null> {
    const row = this.reconciliations.find((item) => sameScope(item, scope) && item.id === lower(id));
    return row ? this.record(scope, row) : null;
  }

  async findByIdempotencyKey(_tx: unknown, scope: FinanceScope, key: string): Promise<string | null> {
    return this.reconciliations.find((item) => sameScope(item, scope) && item.idempotencyKey === key)?.id ?? null;
  }

  async activeReconciliationFor(_tx: unknown, scope: FinanceScope, transactionId: string): Promise<ReconciliationRecord | null> {
    const active = this.activeIds(scope);
    const row = [...this.reconciliations].reverse().find((item) => sameScope(item, scope) && active.has(item.id) && item.bankTransactionId === lower(transactionId));
    return row ? this.record(scope, row) : null;
  }

  async listGroup(_tx: unknown, scope: FinanceScope, groupId: string): Promise<ReconciliationRecord[]> {
    return this.reconciliations.filter((item) => sameScope(item, scope) && item.groupId === lower(groupId)).map((row) => this.record(scope, row));
  }

  async countReconciliations(_tx: unknown, scope: FinanceScope, transactionId: string): Promise<number> {
    return this.reconciliations.filter((item) => sameScope(item, scope) && item.bankTransactionId === lower(transactionId)).length;
  }

  private record(scope: FinanceScope, row: Scoped<NewReconciliation> & { createdAt: string; items: ReconciliationItem[] }): ReconciliationRecord {
    const { tenantId: _t, companyId: _c, items, ...rest } = row;
    const undo = this.undos.find((item) => sameScope(item, scope) && item.reconciliationId === row.id);
    return { ...rest, items: items.map((item) => ({ ...item })), undone: undo ? { reason: undo.reason, undoneAt: undo.undoneAt, undoneBy: undo.undoneBy } : null };
  }
}

type ReconciliationUndo = { reason: string; undoneAt: string; undoneBy: string };

function stripScope<T extends { tenantId: string; companyId: string }>(row: T): Omit<T, 'tenantId' | 'companyId'> {
  const { tenantId: _t, companyId: _c, ...rest } = row;
  return rest;
}
