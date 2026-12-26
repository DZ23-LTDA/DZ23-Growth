import { sql } from 'drizzle-orm';

import { versionAfter, versionAt, versionOf } from '../../database/row-version.js';

import type { FinanceDirection, FinancePaymentMethod } from '../../../../shared/src/finance.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../setup/setup.repository.js';

/**
 * F3-B8: gravação das recorrências (`fin_recurrences`) e das ocorrências geradas (`fin_recurrence_runs`,
 * só inserção). Postgres pelo papel dz23_app no escopo da empresa da transação (RLS) e a memória com as
 * mesmas regras, para o app de teste e os testes de unidade. A leitura que trava (`find(..., { lock })`)
 * serializa quem gera a mesma recorrência: o segundo espera e enxerga o que o primeiro gravou.
 */

export const RECURRENCE_FREQUENCIES = ['mensal', 'semanal', 'quinzenal', 'anual'] as const;
export type RecurrenceFrequency = (typeof RECURRENCE_FREQUENCIES)[number];

export const RECURRENCE_END_MODES = ['sem_fim', 'ate_data', 'n_vezes'] as const;
export type RecurrenceEndMode = (typeof RECURRENCE_END_MODES)[number];

export const RECURRENCE_STATUSES = ['ativa', 'pausada', 'encerrada'] as const;
export type RecurrenceStatus = (typeof RECURRENCE_STATUSES)[number];

/** Fim da recorrência: sem fim, até uma data (inclusive) ou N vezes. */
export type RecurrenceEnd = { mode: 'sem_fim' } | { mode: 'ate_data'; date: string } | { mode: 'n_vezes'; count: number };

/** Modelo do título que cada ocorrência gera (o resto vem das colunas: direção, pessoa, descrição, dono). */
export interface RecurrenceTemplate {
  allocations: Array<{ categoryId: string; costCenterId: string | null; amountCents: number }>;
  documentNumber: string | null;
  notes: string | null;
  fineBp: number | null;
  interestMonthlyBp: number | null;
  expectedBankAccountId: string | null;
  paymentMethod: FinancePaymentMethod | null;
}

export interface RecurrenceRow {
  id: string;
  direction: FinanceDirection;
  partyId: string | null;
  description: string;
  template: RecurrenceTemplate;
  frequency: RecurrenceFrequency;
  dayOfMonth: number | null;
  startDate: string;
  end: RecurrenceEnd;
  generatedCount: number;
  skippedCount: number;
  nextDate: string | null;
  generateDaysBefore: number;
  status: RecurrenceStatus;
  ownerId: string;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
  /** FIX-REV-E: a versão lida (`updated_at` com os microssegundos do banco). */
  version: string;
  createdBy: string;
  updatedBy: string | null;
}

export type NewRecurrence = Omit<RecurrenceRow, 'createdAt' | 'updatedAt' | 'version' | 'updatedBy' | 'generatedCount' | 'skippedCount'>;

export type RecurrenceRowPatch = {
  partyId?: string | null;
  description?: string;
  template?: RecurrenceTemplate;
  dayOfMonth?: number | null;
  end?: RecurrenceEnd;
  generatedCount?: number;
  skippedCount?: number;
  nextDate?: string | null;
  generateDaysBefore?: number;
  status?: RecurrenceStatus;
  updatedBy: string;
};

export interface RecurrenceRunRow {
  recurrenceId: string;
  occurrence: number;
  competence: string;
  dueDate: string;
  documentId: string;
  createdAt: string;
  createdBy: string;
}

export type NewRecurrenceRun = Omit<RecurrenceRunRow, 'createdAt'>;

/** Teto da lista (uma empresa não tem milhares de contas fixas; acima disso, filtre por direção ou situação). */
export const MAX_RECURRENCES_LISTED = 500;

