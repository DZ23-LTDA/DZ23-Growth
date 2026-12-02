import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';

import { toCents } from '../../../shared/src/money.js';
import { centsToDecimal } from '../pricing/pricing.repository.js';
import { normalizeSalesSearch, salesSearchTokens } from '../sales/sales-prepare.js';
import { escapeLikePattern } from '../search/search-text.js';
import { crmOpportunities, crmPipelines, crmStageHistory, crmStages } from './crm.schema.js';
import { CrmApiError } from './crm.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { CrmOpportunityRow, CrmPipelineRow, CrmStageHistoryRow, CrmStageRow } from './crm.schema.js';
import type {
  CrmErrorCode,
  CrmOpportunity,
  CrmOpportunityPage,
  CrmOpportunityPatch,
  CrmOpportunityQuery,
  CrmPipeline,
  CrmScope,
  CrmStage,
  CrmStageHistoryEntry,
  NewCrmHistoryEntry,
  NewCrmOpportunity,
  NewCrmPipeline,
  NewCrmStage,
} from './crm.types.js';

/**
 * F2-C7: armazenamento do funil. Escritas rodam na transação de quem chama (`Tx`, já no escopo da
 * empresa, junto da auditoria); leituras sem `tx` abrem a própria transação de escopo. Funil, etapa
 * e oportunidade apagados (`deleted_at`) somem das leituras. O mesmo contrato tem versão em memória.
 */
export type CrmPipelinePatch = { name?: string; deleted?: true };
export type CrmStagePatch = { name?: string; probabilityBp?: number; position?: number; deleted?: true };
export type CrmPosition = { id: string; position: number };

export interface CrmRepository<Tx = DatabaseTransaction> {
  /** Funis ativos (padrão primeiro) com as etapas ativas em ordem. */
  listPipelines(scope: CrmScope, tx?: Tx): Promise<CrmPipeline[]>;
  getPipeline(scope: CrmScope, id: string, tx?: Tx): Promise<CrmPipeline | null>;
  /** Trava o funil (`FOR UPDATE`) até o fim da transação: etapas mudam em série. */
  lockPipeline(tx: Tx, scope: CrmScope, id: string): Promise<CrmPipeline | null>;
  /**
   * Grava o funil com as etapas. `ifAbsent`: se o id ou o padrão da empresa já existem (corrida
   * perdida), não grava nada e devolve `false`.
   */
  insertPipeline(tx: Tx, scope: CrmScope, pipeline: NewCrmPipeline, actorId: string, options?: { ifAbsent?: boolean }): Promise<boolean>;
  updatePipeline(tx: Tx, scope: CrmScope, id: string, patch: CrmPipelinePatch, actorId: string): Promise<void>;
  insertStage(tx: Tx, scope: CrmScope, stage: NewCrmStage, actorId: string): Promise<void>;
  updateStage(tx: Tx, scope: CrmScope, id: string, patch: CrmStagePatch, actorId: string): Promise<void>;
  /** Oportunidades ativas (qualquer estado) do funil ou da etapa. */
  countOpportunities(tx: Tx, scope: CrmScope, filter: { pipelineId?: string; stageId?: string }): Promise<number>;

