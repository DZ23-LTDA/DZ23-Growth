import { sql } from 'drizzle-orm';

import { recordAuditInForeignTransaction } from '../../audit-trail/audit-writer.js';
import { parseExportAccessScope } from './access-scope.js';

import type { AuditEvent, AuditRequest, AuditSink } from '../../audit-trail/audit-trail.service.js';
import type { DatabaseService } from '../../database/database.service.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { ExportAccessScope } from './access-scope.js';

/**
 * F6-D2 (REQ-F6-016, REQ-F6-037; ADR-0009 §2.8): o repositório dos pedidos de exportação (`report_exports`, B1 + a coluna
 * `filters` da 20261222000400).
 *
 * Toda leitura e escrita roda na transação da empresa (`withTenantScope`: RLS por `dz23.tenant_id` e `dz23.company_id`)
 * e ainda filtra por inquilino e empresa no SQL. O dz23_app só tem `SELECT`, `INSERT` e `UPDATE` nas colunas de estado
 * (B1): nunca troca dono, fonte, filtros nem chave de idempotência, e nunca apaga (vencer = `expirado`).
 *
 * A rotina pega UM pedido por transação com `FOR UPDATE SKIP LOCKED` e o passa a `gerando`: duas instâncias do worker
 * nunca pegam o mesmo; um `gerando` parado há mais de 15 min (processo caiu) volta a ser pego. Cada vez conta em `attempts`
 * (20261222000700), para o pedido que nunca termina parar de voltar.
 */

/** Nome da empresa para o cabeçalho do PDF (E2), na transação de leitura do relatório (nenhuma conexão nova). */
export async function postgresExportCompanyName(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }): Promise<string | null> {
  const rows = (await tx.execute(sql`SELECT name FROM public.companies WHERE tenant_id = ${scope.tenantId} AND id::text = ${scope.companyId} LIMIT 1`)).rows as Array<{ name: string }>;
  return rows[0]?.name ?? null;
}

export type ExportStatus = 'pendente' | 'gerando' | 'pronto' | 'falhou' | 'expirado';
export type ExportSourceKind = 'biblioteca' | 'personalizado';
export type ExportScope = { tenantId: string; companyId: string };

