import { sql } from 'drizzle-orm';

import { sqlStateOf } from '../engine/index.js';

import type { SQL } from 'drizzle-orm';
import type { ComparisonMode } from '../../../../shared/src/report-compare.js';
import type { DatabaseService } from '../../database/database.service.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type {
  CompanyScope, DefinitionChangeOutcome, DefinitionContentChange, DefinitionCreateOutcome, DefinitionsRepository, NewDefinition, ReportVisibility, StoredDefinition,
  StoredDefinitionVersion,
} from '../builder/definitions.repository.js';

/*
 * F6-D1 (REQ-F6-011, REQ-F6-013; ADR-0009 §2.7): a PORTA das visões salvas (`report_saved_views`) e a GRAVAÇÃO NO POSTGRES
 * das peças da D1 — visões e definições do construtor (`report_definitions` + `report_definition_versions`, migração
 * 20261221000200 da B1).
 *
 * Por que a gravação das DEFINIÇÕES mora aqui e não em `reports/builder/`: o `f6-relatorios-so-leem.test.ts` vigia
 * `reports/builder/**` ("relatório só lê", nenhuma escrita); `reports/views/` fica fora das pastas vigiadas (plano da D1:
 * "as escritas ficam em definitions.repository/views.repository, fora das pastas vigiadas"). A porta das definições
 * continua em `builder/definitions.repository.ts`; aqui só a implementação do Postgres. Só escreve nas tabelas `report_*`.
 *
 * Regras do banco que este código respeita (B1):
 * - RLS ENABLE + FORCE por `dz23.tenant_id`/`dz23.company_id`: tudo roda em `withTenantScope` da empresa da sessão; id de
 *   outra empresa não aparece (0 linhas);
 * - o `dz23_app` só tem UPDATE nas colunas liberadas — definições: name, description, dataset_key, definition, version,
 *   visibility, archived_at, updated_at, updated_by; visões: name, filters, comparison, visibility, version, archived_at,
 *   updated_at, updated_by. Nenhum UPDATE daqui toca outra coluna (prova estática em `report-views-service.test.ts`,
 *   que lê os GRANT da migração; e o privilégio por coluna no banco, em `f6-construtor.integration.test.ts`);
 * - sem DELETE (apagar = arquivar); `report_definition_versions` é só-inserção (gatilho);
 * - chave única da idempotência por (empresa, dono, chave) e nome único por dono entre as não arquivadas: a violação
 *   (`23505`) volta como resultado (`idempotency_taken`/`name_taken`), num SAVEPOINT da mesma transação (uma conexão).
 */

export type ViewTarget = { kind: 'biblioteca'; reportKey: string } | { kind: 'personalizado'; definitionId: string };

