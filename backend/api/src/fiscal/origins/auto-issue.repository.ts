/**
 * F4-H2: armazenamento da emissão automática (migração 20261210001360_f4_emissao_automatica.sql) — Postgres (dz23_app no
 * escopo da empresa, RLS forçada) e memória (testes e app de teste).
 *
 *   public.fiscal_auto_issue_settings              um por estabelecimento; desligado sem linha; o gatilho do banco confere a
 *                                                  autorização (vigente, mesmo estabelecimento e escopo) ao ligar
 *   public.fiscal_standing_approvals               SÓ-INSERÇÃO: escopo, texto mostrado, hash, quem, quando
 *   public.fiscal_standing_approval_revocations    SÓ-INSERÇÃO: a revogação (desligada / escopo alterado)
 *   public.fiscal_auto_issue_pendings              pendências; só "aberta → resolvida" muda
 *   public.accounting_event_cursors                cursor `fiscal` (ADR-0003; só anda para a frente)
 *   public.accounting_events / fin_documents       só leitura
 */

import { sql } from 'drizzle-orm';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { readAccountingEventWatermark } from '../../accounting-events/event-cursor.js';
import { lockSaleNote } from '../issuance/sale-mark.js';
import { AUTO_ISSUE_CONSUMER, AUTO_ISSUE_EVENT_TYPES, AUTO_ISSUE_REVIEW_EVENT_TYPES } from './auto-issue.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type {
  AutoIssueCursorConsumer,
  AutoIssueEvent,
  AutoIssueModel,
  AutoIssuePendingRow,
  AutoIssuePendingStatus,
  AutoIssueReviewEvent,
  AutoIssueRevokeReason,
  AutoIssueSettingsRow,
  AutoIssueTrigger,
  AutoIssueWatermark,
  FinanceDocumentOrigin,
  NewAutoIssuePending,
  StandingApprovalRow,
} from './auto-issue.types.js';

export type NewStandingApproval = Omit<StandingApprovalRow, 'approvedAt' | 'revokedAt' | 'revokedBy' | 'revokeReason'>;
export type SettingsWrite = Omit<AutoIssueSettingsRow, 'rowVersion' | 'updatedAt'>;
export type PendingFilter = { status?: AutoIssuePendingStatus; establishmentId?: string; limit: number };

export interface AutoIssueRepository<Tx = unknown> {
  findSettings(tx: Tx, scope: FiscalScope, establishmentId: string, options?: { lock?: boolean }): Promise<AutoIssueSettingsRow | null>;
  listEnabledSettings(tx: Tx, scope: FiscalScope): Promise<AutoIssueSettingsRow[]>;
  /** Grava com a versão esperada (`null` = linha nova); `null` de volta = outra gravação venceu. */
  saveSettings(tx: Tx, scope: FiscalScope, row: SettingsWrite, expectedVersion: number | null): Promise<AutoIssueSettingsRow | null>;
  findApproval(tx: Tx, scope: FiscalScope, id: string): Promise<StandingApprovalRow | null>;
  /** Todas as autorizações da empresa, vigentes ou não, da mais antiga para a mais nova. */
  listApprovals(tx: Tx, scope: FiscalScope): Promise<StandingApprovalRow[]>;
  /** `null` = a autorização com este id já existe (o mesmo pedido em paralelo venceu): quem chama relê e trata como repetição. */
  insertApproval(tx: Tx, scope: FiscalScope, row: NewStandingApproval): Promise<StandingApprovalRow | null>;
  revokeApproval(tx: Tx, scope: FiscalScope, input: { approvalId: string; revokedBy: string; reason: AutoIssueRevokeReason }): Promise<void>;
  /**
   * `false` quando a pendência deste evento e chave já existe (uma por evento e grupo), ou quando a venda dela está marcada como sem nota
   * pelo DZ23 (PEND-393): "nota não emitida" não se aplica. Espera na fila da venda quem estiver marcando; o aviso de estorno não depende da marca.
   */
  insertPending(tx: Tx, scope: FiscalScope, row: NewAutoIssuePending): Promise<boolean>;
  listPendings(tx: Tx, scope: FiscalScope, filter: PendingFilter): Promise<AutoIssuePendingRow[]>;
  /** FIX-O9 (item 8): total com os mesmos filtros da lista (sem o limite). */
  countPendings(tx: Tx, scope: FiscalScope, filter: Omit<PendingFilter, 'limit'>): Promise<number>;
  countOpenPendings(tx: Tx, scope: FiscalScope, establishmentId: string): Promise<number>;
  /** PEND-287: quando foi gravado o evento mais antigo que a emissão ligada ainda não leu, se é anterior a `before`; `null` = em dia. */
  delayedSince(tx: Tx, scope: FiscalScope, before: Date): Promise<string | null>;
  findPending(tx: Tx, scope: FiscalScope, id: string, options?: { lock?: boolean }): Promise<AutoIssuePendingRow | null>;
  resolvePending(tx: Tx, scope: FiscalScope, id: string, input: { resolution: string; resolvedBy: string }): Promise<AutoIssuePendingRow | null>;
  /** Último `seq` consumido (cria o cursor em 0 na primeira vez). Concorrência: `advanceCursor` compara e troca. */
  readCursor(tx: Tx, scope: FiscalScope, consumer?: AutoIssueCursorConsumer): Promise<string>;
  /** Anda o cursor de `from` para `to` (só para a frente); `false` = outro consumidor andou antes. */
  advanceCursor(tx: Tx, scope: FiscalScope, from: string, to: string, consumer?: AutoIssueCursorConsumer): Promise<boolean>;
  /**
   * Eventos do consumidor depois de `afterSeq` e até `upToSeq` (limite seguro), em ordem de `seq`, PARANDO antes do primeiro que não
   * foi gravado antes de `recordedBefore`: `recorded_at` é o início da transação e não segue o `seq`, então saltar esse evento e
   * devolver os seguintes levaria o cursor a passar dele.
   */
  listEvents(tx: Tx, scope: FiscalScope, filter: { afterSeq: string; upToSeq: string; limit: number; recordedBefore: Date }): Promise<AutoIssueEvent[]>;
  /** Conferência: recebimentos e vendas confirmadas depois de `afterSeq` e até `upToSeq`, gravados a partir de `recordedFrom`, em ordem de `seq`. */
  listReviewEvents(tx: Tx, scope: FiscalScope, filter: { afterSeq: string; upToSeq: string; limit: number; recordedFrom: string }): Promise<AutoIssueReviewEvent[]>;
  /** Já existe pendência "nota não emitida" desta operação (aberta ou resolvida)? */
  hasOriginPending(tx: Tx, scope: FiscalScope, origin: { kind: string; id: string }): Promise<boolean>;
  /** PEND-226: a pessoa marcou que esta venda não terá nota pelo DZ23 (nota por outro sistema ou dispensada) e a marcação está valendo? */
  saleMarkedWithoutNote(tx: Tx, scope: FiscalScope, salesDocumentId: string): Promise<boolean>;
  /** O maior `seq` da empresa depois de `afterSeq` (qualquer tipo), parando antes do primeiro que não foi gravado antes de `recordedBefore`; ou `null`. */
  lastEventSeq(tx: Tx, scope: FiscalScope, filter: { afterSeq: string; recordedBefore: Date }): Promise<string | null>;
  financeDocument(tx: Tx, scope: FiscalScope, id: string): Promise<FinanceDocumentOrigin | null>;
}

