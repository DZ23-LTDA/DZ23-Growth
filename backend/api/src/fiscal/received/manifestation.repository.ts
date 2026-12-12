/**
 * F4-F2: repositório da manifestação do destinatário. Postgres com `dz23_app` no escopo da empresa (`withTenantScope`,
 * RLS ENABLE + FORCE): manifestação e alerta só-inserção (o banco recusa UPDATE/DELETE até para o dono); a nota recebida
 * só muda `manifestation_status` (UPDATE de coluna da 20261210000750); a configuração da ciência automática por
 * estabelecimento. Em memória: `in-memory-manifestation.repository.ts`.
 */

import { sql } from 'drizzle-orm';

import { centsFromDb } from '../db-cents.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FiscalFileRow } from '../archive/archive.types.js';
import type { FiscalEnvironment, FiscalProviderId, ManifestKind } from '../providers/fiscal-provider.port.js';
import type { ManifestAlertThreshold } from './manifestation-rules.js';
import type {
  ManifestationAlertRow,
  ManifestationRecord,
  ManifestationResult,
  ReceivedSettings,
  ReceivedWithZone,
} from './manifestation.types.js';
import type { ReceivedManifestationStatus, ReceivedModel, ReceivedPayloadKind, ReceivedProviderStatus, ReceivedScope } from './received.types.js';

export type ManifestationAlertListItem = ManifestationAlertRow & { accessKey: string; issuerName: string | null };

export interface FiscalManifestationRepository<Tx = unknown> {
  /** A nota recebida com o fuso do estabelecimento; `lock` = FOR UPDATE (serializa as manifestações da mesma nota). */
  findReceived(tx: Tx, scope: ReceivedScope, receivedId: string, options?: { lock?: boolean }): Promise<ReceivedWithZone | null>;
  establishment(tx: Tx, scope: ReceivedScope, establishmentId: string): Promise<{ id: string; active: boolean } | null>;
  /** Tentativas da nota, da mais antiga para a mais nova. */
  listManifestations(tx: Tx, scope: ReceivedScope, receivedId: string): Promise<ManifestationRecord[]>;
  /** Resultado FINAL (registrado ou rejeitado) gravado com esta chave de envio. */
  findFinalByKey(tx: Tx, scope: ReceivedScope, idempotencyKeyHash: string): Promise<ManifestationRecord | null>;
  /** false = conflito (sequência já registrada ou chave já com resultado final). */
  insertManifestation(tx: Tx, record: ManifestationRecord): Promise<boolean>;
  setManifestationStatus(tx: Tx, scope: ReceivedScope, receivedId: string, status: ReceivedManifestationStatus, at: string, actorId: string): Promise<void>;
  /** NF-e autorizadas ainda sem manifestação conclusiva (a manifestar). */
  toManifest(tx: Tx, scope: ReceivedScope): Promise<ReceivedWithZone[]>;
  /** TODOS os alertas gravados (a rotina `scanAlerts` usa para não repetir); o sino usa `listActiveAlerts`. */
  listAlerts(tx: Tx, scope: ReceivedScope, receivedId?: string): Promise<ManifestationAlertListItem[]>;
  /**
   * FIX-O8 item 2 (sino): só os alertas ACIONÁVEIS — NF-e autorizada ainda a manifestar (sem manifestação ou só ciência) e prazo
   * do alerta não vencido na data civil de `at` no fuso do estabelecimento. Do mais urgente (prazo mais próximo, menor limiar)
   * ao mais recente; `limit` corta a lista e `count` é o total.
   */
  listActiveAlerts(tx: Tx, scope: ReceivedScope, input: { at: string; limit: number }): Promise<{ count: number; items: ManifestationAlertListItem[] }>;
  insertAlert(tx: Tx, row: ManifestationAlertRow): Promise<boolean>;
  settings(tx: Tx, scope: ReceivedScope, establishmentId: string): Promise<ReceivedSettings | null>;
  enabledSettings(tx: Tx, scope: ReceivedScope): Promise<ReceivedSettings[]>;
  saveSettings(tx: Tx, scope: ReceivedScope, settings: ReceivedSettings & { decidedBy: string; decidedAt: string }): Promise<void>;
  /** Manifestações registradas sem o XML do evento guardado. */
  registeredWithoutXml(tx: Tx, scope: ReceivedScope, limit: number): Promise<ManifestationRecord[]>;
  /** XML de evento guardado por manifestação (id da manifestação → id do arquivo). */
  eventFiles(tx: Tx, scope: ReceivedScope, receivedId: string): Promise<Map<string, string>>;
  insertEventFile(tx: Tx, row: FiscalFileRow): Promise<boolean>;
  retentionPolicyVersion(tx: Tx): Promise<number>;
}