export interface StoredView {
  id: string;
  tenantId: string;
  companyId: string;
  ownerId: string;
  name: string;
  target: ViewTarget;
  /** Para a biblioteca: a consulta do relatório (sem comparação nem página); para o personalizado: `{ period? }`. */
  filters: Record<string, unknown>;
  comparison: ComparisonMode;
  visibility: ReportVisibility;
  version: number;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface NewView {
  id: string;
  ownerId: string;
  name: string;
  target: ViewTarget;
  filters: Record<string, unknown>;
  comparison: ComparisonMode;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  actorId: string;
  at: Date;
}

export interface ViewChange {
  expectedVersion: number;
  name: string;
  filters: Record<string, unknown>;
  comparison: ComparisonMode;
  visibility: ReportVisibility;
  actorId: string;
  at: Date;
}

export type ViewCreateOutcome = { kind: 'created'; view: StoredView } | { kind: 'idempotency_taken' };
export type ViewChangeOutcome = { kind: 'changed'; view: StoredView } | { kind: 'version_conflict' } | { kind: 'not_found' };

export interface ViewsRepository<Tx> {
  readonly persistent: boolean;
  transaction<T>(scope: CompanyScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  findView(tx: Tx, scope: CompanyScope, id: string): Promise<StoredView | null>;
  findViewByKey(tx: Tx, scope: CompanyScope, ownerId: string, idempotencyKey: string): Promise<StoredView | null>;
  /** As não arquivadas: as próprias + as da empresa. Ordem: nome sem maiúsculas, depois id. */
  listViews(tx: Tx, scope: CompanyScope, filter: { actorId: string }): Promise<StoredView[]>;
  createView(tx: Tx, scope: CompanyScope, input: NewView): Promise<ViewCreateOutcome>;
  changeView(tx: Tx, scope: CompanyScope, id: string, change: ViewChange): Promise<ViewChangeOutcome>;
  shareView(tx: Tx, scope: CompanyScope, id: string, input: { expectedVersion: number; actorId: string; at: Date }): Promise<ViewChangeOutcome>;
  archiveView(tx: Tx, scope: CompanyScope, id: string, input: { actorId: string; at: Date }): Promise<StoredView | null>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres (comum)
 * ---------------------------------------------------------------------------------------------- */

type Row = Record<string, unknown>;

function rowsOf(result: unknown): Row[] {
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? rows as Row[] : [];
}

/** O nome da restrição do Postgres (vem no próprio erro ou na causa, conforme a camada que embrulhou). */
function constraintOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === 'object' && current !== null; depth += 1) {
    const constraint = (current as { constraint?: unknown }).constraint;
    if (typeof constraint === 'string' && constraint !== '') return constraint;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : iso(value));
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const objectOf = (value: unknown): Record<string, unknown> => {
  const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('REPORT_STORED_JSON_NOT_OBJECT');
  return parsed as Record<string, unknown>;
};
const visibilityOf = (value: unknown): ReportVisibility => {
  if (value === 'privada' || value === 'empresa') return value;
  throw new Error('REPORT_STORED_VISIBILITY_UNKNOWN');
};
const comparisonOf = (value: unknown): ComparisonMode => {
  if (value === 'nenhuma' || value === 'periodo_anterior' || value === 'ano_anterior') return value;
  throw new Error('REPORT_STORED_COMPARISON_UNKNOWN');
};
const scoped = (alias: SQL, scope: CompanyScope): SQL => sql`${alias}.tenant_id = ${scope.tenantId} AND ${alias}.company_id = ${scope.companyId}`;

/* ------------------------------------------------------------------------------------------------
 * Definições do construtor no Postgres
 * ---------------------------------------------------------------------------------------------- */

const DEFINITION_COLUMNS = sql`d.id::text AS id, d.tenant_id, d.company_id, d.owner_id, d.name, d.description, d.dataset_key, d.definition, d.version, d.visibility,
  d.idempotency_key, d.request_fingerprint, d.archived_at, d.created_at, d.updated_at, d.created_by, d.updated_by`;

function definitionOf(row: Row): StoredDefinition {
  return {
    id: String(row.id), tenantId: String(row.tenant_id), companyId: String(row.company_id), ownerId: String(row.owner_id), name: String(row.name),
    description: textOrNull(row.description), datasetKey: String(row.dataset_key), definition: objectOf(row.definition), version: Number(row.version),
    visibility: visibilityOf(row.visibility), idempotencyKey: textOrNull(row.idempotency_key), requestFingerprint: textOrNull(row.request_fingerprint),
    archivedAt: isoOrNull(row.archived_at), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), createdBy: String(row.created_by), updatedBy: textOrNull(row.updated_by),
  };
}

async function readDefinition(tx: DatabaseTransaction, scope: CompanyScope, id: string): Promise<StoredDefinition | null> {
  const [row] = rowsOf(await tx.execute(sql`SELECT ${DEFINITION_COLUMNS} FROM public.report_definitions AS d WHERE ${scoped(sql`d`, scope)} AND d.id = ${id}::uuid`));
  return row ? definitionOf(row) : null;
}

async function insertDefinitionVersion(tx: DatabaseTransaction, scope: CompanyScope, definition: StoredDefinition, actorId: string, at: Date): Promise<void> {
  await tx.execute(sql`INSERT INTO public.report_definition_versions (tenant_id, company_id, definition_id, version, dataset_key, definition, created_at, created_by)
    VALUES (${scope.tenantId}, ${scope.companyId}, ${definition.id}::uuid, ${definition.version}, ${definition.datasetKey}, ${JSON.stringify(definition.definition)}::jsonb,
      ${at.toISOString()}::timestamptz, ${actorId})`);
}

/** Depois de um UPDATE que não pegou linha: sumiu/arquivou (não encontrado) ou mudou a versão (conflito). */
async function missedDefinition(tx: DatabaseTransaction, scope: CompanyScope, id: string): Promise<DefinitionChangeOutcome> {
  const current = await readDefinition(tx, scope, id);
  return !current || current.archivedAt !== null ? { kind: 'not_found' } : { kind: 'version_conflict' };
}

export function postgresDefinitionsRepository(database: Pick<DatabaseService, 'withTenantScope'>): DefinitionsRepository<DatabaseTransaction> {
  return {
    persistent: true,
    transaction: (scope, work) => database.withTenantScope(scope, work),

    findDefinition: (tx, scope, id) => readDefinition(tx, scope, id),

    async findDefinitionByKey(tx, scope, ownerId, idempotencyKey) {
      const [row] = rowsOf(await tx.execute(sql`SELECT ${DEFINITION_COLUMNS} FROM public.report_definitions AS d
        WHERE ${scoped(sql`d`, scope)} AND d.owner_id = ${ownerId} AND d.idempotency_key = ${idempotencyKey}`));
      return row ? definitionOf(row) : null;
    },

    async listDefinitions(tx, scope, filter) {
      const visible = filter.includeOthersPrivate ? sql`TRUE` : sql`(d.owner_id = ${filter.actorId} OR d.visibility = 'empresa')`;
      const rows = rowsOf(await tx.execute(sql`SELECT ${DEFINITION_COLUMNS} FROM public.report_definitions AS d
        WHERE ${scoped(sql`d`, scope)} AND d.archived_at IS NULL AND ${visible} ORDER BY pg_catalog.lower(d.name), d.id`));
      return rows.map(definitionOf);
    },

    async createDefinition(tx, scope, input: NewDefinition): Promise<DefinitionCreateOutcome> {
      try {
        return await tx.transaction(async (savepoint) => {
          const at = input.at.toISOString();
          const [row] = rowsOf(await savepoint.execute(sql`INSERT INTO public.report_definitions AS d
              (id, tenant_id, company_id, owner_id, name, description, dataset_key, definition, version, visibility, idempotency_key, request_fingerprint,
               created_at, updated_at, created_by)
            VALUES (${input.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${input.ownerId}, ${input.name}, ${input.description}, ${input.datasetKey},
              ${JSON.stringify(input.definition)}::jsonb, 1, 'privada', ${input.idempotencyKey}, ${input.requestFingerprint}, ${at}::timestamptz, ${at}::timestamptz, ${input.actorId})
            RETURNING ${DEFINITION_COLUMNS}`));
          if (!row) throw new Error('REPORT_DEFINITION_INSERT_RETURNED_NOTHING');
          const created = definitionOf(row);
          // A versão 1 na MESMA transação: exportação e agendamento apontam para a versão (B1).
          await insertDefinitionVersion(savepoint, scope, created, input.actorId, input.at);
          return { kind: 'created' as const, definition: created };
        });
      } catch (error) {
        if (sqlStateOf(error) === '23505') {
          const constraint = constraintOf(error);
          if (constraint === 'report_definitions_idempotency_key') return { kind: 'idempotency_taken' };
          if (constraint === 'report_definitions_owner_name_key') return { kind: 'name_taken' };
        }
        throw error;
      }
    },

    async changeDefinition(tx, scope, id, change: DefinitionContentChange): Promise<DefinitionChangeOutcome> {
      try {
        return await tx.transaction(async (savepoint) => {
          const at = change.at.toISOString();
          const [row] = rowsOf(await savepoint.execute(sql`UPDATE public.report_definitions AS d
            SET name = ${change.name}, description = ${change.description}, dataset_key = ${change.datasetKey}, definition = ${JSON.stringify(change.definition)}::jsonb,
                version = d.version + 1, visibility = ${change.visibility}, updated_at = ${at}::timestamptz, updated_by = ${change.actorId}
            WHERE ${scoped(sql`d`, scope)} AND d.id = ${id}::uuid AND d.version = ${change.expectedVersion} AND d.archived_at IS NULL
            RETURNING ${DEFINITION_COLUMNS}`));
          if (!row) return missedDefinition(savepoint, scope, id);
          const changed = definitionOf(row);
          await insertDefinitionVersion(savepoint, scope, changed, change.actorId, change.at);
          return { kind: 'changed' as const, definition: changed };
        });
      } catch (error) {
        if (sqlStateOf(error) === '23505' && constraintOf(error) === 'report_definitions_owner_name_key') return { kind: 'name_taken' };
        throw error;
      }
    },

    async shareDefinition(tx, scope, id, input) {
      const [row] = rowsOf(await tx.execute(sql`UPDATE public.report_definitions AS d
        SET visibility = 'empresa', updated_at = ${input.at.toISOString()}::timestamptz, updated_by = ${input.actorId}
        WHERE ${scoped(sql`d`, scope)} AND d.id = ${id}::uuid AND d.version = ${input.expectedVersion} AND d.archived_at IS NULL
        RETURNING ${DEFINITION_COLUMNS}`));
      return row ? { kind: 'changed', definition: definitionOf(row) } : missedDefinition(tx, scope, id);
    },

    async archiveDefinition(tx, scope, id, input) {
      const at = input.at.toISOString();
      const [row] = rowsOf(await tx.execute(sql`UPDATE public.report_definitions AS d
        SET archived_at = ${at}::timestamptz, updated_at = ${at}::timestamptz, updated_by = ${input.actorId}
        WHERE ${scoped(sql`d`, scope)} AND d.id = ${id}::uuid AND d.archived_at IS NULL
        RETURNING ${DEFINITION_COLUMNS}`));
      return row ? definitionOf(row) : readDefinition(tx, scope, id);
    },

    async definitionVersions(tx, scope, id): Promise<StoredDefinitionVersion[]> {
      const rows = rowsOf(await tx.execute(sql`SELECT v.definition_id::text AS definition_id, v.version, v.dataset_key, v.definition, v.created_at, v.created_by
        FROM public.report_definition_versions AS v WHERE ${scoped(sql`v`, scope)} AND v.definition_id = ${id}::uuid ORDER BY v.version, v.id`));
      return rows.map((row) => ({
        definitionId: String(row.definition_id), version: Number(row.version), datasetKey: String(row.dataset_key), definition: objectOf(row.definition),
        createdAt: iso(row.created_at), createdBy: String(row.created_by),
      }));
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Visões salvas no Postgres
 * ---------------------------------------------------------------------------------------------- */

const VIEW_COLUMNS = sql`v.id::text AS id, v.tenant_id, v.company_id, v.owner_id, v.name, v.target_kind, v.report_key, v.definition_id::text AS definition_id, v.filters,
  v.comparison, v.visibility, v.version, v.idempotency_key, v.request_fingerprint, v.archived_at, v.created_at, v.updated_at, v.created_by, v.updated_by`;

function viewOf(row: Row): StoredView {
  const target: ViewTarget = row.target_kind === 'biblioteca'
    ? { kind: 'biblioteca', reportKey: String(row.report_key) }
    : { kind: 'personalizado', definitionId: String(row.definition_id) };
  return {
    id: String(row.id), tenantId: String(row.tenant_id), companyId: String(row.company_id), ownerId: String(row.owner_id), name: String(row.name), target,
    filters: objectOf(row.filters), comparison: comparisonOf(row.comparison), visibility: visibilityOf(row.visibility), version: Number(row.version),
    idempotencyKey: textOrNull(row.idempotency_key), requestFingerprint: textOrNull(row.request_fingerprint), archivedAt: isoOrNull(row.archived_at),
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), createdBy: String(row.created_by), updatedBy: textOrNull(row.updated_by),
  };
}

async function readView(tx: DatabaseTransaction, scope: CompanyScope, id: string): Promise<StoredView | null> {
  const [row] = rowsOf(await tx.execute(sql`SELECT ${VIEW_COLUMNS} FROM public.report_saved_views AS v WHERE ${scoped(sql`v`, scope)} AND v.id = ${id}::uuid`));
  return row ? viewOf(row) : null;
}

async function missedView(tx: DatabaseTransaction, scope: CompanyScope, id: string): Promise<ViewChangeOutcome> {
  const current = await readView(tx, scope, id);
  return !current || current.archivedAt !== null ? { kind: 'not_found' } : { kind: 'version_conflict' };
}

export function postgresViewsRepository(database: Pick<DatabaseService, 'withTenantScope'>): ViewsRepository<DatabaseTransaction> {
  return {
    persistent: true,
    transaction: (scope, work) => database.withTenantScope(scope, work),

    findView: (tx, scope, id) => readView(tx, scope, id),

    async findViewByKey(tx, scope, ownerId, idempotencyKey) {
      const [row] = rowsOf(await tx.execute(sql`SELECT ${VIEW_COLUMNS} FROM public.report_saved_views AS v
        WHERE ${scoped(sql`v`, scope)} AND v.owner_id = ${ownerId} AND v.idempotency_key = ${idempotencyKey}`));
      return row ? viewOf(row) : null;
    },

    async listViews(tx, scope, filter) {
      const rows = rowsOf(await tx.execute(sql`SELECT ${VIEW_COLUMNS} FROM public.report_saved_views AS v
        WHERE ${scoped(sql`v`, scope)} AND v.archived_at IS NULL AND (v.owner_id = ${filter.actorId} OR v.visibility = 'empresa')
        ORDER BY pg_catalog.lower(v.name), v.id`));
      return rows.map(viewOf);
    },

    async createView(tx, scope, input) {
      try {
        return await tx.transaction(async (savepoint) => {
          const at = input.at.toISOString();
          const reportKey = input.target.kind === 'biblioteca' ? input.target.reportKey : null;
          const definitionId = input.target.kind === 'personalizado' ? input.target.definitionId : null;
          const [row] = rowsOf(await savepoint.execute(sql`INSERT INTO public.report_saved_views AS v
              (id, tenant_id, company_id, owner_id, name, target_kind, report_key, definition_id, filters, comparison, visibility, version, idempotency_key,
               request_fingerprint, created_at, updated_at, created_by)
            VALUES (${input.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${input.ownerId}, ${input.name}, ${input.target.kind}, ${reportKey}, ${definitionId}::uuid,
              ${JSON.stringify(input.filters)}::jsonb, ${input.comparison}, 'privada', 1, ${input.idempotencyKey}, ${input.requestFingerprint}, ${at}::timestamptz,
              ${at}::timestamptz, ${input.actorId})
            RETURNING ${VIEW_COLUMNS}`));
          if (!row) throw new Error('REPORT_VIEW_INSERT_RETURNED_NOTHING');
          return { kind: 'created' as const, view: viewOf(row) };
        });
      } catch (error) {
        if (sqlStateOf(error) === '23505' && constraintOf(error) === 'report_saved_views_idempotency_key') return { kind: 'idempotency_taken' };
        throw error;
      }
    },

    async changeView(tx, scope, id, change) {
      const [row] = rowsOf(await tx.execute(sql`UPDATE public.report_saved_views AS v
        SET name = ${change.name}, filters = ${JSON.stringify(change.filters)}::jsonb, comparison = ${change.comparison}, visibility = ${change.visibility},
            version = v.version + 1, updated_at = ${change.at.toISOString()}::timestamptz, updated_by = ${change.actorId}
        WHERE ${scoped(sql`v`, scope)} AND v.id = ${id}::uuid AND v.version = ${change.expectedVersion} AND v.archived_at IS NULL
        RETURNING ${VIEW_COLUMNS}`));
      return row ? { kind: 'changed', view: viewOf(row) } : missedView(tx, scope, id);
    },

    async shareView(tx, scope, id, input) {
      const [row] = rowsOf(await tx.execute(sql`UPDATE public.report_saved_views AS v
        SET visibility = 'empresa', updated_at = ${input.at.toISOString()}::timestamptz, updated_by = ${input.actorId}
        WHERE ${scoped(sql`v`, scope)} AND v.id = ${id}::uuid AND v.version = ${input.expectedVersion} AND v.archived_at IS NULL
        RETURNING ${VIEW_COLUMNS}`));
      return row ? { kind: 'changed', view: viewOf(row) } : missedView(tx, scope, id);
    },

    async archiveView(tx, scope, id, input) {
      const at = input.at.toISOString();
      const [row] = rowsOf(await tx.execute(sql`UPDATE public.report_saved_views AS v
        SET archived_at = ${at}::timestamptz, updated_at = ${at}::timestamptz, updated_by = ${input.actorId}
        WHERE ${scoped(sql`v`, scope)} AND v.id = ${id}::uuid AND v.archived_at IS NULL
        RETURNING ${VIEW_COLUMNS}`));
      return row ? viewOf(row) : readView(tx, scope, id);
    },
  };
}