export interface RecurrencesRepository<Tx = DatabaseTransaction> {
  list(tx: Tx, scope: FinanceScope, filter: { direction?: FinanceDirection; status?: RecurrenceStatus }): Promise<RecurrenceRow[]>;
  /** `lock: true` trava a linha até o fim da transação (gerar e mudar a situação passam por aqui). */
  find(tx: Tx, scope: FinanceScope, id: string, options?: { lock?: boolean }): Promise<RecurrenceRow | null>;
  findByKey(tx: Tx, scope: FinanceScope, idempotencyKey: string): Promise<RecurrenceRow | null>;
  /** Chave ou id repetido → `RecurrenceRepositoryError('RECURRENCE_KEY_CONFLICT')`. */
  insert(tx: Tx, scope: FinanceScope, row: NewRecurrence): Promise<void>;
  update(tx: Tx, scope: FinanceScope, id: string, patch: RecurrenceRowPatch): Promise<void>;
  /** Ids das recorrências ativas com `next_date − generate_days_before ≤ today`, pela próxima data. */
  listDueIds(tx: Tx, scope: FinanceScope, today: string, limit: number): Promise<string[]>;
  /** Ocorrência repetida → `RecurrenceRepositoryError('RECURRENCE_RUN_DUPLICATE')`. */
  insertRun(tx: Tx, scope: FinanceScope, run: NewRecurrenceRun): Promise<void>;
  listRuns(tx: Tx, scope: FinanceScope, recurrenceId: string): Promise<RecurrenceRunRow[]>;
}

export type RecurrenceRepositoryErrorCode = 'RECURRENCE_KEY_CONFLICT' | 'RECURRENCE_RUN_DUPLICATE' | 'RECURRENCE_REF_INVALID' | 'RECURRENCE_ENDED';