export interface FiscalManifestationBackend<Tx = unknown> {
  readonly repository: FiscalManifestationRepository<Tx>;
  transaction<T>(scope: ReceivedScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

export function postgresFiscalManifestationBackend(database: DatabaseService): FiscalManifestationBackend<DatabaseTransaction> {
  return { repository: new PostgresFiscalManifestationRepository(), transaction: (scope, work) => database.withTenantScope(scope, work) };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const scoped = (scope: ReceivedScope) => UUID.test(scope.tenantId) && UUID.test(scope.companyId);
const receivedScope = (scope: ReceivedScope) => sql`r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid`;
const manifestationScope = (scope: ReceivedScope) => sql`m.tenant_id = ${scope.tenantId}::uuid AND m.company_id = ${scope.companyId}::uuid`;

type ReceivedDbRow = {
  id: string; tenant_id: string; company_id: string; establishment_id: string; provider_id: string; environment: string; model: string; access_key: string;
  nsu: string | null; issuer_cnpj: string; issuer_name: string | null; recipient_cnpj: string | null; total_cents: string | number | null; issued_at: string | null;
  provider_status: string; payload_kind: string; manifestation_status: string; manifestation_deadline: string | null; xml_downloaded: boolean;
  payable_document_id: string | null; product_import_id: string | null; first_seen_at: string; last_seen_at: string; created_by: string; time_zone: string;
};

// FIX-DS-B (B-10): o vínculo com a importação de produtos vem pela chave de acesso, como em `received.repository.ts`.
const RECEIVED_SELECT = sql`SELECT r.id::text AS id, r.tenant_id::text AS tenant_id, r.company_id::text AS company_id, r.establishment_id::text AS establishment_id,
  r.provider_id, r.environment, r.model, r.access_key, r.nsu, r.issuer_cnpj, r.issuer_name, r.recipient_cnpj, r.total_cents, ${iso('r.issued_at')} AS issued_at,
  r.provider_status, r.payload_kind, r.manifestation_status, r.manifestation_deadline::text AS manifestation_deadline, r.xml_downloaded,
  r.payable_document_id::text AS payable_document_id, p.id::text AS product_import_id, ${iso('r.first_seen_at')} AS first_seen_at,
  ${iso('r.last_seen_at')} AS last_seen_at, r.created_by, e.time_zone
  FROM public.fiscal_received_documents AS r
  JOIN public.company_establishments AS e ON e.tenant_id = r.tenant_key AND e.company_id = r.company_key AND e.id = r.establishment_id
  LEFT JOIN public.fiscal_received_product_imports AS p ON p.tenant_id = r.tenant_key AND p.company_id = r.company_key AND p.access_key = r.access_key`;

function receivedFrom(row: ReceivedDbRow): ReceivedWithZone {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, establishmentId: row.establishment_id, providerId: row.provider_id as FiscalProviderId,
    environment: row.environment as FiscalEnvironment, model: row.model as ReceivedModel, accessKey: row.access_key, nsu: row.nsu, issuerCnpj: row.issuer_cnpj,
    issuerName: row.issuer_name, recipientCnpj: row.recipient_cnpj, totalCents: row.total_cents === null ? null : centsFromDb(row.total_cents, 'recebidas.total_cents'), issuedAt: row.issued_at,
    providerStatus: row.provider_status as ReceivedProviderStatus, payloadKind: row.payload_kind as ReceivedPayloadKind,
    manifestationStatus: row.manifestation_status as ReceivedManifestationStatus, manifestationDeadline: row.manifestation_deadline,
    xmlDownloaded: row.xml_downloaded, payableDocumentId: row.payable_document_id, productImportId: row.product_import_id,
    firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, createdBy: row.created_by, timeZone: row.time_zone,
  };
}

type ManifestationDbRow = {
  id: string; tenant_id: string; company_id: string; received_id: string; kind: string; event_type: string; sequence: number; result: string;
  protocol: string | null; registered_at: string | null; justification: string | null; rejection_code: string | null; rejection_message: string | null;
  provider_id: string; environment: string; due_date: string | null; deadline_source: string | null; idempotency_key_hash: string; request_hash: string;
  actor_id: string; actor_kind: string; automatic: boolean; created_at: string;
};

const MANIFESTATION_SELECT = sql`SELECT m.id::text AS id, m.tenant_id::text AS tenant_id, m.company_id::text AS company_id, m.received_id::text AS received_id,
  m.kind, m.event_type, m.sequence, m.result, m.protocol, ${iso('m.registered_at')} AS registered_at, m.justification, m.rejection_code, m.rejection_message,
  m.provider_id, m.environment, m.due_date::text AS due_date, m.deadline_source, m.idempotency_key_hash, m.request_hash, m.actor_id, m.actor_kind, m.automatic,
  ${iso('m.created_at')} AS created_at FROM public.fiscal_received_manifestations AS m`;

function manifestationFrom(row: ManifestationDbRow): ManifestationRecord {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, receivedId: row.received_id, kind: row.kind as ManifestKind, eventType: row.event_type,
    sequence: Number(row.sequence), result: row.result as ManifestationResult, protocol: row.protocol, registeredAt: row.registered_at,
    justification: row.justification, rejectionCode: row.rejection_code, rejectionMessage: row.rejection_message, providerId: row.provider_id as FiscalProviderId,
    environment: row.environment as FiscalEnvironment, dueDate: row.due_date, deadlineSource: row.deadline_source, idempotencyKeyHash: row.idempotency_key_hash,
    requestHash: row.request_hash, actorId: row.actor_id, actorKind: row.actor_kind as 'pessoa' | 'sistema', automatic: row.automatic, createdAt: row.created_at,
  };
}

type SettingsDbRow = { establishment_id: string; auto_acknowledge: boolean; decided_by: string | null; decided_at: string | null };
const settingsFrom = (row: SettingsDbRow): ReceivedSettings => ({
  establishmentId: row.establishment_id, autoAcknowledge: row.auto_acknowledge, decidedBy: row.decided_by, decidedAt: row.decided_at,
});

const TO_MANIFEST = sql.raw(`(r.model = 'nfe' AND r.provider_status = 'autorizada' AND r.manifestation_status IN ('sem_manifestacao', 'ciencia'))`);

export class PostgresFiscalManifestationRepository implements FiscalManifestationRepository<DatabaseTransaction> {
  private async rows<T>(tx: DatabaseTransaction, query: SQL): Promise<T[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as T[];
  }