export interface AutoIssueBackend<Tx = unknown> {
  repository: AutoIssueRepository<Tx>;
  transaction<T>(scope: FiscalScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** FIX-O16 (M-3): a leitura do limite seguro do cursor (ver `AutoIssueWatermark`); abre as próprias transações curtas. */
  eventWatermark(scope: FiscalScope, cursor: string): Promise<AutoIssueWatermark>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const PENDING_ID_INFO = 'dz23:f4:auto-issue-pending:v1';

export function autoIssuePendingId(scope: FiscalScope, eventId: string, dedupeKey: string): string {
  return deterministicUuid(PENDING_ID_INFO, [scope.tenantId, scope.companyId, eventId.toLowerCase(), dedupeKey]);
}

const seqText = (value: unknown) => String(value ?? '0');
const iso = (value: Date | string | null) => (value === null ? null : (value instanceof Date ? value : new Date(value)).toISOString());

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const run = (tx: DatabaseTransaction, query: SQL) => (tx as unknown as Executor).execute(query);

type SettingsDb = {
  establishment_id: string; enabled: boolean; trigger: AutoIssueTrigger | null; models: AutoIssueModel[] | null; standing_approval_id: string | null;
  preview_hash: string | null; enabled_by: string | null; enabled_at: Date | string | null; row_version: number; updated_by: string; updated_at: Date | string;
};
const SETTINGS_SELECT = sql`SELECT s.establishment_id::text AS establishment_id, s.enabled, s.trigger, s.models, s.standing_approval_id::text AS standing_approval_id,
  s.preview_hash, s.enabled_by, s.enabled_at, s.row_version, s.updated_by, s.updated_at FROM public.fiscal_auto_issue_settings AS s`;
function settingsOf(row: SettingsDb): AutoIssueSettingsRow {
  return {
    establishmentId: row.establishment_id, enabled: row.enabled, trigger: row.trigger, models: row.models ? [...row.models] : null,
    standingApprovalId: row.standing_approval_id, previewHash: row.preview_hash, enabledBy: row.enabled_by, enabledAt: iso(row.enabled_at),
    rowVersion: Number(row.row_version), updatedBy: row.updated_by, updatedAt: iso(row.updated_at)!,
  };
}

type ApprovalDb = {
  id: string; establishment_id: string; trigger: AutoIssueTrigger; models: AutoIssueModel[]; scope_sha256: string; shown_text: string; preview_hash: string;
  request_sha256: string; approved_by: string; approved_at: Date | string; revoked_at: Date | string | null; revoked_by: string | null;
  reason: AutoIssueRevokeReason | null;
};
const APPROVAL_SELECT = sql`SELECT a.id::text AS id, a.establishment_id::text AS establishment_id, a.trigger, a.models, a.scope_sha256, a.shown_text,
  a.preview_hash, a.request_sha256, a.approved_by, a.approved_at, r.revoked_at, r.revoked_by, r.reason
  FROM public.fiscal_standing_approvals AS a
  LEFT JOIN public.fiscal_standing_approval_revocations AS r
    ON r.tenant_id = a.tenant_id AND r.company_id = a.company_id AND r.approval_id = a.id`;
function approvalOf(row: ApprovalDb): StandingApprovalRow {
  return {
    id: row.id, establishmentId: row.establishment_id, trigger: row.trigger, models: [...row.models], scopeSha256: row.scope_sha256, shownText: row.shown_text,
    previewHash: row.preview_hash, requestSha256: row.request_sha256, approvedBy: row.approved_by, approvedAt: iso(row.approved_at)!,
    revokedAt: iso(row.revoked_at), revokedBy: row.revoked_by, revokeReason: row.reason,
  };
}

type PendingDb = {
  id: string; establishment_id: string | null; event_id: string; event_seq: string | number; dedupe_key: string; kind: AutoIssuePendingRow['kind'];
  reason_code: string; message: string; origin_kind: AutoIssuePendingRow['originKind']; origin_id: string | null; sales_document_id: string | null;
  fiscal_document_id: string | null; standing_approval_id: string | null; status: AutoIssuePendingStatus; resolution: string | null; resolved_by: string | null;
  resolved_at: Date | string | null; created_by: string; created_at: Date | string;
};
const PENDING_SELECT = sql`SELECT p.id::text AS id, p.establishment_id::text AS establishment_id, p.event_id::text AS event_id, p.event_seq::text AS event_seq,
  p.dedupe_key, p.kind, p.reason_code, p.message, p.origin_kind, p.origin_id, p.sales_document_id::text AS sales_document_id,
  p.fiscal_document_id::text AS fiscal_document_id, p.standing_approval_id::text AS standing_approval_id, p.status, p.resolution, p.resolved_by, p.resolved_at,
  p.created_by, p.created_at FROM public.fiscal_auto_issue_pendings AS p`;
function pendingOf(row: PendingDb): AutoIssuePendingRow {
  return {
    id: row.id, establishmentId: row.establishment_id, eventId: row.event_id, eventSeq: seqText(row.event_seq), dedupeKey: row.dedupe_key, kind: row.kind,
    reasonCode: row.reason_code, message: row.message, originKind: row.origin_kind, originId: row.origin_id, salesDocumentId: row.sales_document_id,
    fiscalDocumentId: row.fiscal_document_id, standingApprovalId: row.standing_approval_id, status: row.status, resolution: row.resolution,
    resolvedBy: row.resolved_by, resolvedAt: iso(row.resolved_at), createdBy: row.created_by, createdAt: iso(row.created_at)!,
  };
}

const textArray = (values: readonly string[]) => sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`;

export class PostgresAutoIssueRepository implements AutoIssueRepository<DatabaseTransaction> {
  async findSettings(tx: DatabaseTransaction, scope: FiscalScope, establishmentId: string, options: { lock?: boolean } = {}) {
    if (!isUuid(establishmentId)) return null;
    const result = await run(tx, sql`${SETTINGS_SELECT}
      WHERE s.tenant_id = ${scope.tenantId}::uuid AND s.company_id = ${scope.companyId}::uuid AND s.establishment_id = ${establishmentId.toLowerCase()}::uuid
      ${options.lock ? sql`FOR UPDATE` : sql``}`);
    const row = result.rows[0] as SettingsDb | undefined;
    return row ? settingsOf(row) : null;
  }

  async listEnabledSettings(tx: DatabaseTransaction, scope: FiscalScope) {
    const result = await run(tx, sql`${SETTINGS_SELECT}
      WHERE s.tenant_id = ${scope.tenantId}::uuid AND s.company_id = ${scope.companyId}::uuid AND s.enabled ORDER BY s.establishment_id`);
    return (result.rows as SettingsDb[]).map(settingsOf);
  }

  async saveSettings(tx: DatabaseTransaction, scope: FiscalScope, row: SettingsWrite, expectedVersion: number | null) {
    const models = row.models ? textArray(row.models) : sql`NULL::text[]`;
    const result = expectedVersion === null
      ? await run(tx, sql`INSERT INTO public.fiscal_auto_issue_settings (tenant_id, company_id, establishment_id, enabled, trigger, models, standing_approval_id,
            preview_hash, enabled_by, enabled_at, row_version, updated_by)
          VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${row.establishmentId}::uuid, ${row.enabled}, ${row.trigger}, ${models},
            ${row.standingApprovalId}::uuid, ${row.previewHash}, ${row.enabledBy}, ${row.enabledAt}::timestamptz, 0, ${row.updatedBy})
          ON CONFLICT (tenant_id, company_id, establishment_id) DO NOTHING
          RETURNING establishment_id`)
      : await run(tx, sql`UPDATE public.fiscal_auto_issue_settings
           SET enabled = ${row.enabled}, trigger = ${row.trigger}, models = ${models}, standing_approval_id = ${row.standingApprovalId}::uuid,
               preview_hash = ${row.previewHash}, enabled_by = ${row.enabledBy}, enabled_at = ${row.enabledAt}::timestamptz, row_version = row_version + 1,
               updated_by = ${row.updatedBy}, updated_at = pg_catalog.now()
         WHERE tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid AND establishment_id = ${row.establishmentId}::uuid
           AND row_version = ${expectedVersion}
         RETURNING establishment_id`);
    if (result.rows.length === 0) return null;
    return this.findSettings(tx, scope, row.establishmentId);
  }

  async findApproval(tx: DatabaseTransaction, scope: FiscalScope, id: string) {
    if (!isUuid(id)) return null;
    const result = await run(tx, sql`${APPROVAL_SELECT}
      WHERE a.tenant_id = ${scope.tenantId}::uuid AND a.company_id = ${scope.companyId}::uuid AND a.id = ${id.toLowerCase()}::uuid`);
    const row = result.rows[0] as ApprovalDb | undefined;
    return row ? approvalOf(row) : null;
  }

  async listApprovals(tx: DatabaseTransaction, scope: FiscalScope) {
    const result = await run(tx, sql`${APPROVAL_SELECT}
      WHERE a.tenant_id = ${scope.tenantId}::uuid AND a.company_id = ${scope.companyId}::uuid ORDER BY a.approved_at, a.id`);
    return (result.rows as ApprovalDb[]).map(approvalOf);
  }

  async insertApproval(tx: DatabaseTransaction, scope: FiscalScope, row: NewStandingApproval) {
    // FIX-O8: dois "ligar" simultâneos com a mesma chave geram o MESMO id; o segundo espera o primeiro e não insere (sem 23505 cru).
    const inserted = await run(tx, sql`INSERT INTO public.fiscal_standing_approvals (id, tenant_id, company_id, establishment_id, trigger, models, scope_sha256,
        shown_text, preview_hash, request_sha256, approved_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${row.establishmentId}::uuid, ${row.trigger}, ${textArray(row.models)},
        ${row.scopeSha256}, ${row.shownText}, ${row.previewHash}, ${row.requestSha256}, ${row.approvedBy})
      ON CONFLICT (id) DO NOTHING
      RETURNING id`);
    if (inserted.rows.length === 0) return null;
    const saved = await this.findApproval(tx, scope, row.id);
    if (!saved) throw new Error('FISCAL_STANDING_APPROVAL_INSERT_NOT_VISIBLE');
    return saved;
  }

  async revokeApproval(tx: DatabaseTransaction, scope: FiscalScope, input: { approvalId: string; revokedBy: string; reason: AutoIssueRevokeReason }) {
    await run(tx, sql`INSERT INTO public.fiscal_standing_approval_revocations (tenant_id, company_id, approval_id, revoked_by, reason)
      VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${input.approvalId}::uuid, ${input.revokedBy}, ${input.reason})
      ON CONFLICT (tenant_id, company_id, approval_id) DO NOTHING`);
  }

  async insertPending(tx: DatabaseTransaction, scope: FiscalScope, row: NewAutoIssuePending) {
    if (row.kind === 'nao_emitida' && row.salesDocumentId !== null) {
      await lockSaleNote(tx, scope, { salesDocumentId: row.salesDocumentId, posSaleId: null });
      if (await this.saleMarkedWithoutNote(tx, scope, row.salesDocumentId)) return false;
    }
    const result = await run(tx, sql`INSERT INTO public.fiscal_auto_issue_pendings (id, tenant_id, company_id, establishment_id, event_id, event_seq, dedupe_key,
        kind, reason_code, message, origin_kind, origin_id, sales_document_id, fiscal_document_id, standing_approval_id, created_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${row.establishmentId}::uuid, ${row.eventId}::uuid, ${row.eventSeq}::bigint,
        ${row.dedupeKey}, ${row.kind}, ${row.reasonCode}, ${row.message}, ${row.originKind}, ${row.originId}, ${row.salesDocumentId}::uuid,
        ${row.fiscalDocumentId}::uuid, ${row.standingApprovalId}::uuid, ${row.createdBy})
      ON CONFLICT (tenant_id, company_id, event_id, dedupe_key) DO NOTHING
      RETURNING id`);
    return result.rows.length > 0;
  }

  /** FIX-O18 (R5): com estabelecimento, a pendência SEM estabelecimento também entra (o sino, `countOpenPendings`, já a conta). */
  async listPendings(tx: DatabaseTransaction, scope: FiscalScope, filter: PendingFilter) {
    const establishment = filter.establishmentId && isUuid(filter.establishmentId) ? filter.establishmentId.toLowerCase() : null;
    const result = await run(tx, sql`${PENDING_SELECT}
      WHERE p.tenant_id = ${scope.tenantId}::uuid AND p.company_id = ${scope.companyId}::uuid
        AND (${filter.status ?? null}::text IS NULL OR p.status = ${filter.status ?? null}::text)
        AND (${establishment}::uuid IS NULL OR p.establishment_id = ${establishment}::uuid OR p.establishment_id IS NULL)
      ORDER BY p.created_at DESC, p.id LIMIT ${filter.limit}`);
    return (result.rows as PendingDb[]).map(pendingOf);
  }

  async countPendings(tx: DatabaseTransaction, scope: FiscalScope, filter: Omit<PendingFilter, 'limit'>) {
    const establishment = filter.establishmentId && isUuid(filter.establishmentId) ? filter.establishmentId.toLowerCase() : null;
    const result = await run(tx, sql`SELECT pg_catalog.count(*)::int AS total FROM public.fiscal_auto_issue_pendings AS p
      WHERE p.tenant_id = ${scope.tenantId}::uuid AND p.company_id = ${scope.companyId}::uuid
        AND (${filter.status ?? null}::text IS NULL OR p.status = ${filter.status ?? null}::text)
        AND (${establishment}::uuid IS NULL OR p.establishment_id = ${establishment}::uuid OR p.establishment_id IS NULL)`);
    return Number((result.rows[0] as { total?: number } | undefined)?.total ?? 0);
  }

  async countOpenPendings(tx: DatabaseTransaction, scope: FiscalScope, establishmentId: string) {
    const result = await run(tx, sql`SELECT pg_catalog.count(*)::int AS total FROM public.fiscal_auto_issue_pendings
      WHERE tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid AND status = 'aberta'
        AND (establishment_id = ${establishmentId}::uuid OR establishment_id IS NULL)`);
    return Number((result.rows[0] as { total?: number } | undefined)?.total ?? 0);
  }

  async delayedSince(tx: DatabaseTransaction, scope: FiscalScope, before: Date) {
    const result = await run(tx, sql`SELECT e.recorded_at FROM public.accounting_events AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.event_type = ANY (${textArray(AUTO_ISSUE_EVENT_TYPES)})
        AND e.seq > COALESCE((SELECT c.last_seq FROM public.accounting_event_cursors AS c
          WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.consumer = ${AUTO_ISSUE_CONSUMER}), 0)
        AND e.recorded_at >= (SELECT pg_catalog.min(s.enabled_at) FROM public.fiscal_auto_issue_settings AS s
          WHERE s.tenant_id = ${scope.tenantId}::uuid AND s.company_id = ${scope.companyId}::uuid AND s.enabled)
      ORDER BY e.seq LIMIT 1`);
    const at = iso((result.rows[0] as { recorded_at?: Date | string } | undefined)?.recorded_at ?? null);
    return at !== null && Date.parse(at) < before.getTime() ? at : null;
  }

  async findPending(tx: DatabaseTransaction, scope: FiscalScope, id: string, options: { lock?: boolean } = {}) {
    if (!isUuid(id)) return null;
    const result = await run(tx, sql`${PENDING_SELECT}
      WHERE p.tenant_id = ${scope.tenantId}::uuid AND p.company_id = ${scope.companyId}::uuid AND p.id = ${id.toLowerCase()}::uuid
      ${options.lock ? sql`FOR UPDATE` : sql``}`);
    const row = result.rows[0] as PendingDb | undefined;
    return row ? pendingOf(row) : null;
  }

  async resolvePending(tx: DatabaseTransaction, scope: FiscalScope, id: string, input: { resolution: string; resolvedBy: string }) {
    const result = await run(tx, sql`UPDATE public.fiscal_auto_issue_pendings
         SET status = 'resolvida', resolution = ${input.resolution}, resolved_by = ${input.resolvedBy}, resolved_at = pg_catalog.now()
       WHERE tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid AND id = ${id}::uuid AND status = 'aberta'
       RETURNING id`);
    if (result.rows.length === 0) return null;
    return this.findPending(tx, scope, id);
  }

  async readCursor(tx: DatabaseTransaction, scope: FiscalScope, consumer: AutoIssueCursorConsumer = AUTO_ISSUE_CONSUMER) {
    await run(tx, sql`INSERT INTO public.accounting_event_cursors (tenant_id, company_id, consumer)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${consumer}) ON CONFLICT (tenant_id, company_id, consumer) DO NOTHING`);
    const result = await run(tx, sql`SELECT last_seq::text AS last_seq FROM public.accounting_event_cursors
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND consumer = ${consumer}`);
    return seqText((result.rows[0] as { last_seq?: string } | undefined)?.last_seq);
  }

  async advanceCursor(tx: DatabaseTransaction, scope: FiscalScope, from: string, to: string, consumer: AutoIssueCursorConsumer = AUTO_ISSUE_CONSUMER) {
    if (BigInt(to) <= BigInt(from)) return true;
    const result = await run(tx, sql`UPDATE public.accounting_event_cursors SET last_seq = ${to}::bigint
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND consumer = ${consumer} AND last_seq = ${from}::bigint
      RETURNING last_seq`);
    return result.rows.length > 0;
  }

  async listEvents(tx: DatabaseTransaction, scope: FiscalScope, filter: { afterSeq: string; upToSeq: string; limit: number; recordedBefore: Date }) {
    const result = await run(tx, sql`SELECT e.seq::text AS seq, e.id::text AS id, e.event_type, e.recorded_at, e.payload -> 'refs' ->> 'documentId' AS document_id,
        e.recorded_at >= ${filter.recordedBefore.toISOString()}::timestamptz AS waiting
      FROM public.accounting_events AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.seq > ${filter.afterSeq}::bigint AND e.seq <= ${filter.upToSeq}::bigint
        AND e.event_type = ANY (${textArray(AUTO_ISSUE_EVENT_TYPES)})
      ORDER BY e.seq LIMIT ${filter.limit}`);
    const rows = result.rows as Array<{ seq: string; id: string; event_type: AutoIssueEvent['type']; recorded_at: Date | string; document_id: string | null; waiting: boolean }>;
    return untilFirst(rows, (row) => row.waiting)
      .map((row) => ({ seq: seqText(row.seq), id: row.id, type: row.event_type, recordedAt: iso(row.recorded_at)!, financeDocumentId: isUuid(row.document_id) ? row.document_id : null }));
  }

  async listReviewEvents(tx: DatabaseTransaction, scope: FiscalScope, filter: { afterSeq: string; upToSeq: string; limit: number; recordedFrom: string }) {
    const result = await run(tx, sql`SELECT e.seq::text AS seq, e.id::text AS id, e.event_type, e.recorded_at, e.payload -> 'refs' ->> 'documentId' AS document_id,
        (EXISTS (SELECT 1 FROM public.accounting_events AS r WHERE r.tenant_id = e.tenant_id AND r.company_id = e.company_id AND r.reversal_of = e.id)
          OR EXISTS (SELECT 1 FROM public.fiscal_auto_issue_pendings AS p WHERE p.tenant_id = ${scope.tenantId}::uuid AND p.company_id = ${scope.companyId}::uuid
            AND p.event_id = e.id)) AS settled
      FROM public.accounting_events AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.seq > ${filter.afterSeq}::bigint AND e.seq <= ${filter.upToSeq}::bigint
        AND e.event_type = ANY (${textArray(AUTO_ISSUE_REVIEW_EVENT_TYPES)}) AND e.recorded_at >= ${filter.recordedFrom}::timestamptz
      ORDER BY e.seq LIMIT ${filter.limit}`);
    return (result.rows as Array<{ seq: string; id: string; event_type: AutoIssueEvent['type']; recorded_at: Date | string; document_id: string | null; settled: boolean }>)
      .map((row) => ({ seq: seqText(row.seq), id: row.id, type: row.event_type, recordedAt: iso(row.recorded_at)!, financeDocumentId: isUuid(row.document_id) ? row.document_id : null,
        settled: row.settled }));
  }

  async saleMarkedWithoutNote(tx: DatabaseTransaction, scope: FiscalScope, salesDocumentId: string) {
    const result = await run(tx, sql`SELECT 1 FROM public.fiscal_sale_note_marks AS m WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId}
      AND m.sales_document_id = ${salesDocumentId}::uuid AND m.undone_at IS NULL LIMIT 1`);
    return result.rows.length > 0;
  }

  async hasOriginPending(tx: DatabaseTransaction, scope: FiscalScope, origin: { kind: string; id: string }) {
    const result = await run(tx, sql`SELECT 1 FROM public.fiscal_auto_issue_pendings AS p WHERE p.tenant_id = ${scope.tenantId}::uuid AND p.company_id = ${scope.companyId}::uuid
      AND p.kind = 'nao_emitida' AND p.origin_kind = ${origin.kind} AND p.origin_id = ${origin.id} LIMIT 1`);
    return result.rows.length > 0;
  }

  async lastEventSeq(tx: DatabaseTransaction, scope: FiscalScope, filter: { afterSeq: string; recordedBefore: Date }) {
    const result = await run(tx, sql`SELECT pg_catalog.max(e.seq)::text AS seq FROM public.accounting_events AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.seq > ${filter.afterSeq}::bigint
        AND e.seq < COALESCE((SELECT pg_catalog.min(w.seq) FROM public.accounting_events AS w WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId}
          AND w.seq > ${filter.afterSeq}::bigint AND w.recorded_at >= ${filter.recordedBefore.toISOString()}::timestamptz), 9223372036854775807)`);
    return (result.rows[0] as { seq?: string | null } | undefined)?.seq ?? null;
  }

  async financeDocument(tx: DatabaseTransaction, scope: FiscalScope, id: string) {
    if (!isUuid(id)) return null;
    const result = await run(tx, sql`SELECT d.origin, d.origin_ref FROM public.fin_documents AS d
      WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.id = ${id.toLowerCase()}::uuid`);
    const row = result.rows[0] as { origin: string; origin_ref: string | null } | undefined;
    return row ? { origin: row.origin, originRef: row.origin_ref } : null;
  }
}

/** O começo da lista, até o primeiro item que ainda espera (exclusive). */
function untilFirst<T>(items: T[], waiting: (item: T) => boolean): T[] {
  const index = items.findIndex(waiting);
  return index < 0 ? items : items.slice(0, index);
}

const postgresBackends = new WeakMap<DatabaseService, AutoIssueBackend<DatabaseTransaction>>();

/**
 * Um backend por banco: o worker monta o runtime a cada rodada, e o consumidor guarda no processo, por backend, a marca do
 * limite seguro e as tentativas de evento com erro (FIX-O16, M-3).
 */
export function postgresAutoIssueBackend(database: DatabaseService): AutoIssueBackend<DatabaseTransaction> {
  let backend = postgresBackends.get(database);
  if (!backend) {
    backend = {
      repository: new PostgresAutoIssueRepository(), transaction: (scope, work) => database.withTenantScope(scope, work),
      // FIX-O17: a mesma leitura de todo consumidor do log contábil (`accounting-events/event-cursor.ts`).
      eventWatermark: (scope, cursor) => readAccountingEventWatermark((work) => database.withTenantScope(scope, work), scope, cursor),
    };
    postgresBackends.set(database, backend);
  }
  return backend;
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste): as mesmas regras de unicidade, só-inserção e cursor para a frente
 * ---------------------------------------------------------------------------------------------- */

type Scoped<T> = T & FiscalScope;
const sameScope = (row: FiscalScope, scope: FiscalScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const copy = <T>(value: T): T => structuredClone(value);

export class InMemoryAutoIssueRepository implements AutoIssueRepository<unknown> {
  readonly settings: Array<Scoped<AutoIssueSettingsRow>> = [];
  readonly approvals: Array<Scoped<Omit<StandingApprovalRow, 'revokedAt' | 'revokedBy' | 'revokeReason'>>> = [];
  readonly revocations: Array<Scoped<{ approvalId: string; revokedAt: string; revokedBy: string; reason: AutoIssueRevokeReason }>> = [];
  readonly pendings: Array<Scoped<AutoIssuePendingRow>> = [];
  /** Vendas com marcação "sem nota pelo DZ23" valendo. */
  readonly markedSales: Array<Scoped<{ salesDocumentId: string }>> = [];
  readonly cursors = new Map<string, string>();
  readonly events: Array<Scoped<AutoIssueEvent>> = [];
  readonly financeDocuments: Array<Scoped<FinanceDocumentOrigin & { id: string }>> = [];
  private nextSeq = 0n;
  /** Transação que gravou cada evento (como o `xid` do Postgres): `seq` ainda não confirmado → id da transação aberta. */
  private nextXid = 1n;
  private readonly openSeqs = new Map<string, bigint>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  /**
   * Grava um evento contábil SINTETICO (o `seq` é crescente). `open`: a transação que gravou ainda não confirmou (o `seq` já
   * existe, mas ninguém vê o evento até `commitEvent`), como uma transação longa da F3 no Postgres.
   */
  pushEvent(scope: FiscalScope, event: Omit<AutoIssueEvent, 'seq' | 'recordedAt'> & { recordedAt?: string }, options: { open?: boolean } = {}): AutoIssueEvent {
    this.nextSeq += 1n;
    const xid = this.nextXid;
    this.nextXid += 1n;
    const stored: Scoped<AutoIssueEvent> = { ...event, seq: this.nextSeq.toString(), recordedAt: event.recordedAt ?? this.now().toISOString(), ...scope };
    this.events.push(stored);
    if (options.open) this.openSeqs.set(stored.seq, xid);
    const { tenantId: _t, companyId: _c, ...view } = stored;
    return copy(view);
  }

  /** Confirma a transação do evento aberto (a partir daqui ele aparece na leitura). */
  commitEvent(seq: string): void {
    this.openSeqs.delete(seq);
  }

  private visible(item: AutoIssueEvent): boolean {
    return !this.openSeqs.has(item.seq);
  }

  private cursorKey(scope: FiscalScope, consumer: AutoIssueCursorConsumer = AUTO_ISSUE_CONSUMER) {
    return `${scope.tenantId}|${scope.companyId}|${consumer}`;
  }

  async findSettings(_tx: unknown, scope: FiscalScope, establishmentId: string) {
    const row = this.settings.find((item) => sameScope(item, scope) && item.establishmentId === establishmentId.toLowerCase());
    if (!row) return null;
    const { tenantId: _t, companyId: _c, ...view } = row;
    return copy(view);
  }

  async listEnabledSettings(_tx: unknown, scope: FiscalScope) {
    return this.settings.filter((item) => sameScope(item, scope) && item.enabled).map(({ tenantId: _t, companyId: _c, ...view }) => copy(view));
  }

  async saveSettings(_tx: unknown, scope: FiscalScope, row: SettingsWrite, expectedVersion: number | null) {
    const index = this.settings.findIndex((item) => sameScope(item, scope) && item.establishmentId === row.establishmentId);
    if (expectedVersion === null ? index >= 0 : index < 0 || this.settings[index]!.rowVersion !== expectedVersion) return null;
    if (row.enabled) this.assertApprovalMatches(scope, row);
    const saved: Scoped<AutoIssueSettingsRow> = { ...copy(row), rowVersion: expectedVersion === null ? 0 : expectedVersion + 1, updatedAt: this.now().toISOString(), ...scope };
    if (index >= 0) this.settings[index] = saved;
    else this.settings.push(saved);
    return this.findSettings(undefined, scope, row.establishmentId);
  }

  /** O mesmo que o gatilho do banco confere ao ligar: autorização vigente, do estabelecimento e do escopo gravado. */
  private assertApprovalMatches(scope: FiscalScope, row: SettingsWrite): void {
    const approval = this.approvals.find((item) => sameScope(item, scope) && item.id === row.standingApprovalId);
    const revoked = this.revocations.some((item) => sameScope(item, scope) && item.approvalId === row.standingApprovalId);
    if (!approval || revoked || approval.establishmentId !== row.establishmentId || approval.trigger !== row.trigger
      || [...approval.models].sort().join(',') !== [...(row.models ?? [])].sort().join(',') || approval.previewHash !== row.previewHash) {
      throw Object.assign(new Error('FISCAL_AUTO_ISSUE_APPROVAL_MISMATCH'), { code: '23514' });
    }
  }

  async findApproval(_tx: unknown, scope: FiscalScope, id: string) {
    const row = this.approvals.find((item) => sameScope(item, scope) && item.id === id.toLowerCase());
    if (!row) return null;
    const revocation = this.revocations.find((item) => sameScope(item, scope) && item.approvalId === row.id);
    const { tenantId: _t, companyId: _c, ...view } = row;
    return copy({ ...view, revokedAt: revocation?.revokedAt ?? null, revokedBy: revocation?.revokedBy ?? null, revokeReason: revocation?.reason ?? null });
  }

  async listApprovals(_tx: unknown, scope: FiscalScope) {
    const rows = await Promise.all(this.approvals.filter((item) => sameScope(item, scope)).map((item) => this.findApproval(undefined, scope, item.id)));
    return rows.filter((row) => row !== null).sort((a, b) => Date.parse(a.approvedAt) - Date.parse(b.approvedAt));
  }

  async insertApproval(_tx: unknown, scope: FiscalScope, row: NewStandingApproval) {
    if (this.approvals.some((item) => item.id === row.id)) return null;
    this.approvals.push({ ...copy(row), approvedAt: this.now().toISOString(), ...scope });
    return (await this.findApproval(undefined, scope, row.id))!;
  }

  async revokeApproval(_tx: unknown, scope: FiscalScope, input: { approvalId: string; revokedBy: string; reason: AutoIssueRevokeReason }) {
    if (this.revocations.some((item) => sameScope(item, scope) && item.approvalId === input.approvalId)) return;
    this.revocations.push({ ...input, revokedAt: this.now().toISOString(), ...scope });
  }

  async insertPending(_tx: unknown, scope: FiscalScope, row: NewAutoIssuePending) {
    if (row.kind === 'nao_emitida' && row.salesDocumentId !== null && await this.saleMarkedWithoutNote(_tx, scope, row.salesDocumentId)) return false;
    if (this.pendings.some((item) => sameScope(item, scope) && item.eventId === row.eventId && item.dedupeKey === row.dedupeKey)) return false;
    this.pendings.push({ ...copy(row), status: 'aberta', resolution: null, resolvedBy: null, resolvedAt: null, createdAt: this.now().toISOString(), ...scope });
    return true;
  }

  async listPendings(_tx: unknown, scope: FiscalScope, filter: PendingFilter) {
    return this.pendings.filter((item) => sameScope(item, scope) && (!filter.status || item.status === filter.status)
      && (!filter.establishmentId || item.establishmentId === filter.establishmentId.toLowerCase() || item.establishmentId === null))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id.localeCompare(b.id)))
      .slice(0, filter.limit).map(({ tenantId: _t, companyId: _c, ...view }) => copy(view));
  }

  async countPendings(_tx: unknown, scope: FiscalScope, filter: Omit<PendingFilter, 'limit'>) {
    return this.pendings.filter((item) => sameScope(item, scope) && (!filter.status || item.status === filter.status)
      && (!filter.establishmentId || item.establishmentId === filter.establishmentId.toLowerCase() || item.establishmentId === null)).length;
  }

  async countOpenPendings(_tx: unknown, scope: FiscalScope, establishmentId: string) {
    return this.pendings.filter((item) => sameScope(item, scope) && item.status === 'aberta'
      && (item.establishmentId === establishmentId.toLowerCase() || item.establishmentId === null)).length;
  }

  async delayedSince(_tx: unknown, scope: FiscalScope, before: Date) {
    const since = Math.min(...this.settings.filter((item) => sameScope(item, scope) && item.enabled).map((item) => Date.parse(item.enabledAt!)));
    const cursor = BigInt(this.cursors.get(this.cursorKey(scope)) ?? '0');
    const oldest = this.events.find((item) => sameScope(item, scope) && this.visible(item) && BigInt(item.seq) > cursor
      && (AUTO_ISSUE_EVENT_TYPES as readonly string[]).includes(item.type) && Date.parse(item.recordedAt) >= since);
    return oldest && Date.parse(oldest.recordedAt) < before.getTime() ? oldest.recordedAt : null;
  }

  async findPending(_tx: unknown, scope: FiscalScope, id: string) {
    const row = this.pendings.find((item) => sameScope(item, scope) && item.id === id.toLowerCase());
    if (!row) return null;
    const { tenantId: _t, companyId: _c, ...view } = row;
    return copy(view);
  }

  async resolvePending(_tx: unknown, scope: FiscalScope, id: string, input: { resolution: string; resolvedBy: string }) {
    const row = this.pendings.find((item) => sameScope(item, scope) && item.id === id.toLowerCase());
    if (!row || row.status !== 'aberta') return null;
    Object.assign(row, { status: 'resolvida', resolution: input.resolution, resolvedBy: input.resolvedBy, resolvedAt: this.now().toISOString() });
    return this.findPending(undefined, scope, id);
  }

  async readCursor(_tx: unknown, scope: FiscalScope, consumer?: AutoIssueCursorConsumer) {
    const key = this.cursorKey(scope, consumer);
    if (!this.cursors.has(key)) this.cursors.set(key, '0');
    return this.cursors.get(key)!;
  }

  async advanceCursor(_tx: unknown, scope: FiscalScope, from: string, to: string, consumer?: AutoIssueCursorConsumer) {
    if (BigInt(to) <= BigInt(from)) return true;
    const key = this.cursorKey(scope, consumer);
    if ((this.cursors.get(key) ?? '0') !== from) return false;
    this.cursors.set(key, to);
    return true;
  }

  async listEvents(_tx: unknown, scope: FiscalScope, filter: { afterSeq: string; upToSeq: string; limit: number; recordedBefore: Date }) {
    const rows = this.events.filter((item) => sameScope(item, scope) && this.visible(item) && BigInt(item.seq) > BigInt(filter.afterSeq)
      && BigInt(item.seq) <= BigInt(filter.upToSeq) && (AUTO_ISSUE_EVENT_TYPES as readonly string[]).includes(item.type));
    return untilFirst(rows, (item) => Date.parse(item.recordedAt) >= filter.recordedBefore.getTime())
      .slice(0, filter.limit).map(({ tenantId: _t, companyId: _c, ...view }) => copy(view));
  }

  async listReviewEvents(_tx: unknown, scope: FiscalScope, filter: { afterSeq: string; upToSeq: string; limit: number; recordedFrom: string }) {
    return this.events.filter((item) => sameScope(item, scope) && this.visible(item) && BigInt(item.seq) > BigInt(filter.afterSeq) && BigInt(item.seq) <= BigInt(filter.upToSeq)
      && (AUTO_ISSUE_REVIEW_EVENT_TYPES as readonly string[]).includes(item.type) && Date.parse(item.recordedAt) >= Date.parse(filter.recordedFrom))
      .slice(0, filter.limit).map(({ tenantId: _t, companyId: _c, ...view }) => ({ ...copy(view),
        settled: this.pendings.some((pending) => sameScope(pending, scope) && pending.eventId === view.id) }));
  }

  async saleMarkedWithoutNote(_tx: unknown, scope: FiscalScope, salesDocumentId: string) {
    return this.markedSales.some((item) => sameScope(item, scope) && item.salesDocumentId === salesDocumentId);
  }

  async hasOriginPending(_tx: unknown, scope: FiscalScope, origin: { kind: string; id: string }) {
    return this.pendings.some((item) => sameScope(item, scope) && item.kind === 'nao_emitida' && item.originKind === origin.kind && item.originId === origin.id);
  }

  /** O mesmo que a leitura do Postgres prova: transações abertas (de todas as empresas) e o maior `seq` visível da empresa. */
  eventWatermark(scope: FiscalScope): AutoIssueWatermark {
    const barrier = this.nextXid;
    const xmin = [...this.openSeqs.values()].reduce((oldest, xid) => (xid < oldest ? xid : oldest), barrier);
    const maxSeq = this.events.filter((item) => sameScope(item, scope) && this.visible(item))
      .reduce((max, item) => (BigInt(item.seq) > max ? BigInt(item.seq) : max), 0n);
    return { xmin: xmin.toString(), barrier: barrier.toString(), maxSeq: maxSeq.toString() };
  }

  async lastEventSeq(_tx: unknown, scope: FiscalScope, filter: { afterSeq: string; recordedBefore: Date }) {
    const rows = this.events.filter((item) => sameScope(item, scope) && this.visible(item) && BigInt(item.seq) > BigInt(filter.afterSeq));
    return untilFirst(rows, (item) => Date.parse(item.recordedAt) >= filter.recordedBefore.getTime()).at(-1)?.seq ?? null;
  }

  async financeDocument(_tx: unknown, scope: FiscalScope, id: string) {
    const row = this.financeDocuments.find((item) => sameScope(item, scope) && item.id === id.toLowerCase());
    return row ? { origin: row.origin, originRef: row.originRef } : null;
  }

  /** Cursor atual (para os testes). */
  cursorOf(scope: FiscalScope): string {
    return this.cursors.get(this.cursorKey(scope)) ?? '0';
  }
}

export function inMemoryAutoIssueBackend(now?: () => Date): AutoIssueBackend<unknown> & { memory: InMemoryAutoIssueRepository } {
  const memory = new InMemoryAutoIssueRepository(now);
  return { repository: memory, memory, transaction: async (_scope, work) => work(undefined), eventWatermark: async (scope) => memory.eventWatermark(scope) };
}