export interface ReportExportRow {
  id: string;
  tenantId: string;
  companyId: string;
  requestedBy: string;
  sourceKind: ExportSourceKind;
  reportKey: string | null;
  definitionId: string | null;
  definitionVersion: number | null;
  /** Filtros normalizados (período já resolvido em datas); `null` só em pedido gravado antes da 20261222000400. */
  filters: Record<string, unknown> | null;
  filtersHash: string;
  format: string;
  status: ExportStatus;
  rowCount: number | null;
  byteSize: number | null;
  sha256: string | null;
  storageKey: string | null;
  expiresAt: string | null;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  errorCode: string | null;
  finishedAt: string | null;
  /** O recorte de acesso com que o arquivo foi gerado (20261222000700); `null` sem arquivo ou em arquivo anterior. */
  accessScope: ExportAccessScope | null;
  /** Quantas vezes a rotina pegou o pedido. */
  attempts: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface ReadyValues {
  rowCount: number;
  byteSize: number;
  sha256: string;
  storageKey: string;
  expiresAt: string;
  finishedAt: string;
  accessScope: ExportAccessScope;
  actor: string;
}

/** Papel e unidades de uma pessoa na empresa (vínculo ATIVO), para reconferir o acesso de quem pediu. */
export interface RequesterMembership {
  companyRole: string | null;
  tenantRole: string | null;
  businessUnitIds: string[];
}

export interface ReportExportRepository<Tx> {
  /** `false` = já existe pedido com a mesma chave de idempotência dessa pessoa (corrida). */
  insert(tx: Tx, row: ReportExportRow): Promise<boolean>;
  findByIdempotency(tx: Tx, scope: ExportScope, requestedBy: string, key: string): Promise<ReportExportRow | null>;
  get(tx: Tx, scope: ExportScope, id: string): Promise<ReportExportRow | null>;
  /** Mais novos primeiro (`created_at DESC, id DESC`); `requestedBy` ausente = todas da empresa. */
  list(tx: Tx, scope: ExportScope, filter: { requestedBy?: string; limit: number }): Promise<ReportExportRow[]>;
  /** Pega o próximo pendente (ou `gerando` parado desde antes de `staleBefore`) e o marca `gerando`, contando a tentativa. */
  claimNext(tx: Tx, scope: ExportScope, input: { now: Date; staleBefore: Date; actor: string }): Promise<ReportExportRow | null>;
  markReady(tx: Tx, scope: ExportScope, id: string, values: ReadyValues): Promise<boolean>;
  markFailed(tx: Tx, scope: ExportScope, id: string, values: { errorCode: string; finishedAt: string; actor: string }): Promise<boolean>;
  /** O próximo pronto vencido (trava a linha; outro worker pula). */
  nextExpired(tx: Tx, scope: ExportScope, now: Date): Promise<ReportExportRow | null>;
  markExpired(tx: Tx, scope: ExportScope, id: string, values: { at: string; actor: string }): Promise<boolean>;
  requesterMembership(tx: Tx, scope: ExportScope, userId: string): Promise<RequesterMembership | null>;
}

export interface ReportExportBackend<Tx> {
  readonly repository: ReportExportRepository<Tx>;
  /** Uma transação na empresa (Postgres: `withTenantScope`; memória: tudo ou nada). */
  transaction<T>(scope: ExportScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Grava o evento da trilha NA MESMA transação da escrita. */
  recordAudit(sink: AuditSink, request: AuditRequest, event: AuditEvent, tx: Tx): Promise<void>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const COLUMNS = sql.raw(`id::text AS id, tenant_id, company_id, requested_by, source_kind, report_key, definition_id::text AS definition_id,
  definition_version, filters, filters_hash, format, status, row_count, byte_size::text AS byte_size, sha256, storage_key, expires_at, idempotency_key,
  request_fingerprint, error_code, finished_at, access_scope, attempts, created_at, updated_at, created_by, updated_by`);

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const iso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const integer = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

function toRow(raw: Record<string, unknown>): ReportExportRow {
  const filters = raw.filters;
  return {
    id: String(raw.id),
    tenantId: String(raw.tenant_id),
    companyId: String(raw.company_id),
    requestedBy: String(raw.requested_by),
    sourceKind: raw.source_kind === 'personalizado' ? 'personalizado' : 'biblioteca',
    reportKey: text(raw.report_key),
    definitionId: text(raw.definition_id),
    definitionVersion: integer(raw.definition_version),
    filters: typeof filters === 'object' && filters !== null && !Array.isArray(filters) ? (filters as Record<string, unknown>) : null,
    filtersHash: String(raw.filters_hash),
    format: String(raw.format),
    status: String(raw.status) as ExportStatus,
    rowCount: integer(raw.row_count),
    byteSize: integer(raw.byte_size),
    sha256: text(raw.sha256),
    storageKey: text(raw.storage_key),
    expiresAt: iso(raw.expires_at),
    idempotencyKey: text(raw.idempotency_key),
    requestFingerprint: text(raw.request_fingerprint),
    errorCode: text(raw.error_code),
    finishedAt: iso(raw.finished_at),
    accessScope: parseExportAccessScope(raw.access_scope),
    attempts: integer(raw.attempts) ?? 0,
    createdAt: iso(raw.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(raw.updated_at) ?? new Date(0).toISOString(),
    createdBy: String(raw.created_by),
    updatedBy: text(raw.updated_by),
  };
}

const first = (result: unknown): ReportExportRow | null => {
  const row = rowsOf(result)[0];
  return row ? toRow(row) : null;
};

/** Repositório Postgres (papel dz23_app; a transação já vem com o escopo da empresa). */
export class PostgresReportExportRepository implements ReportExportRepository<DatabaseTransaction> {
  async insert(tx: DatabaseTransaction, row: ReportExportRow): Promise<boolean> {
    const result = await tx.execute(sql`
      INSERT INTO public.report_exports (id, tenant_id, company_id, requested_by, source_kind, report_key, definition_id, definition_version, filters,
        filters_hash, format, status, row_count, byte_size, sha256, storage_key, expires_at, idempotency_key, request_fingerprint, error_code, finished_at,
        access_scope, attempts, created_at, updated_at, created_by, updated_by)
      VALUES (${row.id}::uuid, ${row.tenantId}, ${row.companyId}, ${row.requestedBy}, ${row.sourceKind}, ${row.reportKey}, ${row.definitionId}::uuid,
        ${row.definitionVersion}, ${row.filters === null ? null : JSON.stringify(row.filters)}::jsonb, ${row.filtersHash}, ${row.format}, ${row.status},
        ${row.rowCount}, ${row.byteSize}, ${row.sha256}, ${row.storageKey}, ${row.expiresAt}::timestamptz, ${row.idempotencyKey}, ${row.requestFingerprint},
        ${row.errorCode}, ${row.finishedAt}::timestamptz, ${row.accessScope === null ? null : JSON.stringify(row.accessScope)}::jsonb, ${row.attempts}, ${row.createdAt}::timestamptz, ${row.updatedAt}::timestamptz, ${row.createdBy}, ${row.updatedBy})
      ON CONFLICT ON CONSTRAINT report_exports_idempotency_key DO NOTHING
      RETURNING id::text AS id
    `);
    return rowsOf(result).length === 1;
  }

  async findByIdempotency(tx: DatabaseTransaction, scope: ExportScope, requestedBy: string, key: string): Promise<ReportExportRow | null> {
    return first(await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.report_exports
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND requested_by = ${requestedBy} AND idempotency_key = ${key}
    `));
  }

  async get(tx: DatabaseTransaction, scope: ExportScope, id: string): Promise<ReportExportRow | null> {
    return first(await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.report_exports
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
    `));
  }

  async list(tx: DatabaseTransaction, scope: ExportScope, filter: { requestedBy?: string; limit: number }): Promise<ReportExportRow[]> {
    const own = filter.requestedBy === undefined ? sql`` : sql`AND requested_by = ${filter.requestedBy}`;
    const result = await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.report_exports
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} ${own}
       ORDER BY created_at DESC, id DESC
       LIMIT ${filter.limit}
    `);
    return rowsOf(result).map(toRow);
  }

  async claimNext(tx: DatabaseTransaction, scope: ExportScope, input: { now: Date; staleBefore: Date; actor: string }): Promise<ReportExportRow | null> {
    return first(await tx.execute(sql`
      UPDATE public.report_exports
         SET status = 'gerando', attempts = attempts + 1, updated_at = ${input.now.toISOString()}::timestamptz, updated_by = ${input.actor}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
         AND id = (
           SELECT id FROM public.report_exports
            WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
              AND (status = 'pendente' OR (status = 'gerando' AND updated_at < ${input.staleBefore.toISOString()}::timestamptz))
            ORDER BY created_at, id
            LIMIT 1
            FOR UPDATE SKIP LOCKED)
      RETURNING ${COLUMNS}
    `));
  }

  async markReady(tx: DatabaseTransaction, scope: ExportScope, id: string, values: ReadyValues): Promise<boolean> {
    const result = await tx.execute(sql`
      UPDATE public.report_exports
         SET status = 'pronto', row_count = ${values.rowCount}, byte_size = ${values.byteSize}, sha256 = ${values.sha256}, storage_key = ${values.storageKey},
             expires_at = ${values.expiresAt}::timestamptz, finished_at = ${values.finishedAt}::timestamptz, error_code = NULL,
             access_scope = ${JSON.stringify(values.accessScope)}::jsonb, updated_at = ${values.finishedAt}::timestamptz, updated_by = ${values.actor}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'gerando'
      RETURNING id::text AS id
    `);
    return rowsOf(result).length === 1;
  }

  async markFailed(tx: DatabaseTransaction, scope: ExportScope, id: string, values: { errorCode: string; finishedAt: string; actor: string }): Promise<boolean> {
    const result = await tx.execute(sql`
      UPDATE public.report_exports
         SET status = 'falhou', error_code = ${values.errorCode}, finished_at = ${values.finishedAt}::timestamptz,
             updated_at = ${values.finishedAt}::timestamptz, updated_by = ${values.actor}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'gerando'
      RETURNING id::text AS id
    `);
    return rowsOf(result).length === 1;
  }

  async nextExpired(tx: DatabaseTransaction, scope: ExportScope, now: Date): Promise<ReportExportRow | null> {
    return first(await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.report_exports
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND status = 'pronto' AND expires_at <= ${now.toISOString()}::timestamptz
       ORDER BY expires_at, id
       LIMIT 1
       FOR UPDATE SKIP LOCKED
    `));
  }