  async findReceived(tx: DatabaseTransaction, scope: ReceivedScope, receivedId: string, options: { lock?: boolean } = {}): Promise<ReceivedWithZone | null> {
    if (!scoped(scope) || !UUID.test(receivedId)) return null;
    const lock = options.lock ? sql` FOR UPDATE OF r` : sql``;
    const [row] = await this.rows<ReceivedDbRow>(tx, sql`${RECEIVED_SELECT} WHERE ${receivedScope(scope)} AND r.id = ${receivedId}::uuid${lock}`);
    return row ? receivedFrom(row) : null;
  }

  async establishment(tx: DatabaseTransaction, scope: ReceivedScope, establishmentId: string): Promise<{ id: string; active: boolean } | null> {
    if (!scoped(scope) || !UUID.test(establishmentId)) return null;
    const [row] = await this.rows<{ id: string; active: boolean }>(tx, sql`SELECT e.id::text AS id, e.active FROM public.company_establishments AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${establishmentId}::uuid`);
    return row ?? null;
  }

  async listManifestations(tx: DatabaseTransaction, scope: ReceivedScope, receivedId: string): Promise<ManifestationRecord[]> {
    if (!scoped(scope) || !UUID.test(receivedId)) return [];
    const rows = await this.rows<ManifestationDbRow>(tx, sql`${MANIFESTATION_SELECT} WHERE ${manifestationScope(scope)} AND m.received_id = ${receivedId}::uuid
      ORDER BY m.created_at, m.id`);
    return rows.map(manifestationFrom);
  }