/** Recusa do repositório (ou do banco) já traduzida; o serviço converte em erro da API. */
export class RecurrenceRepositoryError extends Error {
  constructor(readonly code: RecurrenceRepositoryErrorCode) {
    super(code);
    this.name = 'RecurrenceRepositoryError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isRecurrenceUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const lower = (value: string) => value.toLowerCase();
const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
/** `date` do Postgres (o driver pode devolver texto ou Date à meia-noite UTC) → `AAAA-MM-DD`. */
const day = (value: Date | string | null): string | null => {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
};

function endOf(mode: RecurrenceEndMode, date: string | null, count: number | null): RecurrenceEnd {
  if (mode === 'ate_data') return { mode, date: date ?? '' };
  if (mode === 'n_vezes') return { mode, count: Number(count ?? 0) };
  return { mode: 'sem_fim' };
}

function endColumns(end: RecurrenceEnd): { mode: RecurrenceEndMode; date: string | null; count: number | null } {
  if (end.mode === 'ate_data') return { mode: end.mode, date: end.date, count: null };
  if (end.mode === 'n_vezes') return { mode: end.mode, date: null, count: end.count };
  return { mode: 'sem_fim', date: null, count: null };
}

/** Modelo com todas as chaves (o banco guarda sempre o mesmo formato; ids em minúsculas). */
export function normalizeTemplate(template: RecurrenceTemplate): RecurrenceTemplate {
  return {
    allocations: template.allocations.map((allocation) => ({
      categoryId: lower(allocation.categoryId),
      costCenterId: allocation.costCenterId ? lower(allocation.costCenterId) : null,
      amountCents: allocation.amountCents,
    })),
    documentNumber: template.documentNumber ?? null,
    notes: template.notes ?? null,
    fineBp: template.fineBp ?? null,
    interestMonthlyBp: template.interestMonthlyBp ?? null,
    expectedBankAccountId: template.expectedBankAccountId ? lower(template.expectedBankAccountId) : null,
    paymentMethod: template.paymentMethod ?? null,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Erros do banco → repositório
 * ---------------------------------------------------------------------------------------------- */

type PgErrorLike = { code?: string; constraint?: string; hint?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

/** Recusa do banco conhecida → erro do repositório; o resto passa como está. */
export function translateRecurrenceDbError(error: unknown): unknown {
  if (error instanceof RecurrenceRepositoryError) return error;
  const failure = pgError(error);
  if (!failure) return error;
  if (failure.code === '23505' && (failure.constraint === 'fin_recurrences_pkey' || failure.constraint === 'fin_recurrences_idempotency_key')) {
    return new RecurrenceRepositoryError('RECURRENCE_KEY_CONFLICT');
  }
  if (failure.code === '23505' && (failure.constraint === 'fin_recurrence_runs_pkey' || failure.constraint === 'fin_recurrence_runs_document_key')) {
    return new RecurrenceRepositoryError('RECURRENCE_RUN_DUPLICATE');
  }
  if (failure.hint === 'DZ23_FINANCE_RECURRENCE_REF_UNKNOWN' || failure.hint === 'DZ23_FINANCE_RECURRENCE_TEMPLATE_INVALID'
    || failure.constraint === 'fin_recurrences_party_fkey') {
    return new RecurrenceRepositoryError('RECURRENCE_REF_INVALID');
  }
  if (failure.hint === 'DZ23_FINANCE_RECURRENCE_ENDED') return new RecurrenceRepositoryError('RECURRENCE_ENDED');
  return error;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type RecurrenceDbRow = {
  id: string; direction: FinanceDirection; party_id: string | null; description: string; template: RecurrenceTemplate; frequency: RecurrenceFrequency;
  day_of_month: number | null; start_date: Date | string; end_mode: RecurrenceEndMode; end_date: Date | string | null; end_count: number | null;
  generated_count: number; skipped_count: number; next_date: Date | string | null; generate_days_before: number; status: RecurrenceStatus;
  owner_id: string; idempotency_key: string; created_at: Date | string; updated_at: Date | string; version: string; created_by: string; updated_by: string | null;
};

function toRow(row: RecurrenceDbRow): RecurrenceRow {
  return {
    id: row.id,
    direction: row.direction,
    partyId: row.party_id,
    description: row.description,
    template: normalizeTemplate(row.template),
    frequency: row.frequency,
    dayOfMonth: row.day_of_month === null ? null : Number(row.day_of_month),
    startDate: day(row.start_date)!,
    end: endOf(row.end_mode, day(row.end_date), row.end_count === null ? null : Number(row.end_count)),
    generatedCount: Number(row.generated_count),
    skippedCount: Number(row.skipped_count),
    nextDate: day(row.next_date),
    generateDaysBefore: Number(row.generate_days_before),
    status: row.status,
    ownerId: row.owner_id,
    idempotencyKey: row.idempotency_key,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    version: row.version,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
  };
}

const COLUMNS = sql`r.id::text AS id, r.direction, r.party_id::text AS party_id, r.description, r.template, r.frequency, r.day_of_month,
  r.start_date::text AS start_date, r.end_mode, r.end_date::text AS end_date, r.end_count, r.generated_count, r.skipped_count,
  r.next_date::text AS next_date, r.generate_days_before, r.status, r.owner_id, r.idempotency_key, r.created_at, r.updated_at,
  ${versionOf(sql.raw('r.updated_at'))} AS version, r.created_by, r.updated_by`;

export class DrizzleRecurrencesRepository implements RecurrencesRepository<DatabaseTransaction> {
  async list(tx: DatabaseTransaction, scope: FinanceScope, filter: { direction?: FinanceDirection; status?: RecurrenceStatus }): Promise<RecurrenceRow[]> {
    const conditions = [sql`r.tenant_id = ${scope.tenantId}`, sql`r.company_id = ${scope.companyId}`];
    if (filter.direction) conditions.push(sql`r.direction = ${filter.direction}`);
    if (filter.status) conditions.push(sql`r.status = ${filter.status}`);
    const result = await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.fin_recurrences AS r
       WHERE ${sql.join(conditions, sql` AND `)}
       ORDER BY r.created_at, r.id
       LIMIT ${MAX_RECURRENCES_LISTED}
    `);
    return (result.rows as RecurrenceDbRow[]).map(toRow);
  }

  async find(tx: DatabaseTransaction, scope: FinanceScope, id: string, options: { lock?: boolean } = {}): Promise<RecurrenceRow | null> {
    if (!isRecurrenceUuid(id)) return null;
    const result = await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.fin_recurrences AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${lower(id)}::uuid
       ${options.lock ? sql`FOR UPDATE` : sql``}
    `);
    const row = result.rows[0] as RecurrenceDbRow | undefined;
    return row ? toRow(row) : null;
  }

  async findByKey(tx: DatabaseTransaction, scope: FinanceScope, idempotencyKey: string): Promise<RecurrenceRow | null> {
    const result = await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.fin_recurrences AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.idempotency_key = ${idempotencyKey}
    `);
    const row = result.rows[0] as RecurrenceDbRow | undefined;
    return row ? toRow(row) : null;
  }

  async insert(tx: DatabaseTransaction, scope: FinanceScope, row: NewRecurrence): Promise<void> {
    const end = endColumns(row.end);
    try {
      await tx.execute(sql`
        INSERT INTO public.fin_recurrences (id, tenant_id, company_id, direction, party_id, description, template, frequency, day_of_month, start_date,
          end_mode, end_date, end_count, next_date, generate_days_before, status, owner_id, idempotency_key, created_by, updated_by)
        VALUES (${lower(row.id)}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.direction}, ${row.partyId === null ? null : lower(row.partyId)}::uuid,
          ${row.description}, ${JSON.stringify(normalizeTemplate(row.template))}::jsonb, ${row.frequency}, ${row.dayOfMonth}, ${row.startDate}::date,
          ${end.mode}, ${end.date}::date, ${end.count}, ${row.nextDate}::date, ${row.generateDaysBefore}, ${row.status}, ${row.ownerId},
          ${row.idempotencyKey}, ${row.createdBy}, ${row.createdBy})
      `);
    } catch (error) {
      throw translateRecurrenceDbError(error);
    }
  }

  async update(tx: DatabaseTransaction, scope: FinanceScope, id: string, patch: RecurrenceRowPatch): Promise<void> {
    const sets = [sql`updated_by = ${patch.updatedBy}`];
    if (patch.partyId !== undefined) sets.push(sql`party_id = ${patch.partyId === null ? null : lower(patch.partyId)}::uuid`);
    if (patch.description !== undefined) sets.push(sql`description = ${patch.description}`);
    if (patch.template !== undefined) sets.push(sql`template = ${JSON.stringify(normalizeTemplate(patch.template))}::jsonb`);
    if (patch.dayOfMonth !== undefined) sets.push(sql`day_of_month = ${patch.dayOfMonth}`);
    if (patch.end !== undefined) {
      const end = endColumns(patch.end);
      sets.push(sql`end_mode = ${end.mode}`, sql`end_date = ${end.date}::date`, sql`end_count = ${end.count}`);
    }
    if (patch.generatedCount !== undefined) sets.push(sql`generated_count = ${patch.generatedCount}`);
    if (patch.skippedCount !== undefined) sets.push(sql`skipped_count = ${patch.skippedCount}`);
    if (patch.nextDate !== undefined) sets.push(sql`next_date = ${patch.nextDate}::date`);
    if (patch.generateDaysBefore !== undefined) sets.push(sql`generate_days_before = ${patch.generateDaysBefore}`);
    if (patch.status !== undefined) sets.push(sql`status = ${patch.status}`);
    try {
      await tx.execute(sql`
        UPDATE public.fin_recurrences SET ${sql.join(sets, sql`, `)}
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${lower(id)}::uuid
      `);
    } catch (error) {
      throw translateRecurrenceDbError(error);
    }
  }

  async listDueIds(tx: DatabaseTransaction, scope: FinanceScope, today: string, limit: number): Promise<string[]> {
    const result = await tx.execute(sql`
      SELECT r.id::text AS id FROM public.fin_recurrences AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.status = 'ativa'
         AND r.next_date - r.generate_days_before <= ${today}::date
       ORDER BY r.next_date, r.id
       LIMIT ${limit}
    `);
    return (result.rows as Array<{ id: string }>).map((row) => row.id);
  }

  async insertRun(tx: DatabaseTransaction, scope: FinanceScope, run: NewRecurrenceRun): Promise<void> {
    try {
      await tx.execute(sql`
        INSERT INTO public.fin_recurrence_runs (tenant_id, company_id, recurrence_id, occurrence, competence, due_date, document_id, created_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${lower(run.recurrenceId)}::uuid, ${run.occurrence}, ${run.competence}, ${run.dueDate}::date,
          ${lower(run.documentId)}::uuid, ${run.createdBy})
      `);
    } catch (error) {
      throw translateRecurrenceDbError(error);
    }
  }

  async listRuns(tx: DatabaseTransaction, scope: FinanceScope, recurrenceId: string): Promise<RecurrenceRunRow[]> {
    if (!isRecurrenceUuid(recurrenceId)) return [];
    const result = await tx.execute(sql`
      SELECT run.recurrence_id::text AS recurrence_id, run.occurrence, run.competence, run.due_date::text AS due_date, run.document_id::text AS document_id,
             run.created_at, run.created_by
        FROM public.fin_recurrence_runs AS run
       WHERE run.tenant_id = ${scope.tenantId} AND run.company_id = ${scope.companyId} AND run.recurrence_id = ${lower(recurrenceId)}::uuid
       ORDER BY run.occurrence
    `);
    return (result.rows as Array<{ recurrence_id: string; occurrence: number; competence: string; due_date: string; document_id: string; created_at: Date | string;
      created_by: string }>).map((row) => ({
      recurrenceId: row.recurrence_id, occurrence: Number(row.occurrence), competence: row.competence, dueDate: day(row.due_date)!, documentId: row.document_id,
      createdAt: iso(row.created_at), createdBy: row.created_by,
    }));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste e testes de unidade): as mesmas recusas do banco
 * ---------------------------------------------------------------------------------------------- */

type MemoryState = { recurrences: Map<string, RecurrenceRow & { tenantId: string; companyId: string; seq: number }>; runs: Map<string, RecurrenceRunRow & { tenantId: string; companyId: string }> };

export class InMemoryRecurrencesRepository implements RecurrencesRepository<unknown> {
  private state: MemoryState = { recurrences: new Map(), runs: new Map() };
  private seq = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Cópia do estado (a transação em memória volta a ela quando o trabalho falha). */
  snapshot(): MemoryState {
    return {
      recurrences: new Map([...this.state.recurrences].map(([key, value]) => [key, structuredClone(value)])),
      runs: new Map([...this.state.runs].map(([key, value]) => [key, { ...value }])),
    };
  }

  restore(snapshot: MemoryState): void {
    this.state = snapshot;
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private inScope(scope: FinanceScope) {
    return (row: { tenantId: string; companyId: string }) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
  }

  private strip<T extends { tenantId: string; companyId: string }>(row: T): Omit<T, 'tenantId' | 'companyId' | 'seq'> {
    const { tenantId: _tenant, companyId: _company, seq: _seq, ...rest } = row as T & { seq?: number };
    return structuredClone(rest) as Omit<T, 'tenantId' | 'companyId' | 'seq'>;
  }

  async list(_tx: unknown, scope: FinanceScope, filter: { direction?: FinanceDirection; status?: RecurrenceStatus }): Promise<RecurrenceRow[]> {
    return [...this.state.recurrences.values()]
      .filter(this.inScope(scope))
      .filter((row) => (!filter.direction || row.direction === filter.direction) && (!filter.status || row.status === filter.status))
      .sort((left, right) => left.seq - right.seq)
      .slice(0, MAX_RECURRENCES_LISTED)
      .map((row) => this.strip(row) as RecurrenceRow);
  }

  async find(_tx: unknown, scope: FinanceScope, id: string): Promise<RecurrenceRow | null> {
    if (!isRecurrenceUuid(id)) return null;
    const row = this.state.recurrences.get(lower(id));
    return row && this.inScope(scope)(row) ? (this.strip(row) as RecurrenceRow) : null;
  }

  async findByKey(_tx: unknown, scope: FinanceScope, idempotencyKey: string): Promise<RecurrenceRow | null> {
    const row = [...this.state.recurrences.values()].find((item) => this.inScope(scope)(item) && item.idempotencyKey === idempotencyKey);
    return row ? (this.strip(row) as RecurrenceRow) : null;
  }

  async insert(_tx: unknown, scope: FinanceScope, row: NewRecurrence): Promise<void> {
    const id = lower(row.id);
    if (this.state.recurrences.has(id) || [...this.state.recurrences.values()].some((item) => this.inScope(scope)(item) && item.idempotencyKey === row.idempotencyKey)) {
      throw new RecurrenceRepositoryError('RECURRENCE_KEY_CONFLICT');
    }
    const stamp = this.stamp();
    this.state.recurrences.set(id, {
      ...structuredClone(row), id, partyId: row.partyId === null ? null : lower(row.partyId), template: normalizeTemplate(row.template),
      generatedCount: 0, skippedCount: 0, createdAt: stamp, updatedAt: stamp, version: versionAt(stamp), updatedBy: row.createdBy,
      tenantId: scope.tenantId, companyId: scope.companyId, seq: (this.seq += 1),
    });
  }

  async update(_tx: unknown, scope: FinanceScope, id: string, patch: RecurrenceRowPatch): Promise<void> {
    const current = this.state.recurrences.get(lower(id));
    if (!current || !this.inScope(scope)(current)) return;
    if (current.status === 'encerrada') throw new RecurrenceRepositoryError('RECURRENCE_ENDED');
    const { updatedBy, ...changes } = patch;
    const stamp = this.stamp();
    const next = { ...current, ...structuredClone(changes), updatedBy, updatedAt: stamp, version: versionAfter(stamp, current.version) };
    if (changes.template) next.template = normalizeTemplate(changes.template);
    if (changes.partyId !== undefined) next.partyId = changes.partyId === null ? null : lower(changes.partyId);
    if (next.generatedCount < current.generatedCount || next.skippedCount < current.skippedCount) throw new Error('FINANCE_RECURRENCE_COUNT_INVALID');
    if ((next.status === 'encerrada') !== (next.nextDate === null)) throw new Error('FINANCE_RECURRENCE_NEXT_INVALID');
    if (next.end.mode === 'n_vezes' && next.generatedCount + next.skippedCount > next.end.count) throw new Error('FINANCE_RECURRENCE_END_INVALID');
    this.state.recurrences.set(current.id, next);
  }

  async listDueIds(_tx: unknown, scope: FinanceScope, today: string, limit: number): Promise<string[]> {
    return [...this.state.recurrences.values()]
      .filter(this.inScope(scope))
      .filter((row) => row.status === 'ativa' && row.nextDate !== null && shiftDays(row.nextDate, -row.generateDaysBefore) <= today)
      .sort((left, right) => (left.nextDate! < right.nextDate! ? -1 : left.nextDate! > right.nextDate! ? 1 : left.id.localeCompare(right.id)))
      .slice(0, limit)
      .map((row) => row.id);
  }

  async insertRun(_tx: unknown, scope: FinanceScope, run: NewRecurrenceRun): Promise<void> {
    const key = `${lower(run.recurrenceId)}\u0000${run.occurrence}`;
    const recurrence = this.state.recurrences.get(lower(run.recurrenceId));
    if (!recurrence || !this.inScope(scope)(recurrence)) throw new RecurrenceRepositoryError('RECURRENCE_REF_INVALID');
    if (this.state.runs.has(key) || [...this.state.runs.values()].some((item) => this.inScope(scope)(item) && item.documentId === lower(run.documentId))) {
      throw new RecurrenceRepositoryError('RECURRENCE_RUN_DUPLICATE');
    }
    this.state.runs.set(key, { ...run, recurrenceId: lower(run.recurrenceId), documentId: lower(run.documentId), createdAt: this.stamp(),
      tenantId: scope.tenantId, companyId: scope.companyId });
  }

  async listRuns(_tx: unknown, scope: FinanceScope, recurrenceId: string): Promise<RecurrenceRunRow[]> {
    return [...this.state.runs.values()]
      .filter((run) => this.inScope(scope)(run) && run.recurrenceId === lower(recurrenceId))
      .sort((left, right) => left.occurrence - right.occurrence)
      .map((run) => this.strip(run) as RecurrenceRunRow);
  }
}

/** Soma dias a uma data `AAAA-MM-DD` (pode ser negativo), sem fuso. */
export function shiftDays(date: string, days: number): string {
  const [year, month, dayOfMonth] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, dayOfMonth + days)).toISOString().slice(0, 10);
}
