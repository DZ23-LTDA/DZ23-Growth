/**
 * F4-E3: inutilizações de numeração gravadas pelo DZ23 (`public.fiscal_number_voids`, migração 20261210000700). A tabela guarda
 * o pedido (faixa, série, modelo, justificativa, hashes da chave e do pedido), o provedor e o ambiente em que foi pedido, a
 * prova do emissor (protocolo de 15 dígitos) e o estado. A numeração é do emissor: o DZ23 não reserva número, só lembra o que
 * mandou inutilizar para não repetir, não sobrepor faixa e não atingir nota viva.
 *
 * Estados: `pendente` (o pedido saiu e o emissor ainda não devolveu o protocolo), `homologada` (com protocolo), `rejeitada`
 * (a autoridade recusou) e `nao_enviada` (o pedido não saiu; a mesma chave pode tentar de novo). Só `pendente` e `homologada`
 * ocupam a faixa. Depois de `homologada` a linha não muda mais (o banco recusa).
 */

import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { NUMBER_CONSUMING_STATUSES } from './void-numbers-rules.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { InMemoryFiscalIssuanceBackend } from '../issuance/in-memory-fiscal-document.repository.js';
import type { DocumentKind, FiscalEnvironment, FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type { VoidModel, VoidOrigin, VoidState } from './void-numbers-rules.js';

export interface NumberVoidRow {
  id: string;
  tenantId: string;
  companyId: string;
  establishmentId: string;
  model: VoidModel;
  series: string;
  from: number;
  to: number;
  justification: string;
  origin: VoidOrigin;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  keyHash: string;
  requestHash: string;
  state: VoidState;
  protocol: string | null;
  registeredAt: string | null;
  /** Só o que prova (cStat, motivo, protocolo, instante e ambiente da autoridade). */
  proof: Record<string, string> | null;
  rejection: { code: string; message: string } | null;
  requestedBy: string;
  createdAt: string;
  concludedAt: string | null;
}

export interface NewNumberVoid {
  tenantId: string;
  companyId: string;
  establishmentId: string;
  model: VoidModel;
  series: string;
  from: number;
  to: number;
  justification: string;
  origin: VoidOrigin;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  keyHash: string;
  requestHash: string;
  requestedBy: string;
  createdAt: string;
}

export interface NumberVoidConclusion {
  state: Exclude<VoidState, 'pendente'>;
  protocol?: string | null;
  registeredAt?: string | null;
  proof?: Record<string, string> | null;
  rejection?: { code: string; message: string } | null;
  concludedAt: string;
}

/** A faixa de números e o lugar (estabelecimento, tipo, série e ambiente) em que se procura nota viva ou inutilização. */
export interface VoidSlot {
  establishmentId: string;
  type: DocumentKind;
  model: VoidModel;
  series: string;
  environment: FiscalEnvironment;
}

export interface LiveDocumentHit {
  id: string;
  number: number;
  status: string;
}

export interface NumberVoidListQuery {
  establishmentId?: string;
  model?: VoidModel;
  series?: string;
  limit: number;
  offset: number;
}

export interface NumberVoidRepository<Tx = unknown> {
  establishmentExists(tx: Tx, scope: FiscalScope, establishmentId: string): Promise<boolean>;
  list(tx: Tx, scope: FiscalScope, query: NumberVoidListQuery): Promise<{ rows: NumberVoidRow[]; total: number }>;
  findByKey(tx: Tx, scope: FiscalScope, keyHash: string): Promise<NumberVoidRow | null>;
  /** FIX-DS-B: `pendente` pedidas antes de `createdBefore` (as mais antigas primeiro), para a rotina de reconsulta. */
  listPending(tx: Tx, scope: FiscalScope, query: { createdBefore: string; limit: number }): Promise<NumberVoidRow[]>;
  /** Inutilizações `pendente` ou `homologada` do mesmo lugar que cruzam a faixa. */
  findOverlaps(tx: Tx, scope: FiscalScope, slot: VoidSlot, range: { from: number; to: number }): Promise<NumberVoidRow[]>;
  /** Todas as `pendente` ou `homologada` do lugar (para mostrar e para a prévia). */
  listActive(tx: Tx, scope: FiscalScope, slot: VoidSlot): Promise<NumberVoidRow[]>;
  /** Notas do DZ23 (v2 e do caminho antigo, FIX-DS-B B-08) com número DENTRO da faixa que consumiram o número (até 21). */
  findLiveDocuments(tx: Tx, scope: FiscalScope, slot: VoidSlot, range: { from: number; to: number }): Promise<LiveDocumentHit[]>;
  /** De várias faixas, os números que já têm nota viva: todos, numa consulta só. */
  findLiveNumbers(tx: Tx, scope: FiscalScope, slot: VoidSlot, ranges: ReadonlyArray<{ from: number; to: number }>): Promise<Set<number>>;
  /** Notas do lugar ainda sem número definido (em envio ou em dúvida): aviso na prévia, nunca bloqueio. */
  countUnresolvedDocuments(tx: Tx, scope: FiscalScope, slot: Pick<VoidSlot, 'establishmentId' | 'type' | 'environment'>): Promise<number>;
  /** `null` = conflito de unicidade (chave) ou de faixa: quem chama relê e decide. */
  insertPending(tx: Tx, row: NewNumberVoid): Promise<NumberVoidRow | null>;
  /** `nao_enviada` → `pendente` (mesma chave, mesmo pedido); `null` = a linha mudou ou a faixa foi tomada. */
  reopen(tx: Tx, scope: FiscalScope, id: string): Promise<NumberVoidRow | null>;
  /** Trava a inutilização PENDENTE até o fim da transação; `null` = já não está pendente. */
  lockPending(tx: Tx, scope: FiscalScope, id: string): Promise<NumberVoidRow | null>;
  conclude(tx: Tx, scope: FiscalScope, id: string, conclusion: NumberVoidConclusion): Promise<NumberVoidRow | null>;
}

export interface NumberVoidBackend<Tx = unknown> {
  readonly voids: NumberVoidRepository<Tx>;
  transaction<T>(scope: FiscalScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

const clone = <T>(value: T): T => structuredClone(value);
const sameScope = (row: FiscalScope, scope: FiscalScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const ACTIVE: ReadonlySet<VoidState> = new Set(['pendente', 'homologada']);
const UNRESOLVED_STATUSES: ReadonlySet<string> = new Set(['enviando', 'processando', 'situacao_incerta', 'erro_envio']);
const PAGE_MAX = 200;

/* ------------------------------------------------------------------------------------------------
 * Em memória (testes e app de teste): mesmas regras do banco
 * ---------------------------------------------------------------------------------------------- */

export type InMemoryDocumentsSource = Pick<InMemoryFiscalIssuanceBackend, 'memory' | 'transaction'>;

const numeric = (value: string | null | undefined): number | null => (typeof value === 'string' && /^\d{1,9}$/u.test(value) ? Number(value) : null);

export class InMemoryNumberVoidRepository implements NumberVoidRepository<unknown> {
  constructor(
    private readonly state: { voids: Map<string, NumberVoidRow> },
    private readonly documents: InMemoryDocumentsSource | undefined,
    private readonly establishments: ReadonlySet<string> | undefined,
  ) {}

  private visible(scope: FiscalScope) {
    return [...this.state.voids.values()].filter((row) => sameScope(row, scope));
  }

  private inSlot(row: NumberVoidRow, slot: VoidSlot) {
    return row.establishmentId === slot.establishmentId && row.model === slot.model && row.series === slot.series && row.environment === slot.environment;
  }

  /** FIX-DS-B (B-12): sem a lista configurada, nenhum estabelecimento existe (o dublê falha fechado, como a FK do banco). */
  async establishmentExists(_tx: unknown, _scope: FiscalScope, establishmentId: string): Promise<boolean> {
    return this.establishments !== undefined && this.establishments.has(establishmentId);
  }

  async listPending(_tx: unknown, scope: FiscalScope, query: { createdBefore: string; limit: number }): Promise<NumberVoidRow[]> {
    return this.visible(scope).filter((row) => row.state === 'pendente' && row.createdAt < query.createdBefore)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).slice(0, query.limit).map(clone);
  }

  async list(_tx: unknown, scope: FiscalScope, query: NumberVoidListQuery): Promise<{ rows: NumberVoidRow[]; total: number }> {
    const rows = this.visible(scope)
      .filter((row) => (!query.establishmentId || row.establishmentId === query.establishmentId) && (!query.model || row.model === query.model)
        && (!query.series || row.series === query.series))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return { rows: rows.slice(query.offset, query.offset + query.limit).map(clone), total: rows.length };
  }

  async findByKey(_tx: unknown, scope: FiscalScope, keyHash: string): Promise<NumberVoidRow | null> {
    const row = this.visible(scope).find((item) => item.keyHash === keyHash);
    return row ? clone(row) : null;
  }

  async findOverlaps(_tx: unknown, scope: FiscalScope, slot: VoidSlot, range: { from: number; to: number }): Promise<NumberVoidRow[]> {
    return this.visible(scope).filter((row) => ACTIVE.has(row.state) && this.inSlot(row, slot) && row.from <= range.to && row.to >= range.from)
      .sort((a, b) => a.from - b.from).map(clone);
  }

  async listActive(_tx: unknown, scope: FiscalScope, slot: VoidSlot): Promise<NumberVoidRow[]> {
    return this.visible(scope).filter((row) => ACTIVE.has(row.state) && this.inSlot(row, slot)).sort((a, b) => a.from - b.from).map(clone);
  }

  async findLiveDocuments(_tx: unknown, scope: FiscalScope, slot: VoidSlot, range: { from: number; to: number }): Promise<LiveDocumentHit[]> {
    return this.liveDocuments(scope, slot, range).slice(0, 21);
  }

  async findLiveNumbers(_tx: unknown, scope: FiscalScope, slot: VoidSlot, ranges: ReadonlyArray<{ from: number; to: number }>): Promise<Set<number>> {
    return new Set(ranges.flatMap((range) => this.liveDocuments(scope, slot, range).map((hit) => hit.number)));
  }

  private liveDocuments(scope: FiscalScope, slot: VoidSlot, range: { from: number; to: number }): LiveDocumentHit[] {
    const hits: LiveDocumentHit[] = [];
    for (const doc of this.documents?.memory.documents() ?? []) {
      if (!sameScope(doc, scope) || doc.establishmentId !== slot.establishmentId || doc.type !== slot.type || doc.environment !== slot.environment) continue;
      if (!NUMBER_CONSUMING_STATUSES.includes(doc.status)) continue;
      const number = numeric(doc.number);
      const series = doc.series === null || doc.series === undefined ? null : numeric(doc.series);
      if (number === null || series === null || String(series) !== slot.series) continue;
      if (number >= range.from && number <= range.to) hits.push({ id: doc.id, number, status: doc.status });
    }
    return hits.sort((a, b) => a.number - b.number);
  }

  async countUnresolvedDocuments(_tx: unknown, scope: FiscalScope, slot: Pick<VoidSlot, 'establishmentId' | 'type' | 'environment'>): Promise<number> {
    return (this.documents?.memory.documents() ?? []).filter((doc) => sameScope(doc, scope) && doc.establishmentId === slot.establishmentId && doc.type === slot.type
      && doc.environment === slot.environment && UNRESOLVED_STATUSES.has(doc.status) && numeric(doc.number) === null).length;
  }

  async insertPending(_tx: unknown, input: NewNumberVoid): Promise<NumberVoidRow | null> {
    const scoped = this.visible(input);
    if (scoped.some((item) => item.keyHash === input.keyHash)) return null;
    const slot = { establishmentId: input.establishmentId, model: input.model, series: input.series, environment: input.environment };
    if (scoped.some((item) => ACTIVE.has(item.state) && item.establishmentId === slot.establishmentId && item.model === slot.model && item.series === slot.series
      && item.environment === slot.environment && item.from <= input.to && item.to >= input.from)) return null;
    const row: NumberVoidRow = {
      id: randomUUID(), ...input, state: 'pendente', protocol: null, registeredAt: null, proof: null, rejection: null, concludedAt: null,
    };
    this.state.voids.set(row.id, row);
    return clone(row);
  }

  async reopen(_tx: unknown, scope: FiscalScope, id: string): Promise<NumberVoidRow | null> {
    const row = this.state.voids.get(id);
    if (!row || !sameScope(row, scope) || row.state !== 'nao_enviada') return null;
    if (this.visible(scope).some((item) => item.id !== id && ACTIVE.has(item.state) && item.establishmentId === row.establishmentId && item.model === row.model
      && item.series === row.series && item.environment === row.environment && item.from <= row.to && item.to >= row.from)) return null;
    const next: NumberVoidRow = { ...row, state: 'pendente', concludedAt: null };
    this.state.voids.set(id, next);
    return clone(next);
  }

  async lockPending(_tx: unknown, scope: FiscalScope, id: string): Promise<NumberVoidRow | null> {
    const row = this.state.voids.get(id);
    return row && sameScope(row, scope) && row.state === 'pendente' ? clone(row) : null;
  }

  async conclude(_tx: unknown, scope: FiscalScope, id: string, conclusion: NumberVoidConclusion): Promise<NumberVoidRow | null> {
    const row = this.state.voids.get(id);
    if (!row || !sameScope(row, scope) || row.state !== 'pendente') return null;
    const next: NumberVoidRow = {
      ...row, state: conclusion.state, protocol: conclusion.protocol ?? null, registeredAt: conclusion.registeredAt ?? null,
      proof: conclusion.proof ? { ...conclusion.proof } : null, rejection: conclusion.rejection ? { ...conclusion.rejection } : null, concludedAt: conclusion.concludedAt,
    };
    this.state.voids.set(id, next);
    return clone(next);
  }
}

export type InMemoryNumberVoidBackend = NumberVoidBackend<unknown> & {
  readonly memory: { voids(): NumberVoidRow[] };
};

/**
 * Inutilizações em memória sobre o MESMO armazenamento de documentos (a nota viva vem de lá). Transações em série; a
 * transação desfaz documentos e inutilizações juntos.
 */
export function inMemoryNumberVoidBackend(documents?: InMemoryDocumentsSource, options: { establishments?: Iterable<string> } = {}): InMemoryNumberVoidBackend {
  const state = { voids: new Map<string, NumberVoidRow>() };
  const establishments = options.establishments ? new Set(options.establishments) : undefined;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    voids: new InMemoryNumberVoidRepository(state, documents, establishments),
    transaction: (scope, work) => {
      const run = tail.then(async () => {
        const snapshot = clone(state.voids);
        try {
          return documents ? await documents.transaction(scope, work) : await work(undefined);
        } catch (error) {
          state.voids = snapshot;
          throw error;
        }
      });
      tail = run.catch(() => undefined);
      return run;
    },
    memory: { voids: () => [...state.voids.values()].map(clone) },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };

type DbRow = {
  id: string; tenant_id: string; company_id: string; establishment_id: string; model: string; series: string; number_from: number; number_to: number;
  justification: string; origin: string; provider_id: string; environment: string; idempotency_key_hash: string; request_hash: string; state: string;
  protocol: string | null; registered_at: string | null; proof: Record<string, string> | null; rejection_code: string | null; rejection_message: string | null;
  requested_by: string; created_at: string; concluded_at: string | null;
};

const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const SELECT = sql`SELECT v.id::text AS id, v.tenant_id::text AS tenant_id, v.company_id::text AS company_id, v.establishment_id::text AS establishment_id,
  v.model, v.series, v.number_from, v.number_to, v.justification, v.origin, v.provider_id, v.environment, v.idempotency_key_hash, v.request_hash, v.state,
  v.protocol, ${iso('v.registered_at')} AS registered_at, v.proof, v.rejection_code, v.rejection_message, v.requested_by, ${iso('v.created_at')} AS created_at,
  ${iso('v.concluded_at')} AS concluded_at
  FROM public.fiscal_number_voids AS v`;

function fromRow(row: DbRow): NumberVoidRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, establishmentId: row.establishment_id, model: row.model as VoidModel, series: row.series,
    from: Number(row.number_from), to: Number(row.number_to), justification: row.justification, origin: row.origin as VoidOrigin,
    providerId: row.provider_id as FiscalProviderId, environment: row.environment as FiscalEnvironment, keyHash: row.idempotency_key_hash,
    requestHash: row.request_hash, state: row.state as VoidState, protocol: row.protocol ?? null, registeredAt: row.registered_at ?? null,
    proof: row.proof ?? null, rejection: row.rejection_code ? { code: row.rejection_code, message: row.rejection_message ?? '' } : null,
    requestedBy: row.requested_by, createdAt: row.created_at, concludedAt: row.concluded_at ?? null,
  };
}

const scopeWhere = (scope: FiscalScope) => sql`v.tenant_id = ${scope.tenantId}::uuid AND v.company_id = ${scope.companyId}::uuid`;
const slotWhere = (slot: Pick<VoidSlot, 'establishmentId' | 'model' | 'series' | 'environment'>) =>
  sql`v.establishment_id = ${slot.establishmentId}::uuid AND v.model = ${slot.model} AND v.series = ${slot.series} AND v.environment = ${slot.environment}`;

function pgCode(error: unknown): string | undefined {
  const value = error as { code?: string; cause?: { code?: string } };
  return value?.code ?? value?.cause?.code;
}

const NUMBER_COLUMN = (column: string) => sql.raw(`(CASE WHEN ${column} ~ '^[0-9]{1,9}$' THEN ${column}::integer END)`);

export class PostgresNumberVoidRepository implements NumberVoidRepository<DatabaseTransaction> {
  private async rows(tx: DatabaseTransaction, query: SQL): Promise<NumberVoidRow[]> {
    const result = await (tx as unknown as Executor).execute(query);
    return (result.rows as DbRow[]).map(fromRow);
  }

  async establishmentExists(tx: DatabaseTransaction, scope: FiscalScope, establishmentId: string): Promise<boolean> {
    if (!UUID.test(establishmentId)) return false;
    const result = await (tx as unknown as Executor).execute(sql`SELECT 1 AS found FROM public.company_establishments AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${establishmentId}::uuid`);
    return result.rows.length > 0;
  }

  async list(tx: DatabaseTransaction, scope: FiscalScope, query: NumberVoidListQuery): Promise<{ rows: NumberVoidRow[]; total: number }> {
    const limit = Math.min(Math.max(1, Math.trunc(query.limit)), PAGE_MAX);
    const offset = Math.max(0, Math.trunc(query.offset));
    const establishment = query.establishmentId && UUID.test(query.establishmentId) ? sql`AND v.establishment_id = ${query.establishmentId}::uuid` : sql``;
    if (query.establishmentId && !UUID.test(query.establishmentId)) return { rows: [], total: 0 };
    const model = query.model ? sql`AND v.model = ${query.model}` : sql``;
    const series = query.series ? sql`AND v.series = ${query.series}` : sql``;
    const rows = await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} ${establishment} ${model} ${series}
      ORDER BY v.created_at DESC, v.id DESC LIMIT ${limit} OFFSET ${offset}`);
    const total = await (tx as unknown as Executor).execute(sql`SELECT pg_catalog.count(*)::int AS total FROM public.fiscal_number_voids AS v
      WHERE ${scopeWhere(scope)} ${establishment} ${model} ${series}`);
    return { rows, total: Number((total.rows[0] as { total: number }).total) };
  }

  async findByKey(tx: DatabaseTransaction, scope: FiscalScope, keyHash: string): Promise<NumberVoidRow | null> {
    return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND v.idempotency_key_hash = ${keyHash} LIMIT 1`))[0] ?? null;
  }

  async listPending(tx: DatabaseTransaction, scope: FiscalScope, query: { createdBefore: string; limit: number }): Promise<NumberVoidRow[]> {
    const limit = Math.min(Math.max(1, Math.trunc(query.limit)), PAGE_MAX);
    return this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND v.state = 'pendente' AND v.created_at < ${query.createdBefore}::timestamptz
      ORDER BY v.created_at, v.id LIMIT ${limit}`);
  }

  async findOverlaps(tx: DatabaseTransaction, scope: FiscalScope, slot: VoidSlot, range: { from: number; to: number }): Promise<NumberVoidRow[]> {
    if (!UUID.test(slot.establishmentId)) return [];
    return this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND ${slotWhere(slot)} AND v.state IN ('pendente', 'homologada')
      AND v.number_from <= ${range.to} AND v.number_to >= ${range.from} ORDER BY v.number_from, v.id`);
  }

  async listActive(tx: DatabaseTransaction, scope: FiscalScope, slot: VoidSlot): Promise<NumberVoidRow[]> {
    if (!UUID.test(slot.establishmentId)) return [];
    return this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND ${slotWhere(slot)} AND v.state IN ('pendente', 'homologada') ORDER BY v.number_from, v.id`);
  }

  async findLiveDocuments(tx: DatabaseTransaction, scope: FiscalScope, slot: VoidSlot, range: { from: number; to: number }): Promise<LiveDocumentHit[]> {
    if (!UUID.test(slot.establishmentId)) return [];
    const statuses = sql.join(NUMBER_CONSUMING_STATUSES.map((status) => sql`${status}`), sql`, `);
    const number = NUMBER_COLUMN('d.number');
    const series = NUMBER_COLUMN('d.series');
    const result = await (tx as unknown as Executor).execute(sql`SELECT d.id::text AS id, ${number} AS number, d.canonical_status AS status
      FROM public.fiscal_documents AS d
      WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid
        AND d.establishment_id = ${slot.establishmentId}::uuid AND d.type = ${slot.type} AND d.environment = ${slot.environment}
        AND d.canonical_status IN (${statuses}) AND ${series} = ${Number(slot.series)}
        AND ${number} BETWEEN ${range.from} AND ${range.to}
      ORDER BY ${number}, d.id LIMIT 21`);
    return (result.rows as Array<{ id: string; number: number; status: string }>).map((row) => ({ id: row.id, number: Number(row.number), status: row.status }));
  }

  async findLiveNumbers(tx: DatabaseTransaction, scope: FiscalScope, slot: VoidSlot, ranges: ReadonlyArray<{ from: number; to: number }>): Promise<Set<number>> {
    if (!UUID.test(slot.establishmentId) || ranges.length === 0) return new Set();
    const statuses = sql.join(NUMBER_CONSUMING_STATUSES.map((status) => sql`${status}`), sql`, `);
    const number = NUMBER_COLUMN('d.number');
    const result = await (tx as unknown as Executor).execute(sql`SELECT DISTINCT ${number} AS number
      FROM public.fiscal_documents AS d
      JOIN pg_catalog.jsonb_to_recordset(${JSON.stringify(ranges.map(({ from, to }) => ({ from, to })))}::jsonb) AS r("from" bigint, "to" bigint) ON ${number} BETWEEN r."from" AND r."to"
      WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid
        AND d.establishment_id = ${slot.establishmentId}::uuid AND d.type = ${slot.type} AND d.environment = ${slot.environment}
        AND d.canonical_status IN (${statuses}) AND ${NUMBER_COLUMN('d.series')} = ${Number(slot.series)}`);
    return new Set((result.rows as Array<{ number: number | string }>).map((row) => Number(row.number)));
  }

  async countUnresolvedDocuments(tx: DatabaseTransaction, scope: FiscalScope, slot: Pick<VoidSlot, 'establishmentId' | 'type' | 'environment'>): Promise<number> {
    if (!UUID.test(slot.establishmentId)) return 0;
    const result = await (tx as unknown as Executor).execute(sql`SELECT pg_catalog.count(*)::int AS total FROM public.fiscal_documents AS d
      WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid
        AND d.establishment_id = ${slot.establishmentId}::uuid AND d.type = ${slot.type} AND d.environment = ${slot.environment}
        AND d.canonical_status IN ('enviando', 'processando', 'situacao_incerta', 'erro_envio') AND ${NUMBER_COLUMN('d.number')} IS NULL`);
    return Number((result.rows[0] as { total: number }).total);
  }

  async insertPending(tx: DatabaseTransaction, input: NewNumberVoid): Promise<NumberVoidRow | null> {
    const executor = tx as unknown as Executor;
    // SAVEPOINT: o conflito (chave repetida, faixa tomada pelo gatilho) não pode abortar a transação de quem chama.
    await executor.execute(sql`SAVEPOINT number_void_insert`);
    try {
      const result = await executor.execute(sql`
        INSERT INTO public.fiscal_number_voids (tenant_id, company_id, establishment_id, model, series, number_from, number_to, justification, origin,
            provider_id, environment, idempotency_key_hash, request_hash, state, requested_by, created_at)
        VALUES (${input.tenantId}::uuid, ${input.companyId}::uuid, ${input.establishmentId}::uuid, ${input.model}, ${input.series}, ${input.from}, ${input.to},
            ${input.justification}, ${input.origin}, ${input.providerId}, ${input.environment}, ${input.keyHash}, ${input.requestHash}, 'pendente',
            ${input.requestedBy}, ${input.createdAt}::timestamptz)
        RETURNING id::text AS id`);
      await executor.execute(sql`RELEASE SAVEPOINT number_void_insert`);
      const id = (result.rows[0] as { id: string }).id;
      return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(input)} AND v.id = ${id}::uuid`))[0] ?? null;
    } catch (error) {
      await executor.execute(sql`ROLLBACK TO SAVEPOINT number_void_insert`);
      await executor.execute(sql`RELEASE SAVEPOINT number_void_insert`);
      // 23505 = chave repetida; o gatilho de faixa (sobreposição ou nota viva) usa 23514 com a dica DZ23_VOID_RANGE_*.
      const hint = (error as { cause?: { hint?: string }; hint?: string })?.hint ?? (error as { cause?: { hint?: string } })?.cause?.hint;
      if (pgCode(error) === '23505' || (pgCode(error) === '23514' && typeof hint === 'string' && hint.startsWith('DZ23_VOID_RANGE_'))) return null;
      throw error;
    }
  }

  async reopen(tx: DatabaseTransaction, scope: FiscalScope, id: string): Promise<NumberVoidRow | null> {
    if (!UUID.test(id)) return null;
    const executor = tx as unknown as Executor;
    await executor.execute(sql`SAVEPOINT number_void_reopen`);
    try {
      const result = await executor.execute(sql`UPDATE public.fiscal_number_voids AS v SET state = 'pendente', concluded_at = NULL
        WHERE ${scopeWhere(scope)} AND v.id = ${id}::uuid AND v.state = 'nao_enviada' RETURNING v.id::text AS id`);
      await executor.execute(sql`RELEASE SAVEPOINT number_void_reopen`);
      if (result.rows.length === 0) return null;
      return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND v.id = ${id}::uuid`))[0] ?? null;
    } catch (error) {
      await executor.execute(sql`ROLLBACK TO SAVEPOINT number_void_reopen`);
      await executor.execute(sql`RELEASE SAVEPOINT number_void_reopen`);
      const hint = (error as { cause?: { hint?: string }; hint?: string })?.hint ?? (error as { cause?: { hint?: string } })?.cause?.hint;
      if (pgCode(error) === '23514' && typeof hint === 'string' && hint.startsWith('DZ23_VOID_RANGE_')) return null;
      throw error;
    }
  }

  async lockPending(tx: DatabaseTransaction, scope: FiscalScope, id: string): Promise<NumberVoidRow | null> {
    if (!UUID.test(id)) return null;
    return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND v.id = ${id}::uuid AND v.state = 'pendente' FOR UPDATE OF v`))[0] ?? null;
  }

  async conclude(tx: DatabaseTransaction, scope: FiscalScope, id: string, conclusion: NumberVoidConclusion): Promise<NumberVoidRow | null> {
    const result = await (tx as unknown as Executor).execute(sql`
      UPDATE public.fiscal_number_voids AS v SET state = ${conclusion.state}, protocol = ${conclusion.protocol ?? null},
        registered_at = ${conclusion.registeredAt ?? null}::timestamptz, proof = ${conclusion.proof ? JSON.stringify(conclusion.proof) : null}::jsonb,
        rejection_code = ${conclusion.rejection?.code ?? null}, rejection_message = ${conclusion.rejection?.message ?? null},
        concluded_at = ${conclusion.concludedAt}::timestamptz
      WHERE ${scopeWhere(scope)} AND v.id = ${id}::uuid AND v.state = 'pendente' RETURNING v.id::text AS id`);
    if (result.rows.length === 0) return null;
    return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND v.id = ${id}::uuid`))[0] ?? null;
  }
}

/** Inutilizações sobre a MESMA transação `withTenantScope` (dz23_app com RLS da empresa). */
export function postgresNumberVoidBackend(database: DatabaseService): NumberVoidBackend<DatabaseTransaction> {
  return {
    voids: new PostgresNumberVoidRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
  };
}