  async findFinalByKey(tx: DatabaseTransaction, scope: ReceivedScope, idempotencyKeyHash: string): Promise<ManifestationRecord | null> {
    if (!scoped(scope)) return null;
    const [row] = await this.rows<ManifestationDbRow>(tx, sql`${MANIFESTATION_SELECT} WHERE ${manifestationScope(scope)}
      AND m.idempotency_key_hash = ${idempotencyKeyHash} AND m.result IN ('registrado', 'rejeitado')`);
    return row ? manifestationFrom(row) : null;
  }

  async insertManifestation(tx: DatabaseTransaction, record: ManifestationRecord): Promise<boolean> {
    const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_received_manifestations (id, tenant_id, company_id, received_id, kind,
        event_type, sequence, result, protocol, registered_at, justification, rejection_code, rejection_message, provider_id, environment, due_date,
        deadline_source, idempotency_key_hash, request_hash, actor_id, actor_kind, automatic, created_at)
      VALUES (${record.id}::uuid, ${record.tenantId}::uuid, ${record.companyId}::uuid, ${record.receivedId}::uuid, ${record.kind}, ${record.eventType},
        ${record.sequence}, ${record.result}, ${record.protocol}, ${record.registeredAt}::timestamptz, ${record.justification}, ${record.rejectionCode},
        ${record.rejectionMessage}, ${record.providerId}, ${record.environment}, ${record.dueDate}::date, ${record.deadlineSource}, ${record.idempotencyKeyHash},
        ${record.requestHash}, ${record.actorId}, ${record.actorKind}, ${record.automatic}, ${record.createdAt}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING id::text AS id`);
    return inserted.length === 1;
  }

  async setManifestationStatus(tx: DatabaseTransaction, scope: ReceivedScope, receivedId: string, status: ReceivedManifestationStatus, at: string, actorId: string): Promise<void> {
    await this.rows(tx, sql`UPDATE public.fiscal_received_documents AS r SET manifestation_status = ${status}, updated_at = ${at}::timestamptz,
      updated_by = ${actorId.slice(0, 200)} WHERE ${receivedScope(scope)} AND r.id = ${receivedId}::uuid`);
  }

  async toManifest(tx: DatabaseTransaction, scope: ReceivedScope): Promise<ReceivedWithZone[]> {
    if (!scoped(scope)) return [];
    const rows = await this.rows<ReceivedDbRow>(tx, sql`${RECEIVED_SELECT} WHERE ${receivedScope(scope)} AND ${TO_MANIFEST}
      ORDER BY r.manifestation_deadline NULLS LAST, r.id`);
    return rows.map(receivedFrom);
  }

  async listAlerts(tx: DatabaseTransaction, scope: ReceivedScope, receivedId?: string): Promise<ManifestationAlertListItem[]> {
    if (!scoped(scope) || (receivedId !== undefined && !UUID.test(receivedId))) return [];
    const byReceived = receivedId === undefined ? sql`` : sql` AND a.received_id = ${receivedId}::uuid`;
    const rows = await this.rows<{
      id: string; received_id: string; threshold_days: number; due_date: string; created_at: string; created_by: string; access_key: string; issuer_name: string | null;
    }>(tx, sql`SELECT a.id::text AS id, a.received_id::text AS received_id, a.threshold_days, a.due_date::text AS due_date, ${iso('a.created_at')} AS created_at,
        a.created_by, r.access_key, r.issuer_name
      FROM public.fiscal_received_manifestation_alerts AS a
      JOIN public.fiscal_received_documents AS r ON r.tenant_id = a.tenant_id AND r.company_id = a.company_id AND r.id = a.received_id
      WHERE a.tenant_id = ${scope.tenantId}::uuid AND a.company_id = ${scope.companyId}::uuid${byReceived}
      ORDER BY a.created_at, a.threshold_days DESC, a.id`);
    return rows.map((row) => ({
      id: row.id, tenantId: scope.tenantId, companyId: scope.companyId, receivedId: row.received_id, thresholdDays: Number(row.threshold_days) as ManifestAlertThreshold,
      dueDate: row.due_date, createdAt: row.created_at, createdBy: row.created_by, accessKey: row.access_key, issuerName: row.issuer_name,
    }));
  }

  async listActiveAlerts(tx: DatabaseTransaction, scope: ReceivedScope, input: { at: string; limit: number }): Promise<{ count: number; items: ManifestationAlertListItem[] }> {
    if (!scoped(scope) || !Number.isFinite(Date.parse(input.at))) return { count: 0, items: [] };
    // Prazo pela data civil de `at` (relógio do serviço) no fuso do estabelecimento: nada de now() do banco.
    const rows = await this.rows<{
      id: string; received_id: string; threshold_days: number; due_date: string; created_at: string; created_by: string; access_key: string; issuer_name: string | null;
      total: string | number;
    }>(tx, sql`SELECT a.id::text AS id, a.received_id::text AS received_id, a.threshold_days, a.due_date::text AS due_date, ${iso('a.created_at')} AS created_at,
        a.created_by, r.access_key, r.issuer_name, pg_catalog.count(*) OVER () AS total
      FROM public.fiscal_received_manifestation_alerts AS a
      JOIN public.fiscal_received_documents AS r ON r.tenant_id = a.tenant_id AND r.company_id = a.company_id AND r.id = a.received_id
      JOIN public.company_establishments AS e ON e.tenant_id = r.tenant_key AND e.company_id = r.company_key AND e.id = r.establishment_id
      WHERE a.tenant_id = ${scope.tenantId}::uuid AND a.company_id = ${scope.companyId}::uuid AND ${TO_MANIFEST}
        AND a.due_date >= (${input.at}::timestamptz AT TIME ZONE e.time_zone)::date
      ORDER BY a.due_date, a.threshold_days, a.created_at DESC, a.id
      LIMIT ${input.limit}`);
    return {
      count: rows.length === 0 ? 0 : Number(rows[0]!.total),
      items: rows.map((row) => ({
        id: row.id, tenantId: scope.tenantId, companyId: scope.companyId, receivedId: row.received_id, thresholdDays: Number(row.threshold_days) as ManifestAlertThreshold,
        dueDate: row.due_date, createdAt: row.created_at, createdBy: row.created_by, accessKey: row.access_key, issuerName: row.issuer_name,
      })),
    };
  }

  async insertAlert(tx: DatabaseTransaction, row: ManifestationAlertRow): Promise<boolean> {
    const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_received_manifestation_alerts (id, tenant_id, company_id, received_id,
        threshold_days, due_date, created_at, created_by)
      VALUES (${row.id}::uuid, ${row.tenantId}::uuid, ${row.companyId}::uuid, ${row.receivedId}::uuid, ${row.thresholdDays}, ${row.dueDate}::date,
        ${row.createdAt}::timestamptz, ${row.createdBy})
      ON CONFLICT DO NOTHING RETURNING id::text AS id`);
    return inserted.length === 1;
  }