  async markExpired(tx: DatabaseTransaction, scope: ExportScope, id: string, values: { at: string; actor: string }): Promise<boolean> {
    const result = await tx.execute(sql`
      UPDATE public.report_exports
         SET status = 'expirado', updated_at = ${values.at}::timestamptz, updated_by = ${values.actor}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'pronto'
      RETURNING id::text AS id
    `);
    return rowsOf(result).length === 1;
  }

  async requesterMembership(tx: DatabaseTransaction, scope: ExportScope, userId: string): Promise<RequesterMembership | null> {
    // Mesma leitura do contexto de acesso da sessão (vínculo ATIVO com a empresa, papel ativo no inquilino e unidades
    // ATIVAS); dono/administrador do inquilino sem vínculo com a empresa vale pelo papel do inquilino.
    const result = await tx.execute(sql`
      SELECT cm.role AS company_role,
             (SELECT tm.role FROM public.tenant_memberships AS tm
               WHERE tm.tenant_id = cm.tenant_id AND tm.user_id = cm.user_id AND tm.status = 'active' ORDER BY tm.role LIMIT 1) AS tenant_role,
             COALESCE((SELECT pg_catalog.string_agg(bum.business_unit_id::text, ',' ORDER BY bum.business_unit_id::text) FROM public.business_unit_memberships AS bum
                        WHERE bum.tenant_id = cm.tenant_id AND bum.company_id = cm.company_id AND bum.user_id = cm.user_id AND bum.status = 'ACTIVE'), '') AS unit_ids
        FROM public.company_memberships AS cm
       WHERE cm.tenant_id = ${scope.tenantId} AND cm.company_id = ${scope.companyId} AND cm.user_id = ${userId} AND cm.status = 'active'
      UNION ALL
      SELECT NULL AS company_role, tm.role AS tenant_role, '' AS unit_ids
        FROM public.tenant_memberships AS tm
       WHERE tm.tenant_id = ${scope.tenantId} AND tm.user_id = ${userId} AND tm.status = 'active' AND tm.role IN ('tenant_owner', 'tenant_admin')
         AND NOT EXISTS (SELECT 1 FROM public.company_memberships AS other
                          WHERE other.tenant_id = tm.tenant_id AND other.company_id = ${scope.companyId} AND other.user_id = tm.user_id AND other.status = 'active')
       ORDER BY 1 NULLS LAST
       LIMIT 1
    `);
    const row = rowsOf(result)[0];
    if (!row) return null;
    return {
      companyRole: text(row.company_role),
      tenantRole: text(row.tenant_role),
      businessUnitIds: String(row.unit_ids ?? '').split(',').filter((id) => id !== ''),
    };
  }
}

/** Postgres: transação da empresa (`withTenantScope`) e trilha gravada nela (`recordAuditInForeignTransaction`). */
export function postgresReportExportBackend(database: Pick<DatabaseService, 'withTenantScope'>): ReportExportBackend<DatabaseTransaction> {
  return {
    repository: new PostgresReportExportRepository(),
    transaction: (scope, work) => database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, work),
    recordAudit: (sink, request, event, tx) => recordAuditInForeignTransaction(sink, request, event, tx),
  };
}