  listOpportunities(scope: CrmScope, query: CrmOpportunityQuery, tx?: Tx): Promise<CrmOpportunityPage>;
  getOpportunity(scope: CrmScope, id: string, tx?: Tx): Promise<CrmOpportunity | null>;
  lockOpportunity(tx: Tx, scope: CrmScope, id: string): Promise<CrmOpportunity | null>;
  insertOpportunity(tx: Tx, scope: CrmScope, opportunity: NewCrmOpportunity, actorId: string): Promise<CrmOpportunity>;
  updateOpportunity(tx: Tx, scope: CrmScope, id: string, patch: CrmOpportunityPatch, actorId: string): Promise<CrmOpportunity>;
  /** Oportunidades ativas da etapa na ordem do Kanban. */
  stageMembers(tx: Tx, scope: CrmScope, stageId: string): Promise<CrmPosition[]>;
  setPositions(tx: Tx, scope: CrmScope, changes: readonly CrmPosition[], actorId: string): Promise<void>;
  insertHistory(tx: Tx, scope: CrmScope, entry: NewCrmHistoryEntry, actorId: string): Promise<void>;
  listHistory(scope: CrmScope, opportunityId: string, tx?: Tx): Promise<CrmStageHistoryEntry[]>;
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
export const isCrmUuid = (value: string | undefined): value is string => typeof value === 'string' && UUID_PATTERN.test(value);

export const CRM_DEFAULT_PAGE_SIZE = 100;
export const CRM_MAX_PAGE_SIZE = 500;

const CONSTRAINT_ERRORS: Record<string, CrmErrorCode> = {
  crm_pipelines_pkey: 'CRM_ID_DUPLICATE',
  crm_stages_pkey: 'CRM_ID_DUPLICATE',
  crm_opportunities_pkey: 'CRM_ID_DUPLICATE',
  uq_crm_pipelines_name: 'CRM_NAME_DUPLICATE',
  uq_crm_pipelines_default: 'CRM_ID_DUPLICATE',
  crm_stages_pipeline_fkey: 'CRM_PIPELINE_NOT_FOUND',
  crm_opportunities_stage_fkey: 'CRM_STAGE_INVALID',
  crm_opportunities_party_fkey: 'OPPORTUNITY_PARTY_NOT_FOUND',
  crm_opportunities_salesperson_fkey: 'OPPORTUNITY_SALESPERSON_NOT_FOUND',
  crm_opportunities_quote_fkey: 'CRM_INVALID',
};

type PgFailure = { code?: string; constraint?: string; cause?: PgFailure };

/** Recusa do banco (único, FK, CHECK) → `CrmApiError`; o resto sobe como veio. */
async function guard<T>(operation: PromiseLike<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    let failure = error as PgFailure | undefined;
    for (let depth = 0; failure && depth < 5; depth += 1) {
      if ((failure.code === '23505' || failure.code === '23503') && failure.constraint && CONSTRAINT_ERRORS[failure.constraint]) {
        throw new CrmApiError(CONSTRAINT_ERRORS[failure.constraint]!);
      }
      if (failure.code === '23514' || failure.code === '22001' || failure.code === '22P02') throw new CrmApiError('CRM_INVALID');
      failure = failure.cause;
    }
    throw error;
  }
}

const iso = (value: Date | null | undefined): string | undefined => (value ? value.toISOString() : undefined);
const opt = <T>(value: T | null | undefined): T | undefined => (value === null ? undefined : value);

