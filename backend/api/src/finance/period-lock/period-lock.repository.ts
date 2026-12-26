import { sql } from 'drizzle-orm';

import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { FinancePeriodError } from './period-lock.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../ledger/ledger.types.js';
import type { LateFact, LateFactFilter, LateFactView, LateFactViews, NewPeriodEvent, PeriodEvent, PeriodRange, PeriodSummary } from './period-lock.types.js';

/** R27 DIN-1: leitura e gravação da trava do mês, na transação de quem chama (escopo da empresa; o RLS confere de novo). */
export interface FinancePeriodRepository<Tx = DatabaseTransaction> {
  businessTimeZone(tx: Tx, scope: FinanceScope): Promise<string>;
  /** Fechado até (leitura de tela, sem trava). */
  closedThrough(tx: Tx, scope: FinanceScope): Promise<string | null>;
  /** Espera quem está gravando terminar e segura as gravações até o fim da transação. */
  lockForChange(tx: Tx, scope: FinanceScope): Promise<void>;
  findEvent(tx: Tx, scope: FinanceScope, idempotencyKey: string): Promise<PeriodEvent | null>;
  /** Grava no histórico; o banco confere e muda "fechado até" na mesma gravação. */
  insertEvent(tx: Tx, scope: FinanceScope, event: NewPeriodEvent): Promise<PeriodEvent>;
  listEvents(tx: Tx, scope: FinanceScope, limit: number): Promise<PeriodEvent[]>;
  summary(tx: Tx, scope: FinanceScope, range: PeriodRange): Promise<PeriodSummary>;
  listLateFacts(tx: Tx, scope: FinanceScope, views: LateFactViews, filter: LateFactFilter): Promise<{ items: LateFact[]; total: number }>;
  findLateFact(tx: Tx, scope: FinanceScope, views: LateFactViews, id: string): Promise<LateFact | null>;
  /** `false` se outra pessoa já resolveu. */
  resolveLateFact(tx: Tx, scope: FinanceScope, id: string, input: { resolvedBy: string; resolvedAt: string; note: string }): Promise<boolean>;
}

type Row = Record<string, unknown>;
const text = (value: unknown) => String(value);
const textOrNull = (value: unknown) => (value === null || value === undefined ? null : String(value));
const iso = (value: unknown) => (value instanceof Date ? value : new Date(String(value))).toISOString();

function cents(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error('FINANCE_PERIOD_INTEGER_OUT_OF_RANGE');
  return parsed;
}

const toEvent = (row: Row): PeriodEvent => ({ id: text(row.id), action: row.action as PeriodEvent['action'], fromThrough: textOrNull(row.from_through),
  toThrough: textOrNull(row.to_through), reason: textOrNull(row.reason), previewHash: text(row.preview_hash), idempotencyKey: text(row.idempotency_key),
  createdBy: text(row.created_by), createdAt: iso(row.created_at) });

const toLateFact = (row: Row): LateFact => ({ id: text(row.id), kind: text(row.kind), source: text(row.source), subjectKind: row.subject_kind as LateFact['subjectKind'],
  subjectId: text(row.subject_id), documentId: textOrNull(row.document_id), description: textOrNull(row.description), factDate: text(row.fact_date),
  postedOn: textOrNull(row.posted_on), direction: row.direction as LateFact['direction'], amountCents: cents(row.amount_cents), ownerId: text(row.owner_id),
  status: row.status as LateFact['status'], resolvedBy: textOrNull(row.resolved_by), resolvedAt: row.resolved_at === null ? null : iso(row.resolved_at),
  resolutionNote: textOrNull(row.resolution_note), createdAt: iso(row.created_at) });

const EVENT_COLUMNS = sql`e.id::text AS id, e.action, e.from_through::text AS from_through, e.to_through::text AS to_through, e.reason, e.preview_hash, e.idempotency_key,
  e.created_by, e.created_at`;