  async settings(tx: DatabaseTransaction, scope: ReceivedScope, establishmentId: string): Promise<ReceivedSettings | null> {
    if (!scoped(scope) || !UUID.test(establishmentId)) return null;
    const [row] = await this.rows<SettingsDbRow>(tx, sql`SELECT s.establishment_id::text AS establishment_id, s.auto_acknowledge, s.decided_by,
        ${iso('s.decided_at')} AS decided_at FROM public.fiscal_received_settings AS s
      WHERE s.tenant_id = ${scope.tenantId}::uuid AND s.company_id = ${scope.companyId}::uuid AND s.establishment_id = ${establishmentId}::uuid`);
    return row ? settingsFrom(row) : null;
  }

  async enabledSettings(tx: DatabaseTransaction, scope: ReceivedScope): Promise<ReceivedSettings[]> {
    if (!scoped(scope)) return [];
    const rows = await this.rows<SettingsDbRow>(tx, sql`SELECT s.establishment_id::text AS establishment_id, s.auto_acknowledge, s.decided_by,
        ${iso('s.decided_at')} AS decided_at FROM public.fiscal_received_settings AS s
      WHERE s.tenant_id = ${scope.tenantId}::uuid AND s.company_id = ${scope.companyId}::uuid AND s.auto_acknowledge ORDER BY s.establishment_id`);
    return rows.map(settingsFrom);
  }