function stageFromRow(row: CrmStageRow): CrmStage {
  return {
    id: row.id,
    pipelineId: row.pipelineId,
    name: row.name,
    position: row.position,
    probabilityBp: row.probabilityBp,
    kind: row.kind,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function pipelineFromRow(row: CrmPipelineRow, stages: CrmStage[]): CrmPipeline {
  return {
    id: row.id,
    name: row.name,
    isDefault: row.isDefault,
    position: row.position,
    stages,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function opportunityFromRow(row: CrmOpportunityRow): CrmOpportunity {
  return withoutUndefined({
    id: row.id,
    pipelineId: row.pipelineId,
    stageId: row.stageId,
    partyId: opt(row.partyId),
    contactName: opt(row.contactName),
    title: row.title,
    valueCents: toCents(row.value),
    expectedCloseDate: opt(row.expectedCloseDate),
    salespersonId: opt(row.salespersonId),
    ownerId: row.ownerId,
    status: row.status,
    lostReason: opt(row.lostReason),
    quoteId: opt(row.quoteId),
    position: row.position,
    notes: opt(row.notes),
    wonAt: iso(row.wonAt),
    lostAt: iso(row.lostAt),
    isDemo: row.isDemo,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }) as CrmOpportunity;
}

function historyFromRow(row: CrmStageHistoryRow): CrmStageHistoryEntry {
  return withoutUndefined({
    id: row.id,
    opportunityId: row.opportunityId,
    fromStageId: opt(row.fromStageId),
    toStageId: row.toStageId,
    fromStatus: opt(row.fromStatus),
    toStatus: row.toStatus,
    reason: opt(row.reason),
    createdAt: row.createdAt.toISOString(),
    createdBy: opt(row.createdBy),
  }) as CrmStageHistoryEntry;
}

/** Ordem da lista e do Kanban: posição na etapa, depois criação. */
export function compareOpportunities(left: Pick<CrmOpportunity, 'position' | 'createdAt' | 'id'>, right: Pick<CrmOpportunity, 'position' | 'createdAt' | 'id'>): number {
  return left.position - right.position || left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

/**
 * Postgres. Os filtros por tenant/empresa repetem o RLS de propósito (defesa em profundidade): o
 * RLS da transação é quem garante; o filtro deixa a consulta usar o índice.
 */
export class DrizzleCrmRepository implements CrmRepository<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  private read<T>(scope: CrmScope, tx: DatabaseTransaction | undefined, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return tx ? work(tx) : this.database.withTenantScope(scope, work);
  }

  private async pipelinesWhere(tx: DatabaseTransaction, scope: CrmScope, extra: SQL | undefined, forUpdate = false): Promise<CrmPipeline[]> {
    const query = tx.select().from(crmPipelines)
      .where(and(eq(crmPipelines.tenantId, scope.tenantId), eq(crmPipelines.companyId, scope.companyId), isNull(crmPipelines.deletedAt), extra))
      .orderBy(sql`${crmPipelines.isDefault} DESC`, asc(crmPipelines.position), asc(crmPipelines.createdAt), asc(crmPipelines.id));
    const rows = forUpdate ? await query.for('update') : await query;
    if (rows.length === 0) return [];
    const stageRows = await tx.select().from(crmStages)
      .where(and(
        eq(crmStages.tenantId, scope.tenantId),
        eq(crmStages.companyId, scope.companyId),
        isNull(crmStages.deletedAt),
        inArray(crmStages.pipelineId, rows.map((row) => row.id)),
      ))
      .orderBy(asc(crmStages.position), asc(crmStages.createdAt), asc(crmStages.id));
    return rows.map((row) => pipelineFromRow(row, stageRows.filter((stage) => stage.pipelineId === row.id).map(stageFromRow)));
  }

  listPipelines(scope: CrmScope, tx?: DatabaseTransaction): Promise<CrmPipeline[]> {
    return this.read(scope, tx, (t) => this.pipelinesWhere(t, scope, undefined));
  }

  async getPipeline(scope: CrmScope, id: string, tx?: DatabaseTransaction): Promise<CrmPipeline | null> {
    if (!isCrmUuid(id)) return null;
    return this.read(scope, tx, async (t) => (await this.pipelinesWhere(t, scope, eq(crmPipelines.id, id)))[0] ?? null);
  }

  async lockPipeline(tx: DatabaseTransaction, scope: CrmScope, id: string): Promise<CrmPipeline | null> {
    if (!isCrmUuid(id)) return null;
    return (await this.pipelinesWhere(tx, scope, eq(crmPipelines.id, id), true))[0] ?? null;
  }

  async insertPipeline(tx: DatabaseTransaction, scope: CrmScope, pipeline: NewCrmPipeline, actorId: string, options: { ifAbsent?: boolean } = {}): Promise<boolean> {
    const insert = tx.insert(crmPipelines).values({
      id: pipeline.id,
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      name: pipeline.name,
      isDefault: pipeline.isDefault,
      position: pipeline.position,
      createdBy: actorId,
      updatedBy: actorId,
    });
    const inserted = options.ifAbsent
      ? await insert.onConflictDoNothing().returning({ id: crmPipelines.id })
      : await guard(insert.returning({ id: crmPipelines.id }));
    if (inserted.length === 0) return false;
    if (pipeline.stages.length > 0) {
      await guard(tx.insert(crmStages).values(pipeline.stages.map((stage) => stageValues(scope, stage, actorId))));
    }
    return true;
  }

  async updatePipeline(tx: DatabaseTransaction, scope: CrmScope, id: string, patch: CrmPipelinePatch, actorId: string): Promise<void> {
    const updated = await guard(tx.update(crmPipelines)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.deleted ? { deletedAt: sql`pg_catalog.now()` } : {}),
        updatedAt: sql`pg_catalog.now()`,
        updatedBy: actorId,
      })
      .where(and(eq(crmPipelines.tenantId, scope.tenantId), eq(crmPipelines.companyId, scope.companyId), eq(crmPipelines.id, id), isNull(crmPipelines.deletedAt)))
      .returning({ id: crmPipelines.id }));
    if (updated.length === 0) throw new CrmApiError('CRM_PIPELINE_NOT_FOUND');
  }

  async insertStage(tx: DatabaseTransaction, scope: CrmScope, stage: NewCrmStage, actorId: string): Promise<void> {
    await guard(tx.insert(crmStages).values(stageValues(scope, stage, actorId)));
  }

  async updateStage(tx: DatabaseTransaction, scope: CrmScope, id: string, patch: CrmStagePatch, actorId: string): Promise<void> {
    const updated = await guard(tx.update(crmStages)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.probabilityBp !== undefined ? { probabilityBp: patch.probabilityBp } : {}),
        ...(patch.position !== undefined ? { position: patch.position } : {}),
        ...(patch.deleted ? { deletedAt: sql`pg_catalog.now()` } : {}),
        updatedAt: sql`pg_catalog.now()`,
        updatedBy: actorId,
      })
      .where(and(eq(crmStages.tenantId, scope.tenantId), eq(crmStages.companyId, scope.companyId), eq(crmStages.id, id), isNull(crmStages.deletedAt)))
      .returning({ id: crmStages.id }));
    if (updated.length === 0) throw new CrmApiError('CRM_STAGE_NOT_FOUND');
  }

  async countOpportunities(tx: DatabaseTransaction, scope: CrmScope, filter: { pipelineId?: string; stageId?: string }): Promise<number> {
    const [row] = await tx.select({ total: count() }).from(crmOpportunities).where(and(
      eq(crmOpportunities.tenantId, scope.tenantId),
      eq(crmOpportunities.companyId, scope.companyId),
      isNull(crmOpportunities.deletedAt),
      filter.pipelineId !== undefined ? eq(crmOpportunities.pipelineId, filter.pipelineId) : undefined,
      filter.stageId !== undefined ? eq(crmOpportunities.stageId, filter.stageId) : undefined,
    ));
    return Number(row?.total ?? 0);
  }

  async listOpportunities(scope: CrmScope, query: CrmOpportunityQuery, tx?: DatabaseTransaction): Promise<CrmOpportunityPage> {
    if (query.ownerIds !== undefined && query.ownerIds.length === 0) return { items: [], total: 0 };
    for (const id of [query.pipelineId, query.stageId, query.salespersonId, query.partyId]) {
      if (id !== undefined && !isCrmUuid(id)) return { items: [], total: 0 };
    }
    return this.read(scope, tx, async (t) => {
      const conditions: Array<SQL | undefined> = [
        eq(crmOpportunities.tenantId, scope.tenantId),
        eq(crmOpportunities.companyId, scope.companyId),
        isNull(crmOpportunities.deletedAt),
        query.pipelineId !== undefined ? eq(crmOpportunities.pipelineId, query.pipelineId) : undefined,
        query.stageId !== undefined ? eq(crmOpportunities.stageId, query.stageId) : undefined,
        query.salespersonId !== undefined ? eq(crmOpportunities.salespersonId, query.salespersonId) : undefined,
        query.partyId !== undefined ? eq(crmOpportunities.partyId, query.partyId) : undefined,
        query.status !== undefined ? eq(crmOpportunities.status, query.status) : undefined,
        query.ownerIds !== undefined ? inArray(crmOpportunities.ownerId, [...query.ownerIds]) : undefined,
      ];
      const tokens = salesSearchTokens(query.search);
      if (tokens.length > 0) {
        const normalized = await t.execute(sql`SELECT dz23_private.search_normalize(token) AS term FROM pg_catalog.unnest(${sql.param(tokens)}::text[]) AS token`);
        for (const row of normalized.rows as Array<{ term?: string | null }>) {
          const term = row.term ?? '';
          if (term.length > 0) conditions.push(sql`${crmOpportunities.searchText} LIKE ${`%${escapeLikePattern(term)}%`}`);
        }
      }
      const where = and(...conditions);
      const pageSize = Math.min(Math.max(query.pageSize ?? CRM_DEFAULT_PAGE_SIZE, 1), CRM_MAX_PAGE_SIZE);
      const page = Math.max(query.page ?? 1, 1);
      const [total] = await t.select({ total: count() }).from(crmOpportunities).where(where);
      const rows = await t.select().from(crmOpportunities).where(where)
        .orderBy(asc(crmOpportunities.position), asc(crmOpportunities.createdAt), asc(crmOpportunities.id))
        .limit(pageSize).offset((page - 1) * pageSize);
      return { items: rows.map(opportunityFromRow), total: Number(total?.total ?? 0) };
    });
  }

  async getOpportunity(scope: CrmScope, id: string, tx?: DatabaseTransaction): Promise<CrmOpportunity | null> {
    if (!isCrmUuid(id)) return null;
    return this.read(scope, tx, async (t) => {
      const [row] = await t.select().from(crmOpportunities).where(opportunityById(scope, id)).limit(1);
      return row ? opportunityFromRow(row) : null;
    });
  }

  async lockOpportunity(tx: DatabaseTransaction, scope: CrmScope, id: string): Promise<CrmOpportunity | null> {
    if (!isCrmUuid(id)) return null;
    const [row] = await tx.select().from(crmOpportunities).where(opportunityById(scope, id)).limit(1).for('update');
    return row ? opportunityFromRow(row) : null;
  }

  async insertOpportunity(tx: DatabaseTransaction, scope: CrmScope, opportunity: NewCrmOpportunity, actorId: string): Promise<CrmOpportunity> {
    const [row] = await guard(tx.insert(crmOpportunities).values({
      id: opportunity.id,
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      pipelineId: opportunity.pipelineId,
      stageId: opportunity.stageId,
      partyId: opportunity.partyId ?? null,
      contactName: opportunity.contactName ?? null,
      title: opportunity.title,
      value: centsToDecimal(opportunity.valueCents),
      expectedCloseDate: opportunity.expectedCloseDate ?? null,
      salespersonId: opportunity.salespersonId ?? null,
      ownerId: opportunity.ownerId,
      status: opportunity.status,
      lostReason: opportunity.lostReason ?? null,
      position: opportunity.position,
      notes: opportunity.notes ?? null,
      wonAt: opportunity.wonAt ? new Date(opportunity.wonAt) : null,
      lostAt: opportunity.lostAt ? new Date(opportunity.lostAt) : null,
      createdBy: actorId,
      updatedBy: actorId,
    }).returning());
    return opportunityFromRow(row!);
  }

  async updateOpportunity(tx: DatabaseTransaction, scope: CrmScope, id: string, patch: CrmOpportunityPatch, actorId: string): Promise<CrmOpportunity> {
    const set: Record<string, unknown> = { updatedAt: sql`pg_catalog.now()`, updatedBy: actorId };
    const copy = <K extends keyof CrmOpportunityPatch>(key: K, column: string, convert: (value: NonNullable<CrmOpportunityPatch[K]>) => unknown = (value) => value) => {
      const value = patch[key];
      if (value === undefined) return;
      set[column] = value === null ? null : convert(value as NonNullable<CrmOpportunityPatch[K]>);
    };
    copy('pipelineId', 'pipelineId');
    copy('stageId', 'stageId');
    copy('partyId', 'partyId');
    copy('contactName', 'contactName');
    copy('title', 'title');
    copy('valueCents', 'value', (value) => centsToDecimal(value));
    copy('expectedCloseDate', 'expectedCloseDate');
    copy('salespersonId', 'salespersonId');
    copy('ownerId', 'ownerId');
    copy('status', 'status');
    copy('lostReason', 'lostReason');
    copy('quoteId', 'quoteId');
    copy('position', 'position');
    copy('notes', 'notes');
    copy('wonAt', 'wonAt', (value) => new Date(value));
    copy('lostAt', 'lostAt', (value) => new Date(value));
    if (patch.deleted) set.deletedAt = sql`pg_catalog.now()`;
    const [row] = await guard(tx.update(crmOpportunities).set(set).where(opportunityById(scope, id)).returning());
    if (!row) throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
    return opportunityFromRow(row);
  }

  async stageMembers(tx: DatabaseTransaction, scope: CrmScope, stageId: string): Promise<CrmPosition[]> {
    return tx.select({ id: crmOpportunities.id, position: crmOpportunities.position }).from(crmOpportunities)
      .where(and(eq(crmOpportunities.tenantId, scope.tenantId), eq(crmOpportunities.companyId, scope.companyId), eq(crmOpportunities.stageId, stageId), isNull(crmOpportunities.deletedAt)))
      .orderBy(asc(crmOpportunities.position), asc(crmOpportunities.createdAt), asc(crmOpportunities.id));
  }

  async setPositions(tx: DatabaseTransaction, scope: CrmScope, changes: readonly CrmPosition[], actorId: string): Promise<void> {
    for (const change of changes) {
      await tx.update(crmOpportunities).set({ position: change.position, updatedAt: sql`pg_catalog.now()`, updatedBy: actorId })
        .where(opportunityById(scope, change.id));
    }
  }

  async insertHistory(tx: DatabaseTransaction, scope: CrmScope, entry: NewCrmHistoryEntry, actorId: string): Promise<void> {
    await guard(tx.insert(crmStageHistory).values({
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      opportunityId: entry.opportunityId,
      fromStageId: entry.fromStageId ?? null,
      toStageId: entry.toStageId,
      fromStatus: entry.fromStatus ?? null,
      toStatus: entry.toStatus,
      reason: entry.reason ?? null,
      // Hora do relógio: criação e movimento na mesma transação ficam em ordem.
      createdAt: sql`pg_catalog.clock_timestamp()`,
      createdBy: actorId,
    }));
  }

  async listHistory(scope: CrmScope, opportunityId: string, tx?: DatabaseTransaction): Promise<CrmStageHistoryEntry[]> {
    if (!isCrmUuid(opportunityId)) return [];
    return this.read(scope, tx, async (t) => {
      const rows = await t.select().from(crmStageHistory)
        .where(and(eq(crmStageHistory.tenantId, scope.tenantId), eq(crmStageHistory.companyId, scope.companyId), eq(crmStageHistory.opportunityId, opportunityId)))
        .orderBy(asc(crmStageHistory.createdAt), asc(crmStageHistory.id));
      return rows.map(historyFromRow);
    });
  }

}

/** Oportunidade ativa da empresa (o filtro repete o RLS: tenant e empresa sempre no WHERE). */
function opportunityById(scope: CrmScope, id: string): SQL {
  return and(
    eq(crmOpportunities.tenantId, scope.tenantId),
    eq(crmOpportunities.companyId, scope.companyId),
    eq(crmOpportunities.id, id),
    isNull(crmOpportunities.deletedAt),
  )!;
}

function stageValues(scope: CrmScope, stage: NewCrmStage, actorId: string) {
  return {
    id: stage.id,
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    pipelineId: stage.pipelineId,
    name: stage.name,
    position: stage.position,
    probabilityBp: stage.probabilityBp,
    kind: stage.kind,
    createdBy: actorId,
    updatedBy: actorId,
  };
}

/** Mesma ideia de dz23_private.search_normalize (memória): minúsculas e sem acento. */
export function normalizeCrmSearch(value: string): string {
  return normalizeSalesSearch(value);
}

export function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}