function viewCondition(match: SQL, view: LateFactView): SQL {
  if (view === null) return sql`FALSE`;
  return view === 'all' ? match : sql`(${match} AND f.owner_id = ${view.ownerId})`;
}
const visible = (views: LateFactViews): SQL => sql`(${viewCondition(sql`f.direction = 'receber'`, views.receber)}
  OR ${viewCondition(sql`f.direction = 'pagar'`, views.pagar)} OR ${viewCondition(sql`f.direction IS NULL`, views.other)})`;

type PgErrorLike = { code?: string; hint?: string; cause?: PgErrorLike };
function translate(error: unknown): unknown {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    // 55P03 = quem grava não terminou no tempo; 40P01 = impasse desfeito pelo banco.
    if (current.code === '55P03' || current.code === '40P01') return new FinancePeriodError('FINANCE_PERIOD_BUSY');
    if (current.hint === 'DZ23_FINANCE_PERIOD_CHANGED') return new FinancePeriodError('FINANCE_PERIOD_CHANGED');
    if (current.hint === 'DZ23_FINANCE_PERIOD_INVALID') return new FinancePeriodError('FINANCE_PERIOD_INVALID');
    current = current.cause;
  }
  return error;
}
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw translate(error);
  }
}

export class DrizzleFinancePeriodRepository implements FinancePeriodRepository<DatabaseTransaction> {
  businessTimeZone(tx: DatabaseTransaction, scope: FinanceScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async closedThrough(tx: DatabaseTransaction, scope: FinanceScope): Promise<string | null> {
    const result = await tx.execute(sql`SELECT closed_through::text AS day FROM public.fin_period_locks WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`);
    return textOrNull((result.rows[0] as Row | undefined)?.day);
  }

  async lockForChange(tx: DatabaseTransaction, scope: FinanceScope): Promise<void> {
    await guarded(() => tx.execute(sql`SELECT dz23_private.fin_period_lock_exclusive(${scope.tenantId}, ${scope.companyId})`));
  }

  async findEvent(tx: DatabaseTransaction, scope: FinanceScope, idempotencyKey: string): Promise<PeriodEvent | null> {
    const result = await tx.execute(sql`SELECT ${EVENT_COLUMNS} FROM public.fin_period_lock_events AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.idempotency_key = ${idempotencyKey}`);
    const row = result.rows[0] as Row | undefined;
    return row ? toEvent(row) : null;
  }

  async insertEvent(tx: DatabaseTransaction, scope: FinanceScope, event: NewPeriodEvent): Promise<PeriodEvent> {
    const result = await guarded(() => tx.execute(sql`INSERT INTO public.fin_period_lock_events AS e
        (id, tenant_id, company_id, action, from_through, to_through, reason, preview_hash, idempotency_key, created_by)
      VALUES (${event.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${event.action}, ${event.fromThrough}::date, ${event.toThrough}::date, ${event.reason},
        ${event.previewHash}, ${event.idempotencyKey}, ${event.createdBy})
      RETURNING ${EVENT_COLUMNS}`));
    return toEvent(result.rows[0] as Row);
  }

  async listEvents(tx: DatabaseTransaction, scope: FinanceScope, limit: number): Promise<PeriodEvent[]> {
    const result = await tx.execute(sql`SELECT ${EVENT_COLUMNS} FROM public.fin_period_lock_events AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} ORDER BY e.seq DESC LIMIT ${limit}`);
    return (result.rows as Row[]).map(toEvent);
  }

  async summary(tx: DatabaseTransaction, scope: FinanceScope, range: PeriodRange): Promise<PeriodSummary> {
    const inRange = (column: SQL) => sql`${column} <= ${range.through}::date AND (${range.after}::date IS NULL OR ${column} > ${range.after}::date)`;
    const result = await tx.execute(sql`
      SELECT (SELECT pg_catalog.count(*) FROM public.fin_ledger_entries AS l
               WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND ${inRange(sql`l.entry_date`)})::text AS entries,
             cash.entrou::text AS cash_in, cash.saiu::text AS cash_out,
             (SELECT pg_catalog.count(*) FROM public.fin_late_facts AS f
               WHERE f.tenant_id = ${scope.tenantId} AND f.company_id = ${scope.companyId} AND f.status = 'aberta')::text AS late,
             (SELECT pg_catalog.count(*) FROM public.fin_bank_transactions AS b
               WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.status = 'pendente' AND b.duplicate_of IS NULL AND ${inRange(sql`b.posted_on`)})::text AS lines
        FROM (SELECT COALESCE(pg_catalog.sum(l.amount_cents) FILTER (WHERE l.amount_cents > 0), 0) AS entrou,
                     COALESCE(-pg_catalog.sum(l.amount_cents) FILTER (WHERE l.amount_cents < 0), 0) AS saiu
                FROM public.fin_ledger_entries AS l
               WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.basis = 'caixa' AND l.transfer_id IS NULL AND ${inRange(sql`l.entry_date`)}) AS cash`);
    const row = result.rows[0] as Row;
    return { entries: cents(row.entries), cashInCents: cents(row.cash_in), cashOutCents: cents(row.cash_out), openLateFacts: cents(row.late), pendingStatementLines: cents(row.lines) };
  }

  async listLateFacts(tx: DatabaseTransaction, scope: FinanceScope, views: LateFactViews, filter: LateFactFilter): Promise<{ items: LateFact[]; total: number }> {
    const where = sql`f.tenant_id = ${scope.tenantId} AND f.company_id = ${scope.companyId} AND f.status = ${filter.status} AND ${visible(views)}`;
    const total = await tx.execute(sql`SELECT pg_catalog.count(*)::text AS total FROM public.fin_late_facts AS f WHERE ${where}`);
    const result = await tx.execute(sql`${this.selectFacts()} WHERE ${where} ORDER BY f.created_at DESC, f.id LIMIT ${filter.pageSize} OFFSET ${(filter.page - 1) * filter.pageSize}`);
    return { items: (result.rows as Row[]).map(toLateFact), total: cents((total.rows[0] as Row).total) };
  }

  async findLateFact(tx: DatabaseTransaction, scope: FinanceScope, views: LateFactViews, id: string): Promise<LateFact | null> {
    const result = await tx.execute(sql`${this.selectFacts()} WHERE f.tenant_id = ${scope.tenantId} AND f.company_id = ${scope.companyId} AND f.id = ${id}::uuid AND ${visible(views)}`);
    const row = result.rows[0] as Row | undefined;
    return row ? toLateFact(row) : null;
  }

  async resolveLateFact(tx: DatabaseTransaction, scope: FinanceScope, id: string, input: { resolvedBy: string; resolvedAt: string; note: string }): Promise<boolean> {
    const result = await tx.execute(sql`UPDATE public.fin_late_facts SET status = 'resolvida', resolved_by = ${input.resolvedBy}, resolved_at = ${input.resolvedAt}::timestamptz,
        resolution_note = ${input.note}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'aberta' RETURNING id`);
    return result.rows.length === 1;
  }

  private selectFacts(): SQL {
    return sql`SELECT f.id::text AS id, f.kind, f.source, f.subject_kind, f.subject_id::text AS subject_id, f.document_id::text AS document_id, d.description,
        f.fact_date::text AS fact_date, f.posted_on::text AS posted_on, f.direction, f.amount_cents::text AS amount_cents, f.owner_id, f.status, f.resolved_by, f.resolved_at,
        f.resolution_note, f.created_at
      FROM public.fin_late_facts AS f
      LEFT JOIN public.fin_documents AS d ON d.tenant_id = f.tenant_id AND d.company_id = f.company_id AND d.id = f.document_id`;
  }
}