  async saveSettings(tx: DatabaseTransaction, scope: ReceivedScope, settings: ReceivedSettings & { decidedBy: string; decidedAt: string }): Promise<void> {
    await this.rows(tx, sql`INSERT INTO public.fiscal_received_settings (tenant_id, company_id, establishment_id, auto_acknowledge, decided_by, decided_at)
      VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${settings.establishmentId}::uuid, ${settings.autoAcknowledge}, ${settings.decidedBy},
        ${settings.decidedAt}::timestamptz)
      ON CONFLICT (tenant_id, company_id, establishment_id) DO UPDATE SET auto_acknowledge = EXCLUDED.auto_acknowledge, decided_by = EXCLUDED.decided_by,
        decided_at = EXCLUDED.decided_at, updated_at = pg_catalog.now()`);
  }

  async registeredWithoutXml(tx: DatabaseTransaction, scope: ReceivedScope, limit: number): Promise<ManifestationRecord[]> {
    if (!scoped(scope)) return [];
    const rows = await this.rows<ManifestationDbRow>(tx, sql`${MANIFESTATION_SELECT} WHERE ${manifestationScope(scope)} AND m.result = 'registrado'
      AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_files AS f
                       WHERE f.tenant_id = m.tenant_id AND f.company_id = m.company_id AND f.received_id = m.received_id AND f.event_id = m.id)
      ORDER BY m.created_at, m.id LIMIT ${limit}`);
    return rows.map(manifestationFrom);
  }

  async eventFiles(tx: DatabaseTransaction, scope: ReceivedScope, receivedId: string): Promise<Map<string, string>> {
    if (!scoped(scope) || !UUID.test(receivedId)) return new Map();
    const rows = await this.rows<{ id: string; event_id: string }>(tx, sql`SELECT f.id::text AS id, f.event_id::text AS event_id FROM public.fiscal_document_files AS f
      WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid AND f.received_id = ${receivedId}::uuid AND f.kind = 'xml_evento'
      ORDER BY f.created_at, f.id`);
    return new Map(rows.map((row) => [row.event_id, row.id]));
  }

  async insertEventFile(tx: DatabaseTransaction, row: FiscalFileRow): Promise<boolean> {
    // Estabelecimento, ambiente, chave, competência e guarda: os gatilhos carimbam pelo recebido (F1) e pela política (G1).
    const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, document_id, received_id,
      event_id, kind, pdf_kind, source, environment, establishment_id, competence, access_key, origin_kind, origin_id, object_key, content_type,
      size_bytes, sha256, retention_class, retention_policy_version, created_by)
      VALUES (${row.id}::uuid, ${row.tenantId}::uuid, ${row.companyId}::uuid, NULL, ${row.receivedId}::uuid, ${row.eventId}::uuid, 'xml_evento', NULL,
        ${row.source}, ${row.environment}, ${row.establishmentId}::uuid, ${row.competence}, ${row.accessKey}, NULL, NULL, ${row.objectKey}, 'application/xml',
        ${row.sizeBytes}, ${row.sha256}, 'nota_fiscal', ${row.retentionPolicyVersion}, ${row.createdBy})
      ON CONFLICT DO NOTHING RETURNING id::text AS id`);
    return inserted.length === 1;
  }

  async retentionPolicyVersion(tx: DatabaseTransaction): Promise<number> {
    const [row] = await this.rows<{ version: number }>(tx, sql`SELECT p.version FROM public.privacy_retention_policies AS p
      WHERE p.policy_class = 'nota_fiscal' ORDER BY p.version DESC LIMIT 1`);
    return Number(row?.version ?? 1);
  }
}
