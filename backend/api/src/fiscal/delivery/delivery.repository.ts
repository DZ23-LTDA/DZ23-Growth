/**
 * F4-G2: repositório do envio e da exportação. Postgres com `dz23_app` no escopo da empresa (`withTenantScope`, RLS):
 *   - `public.fiscal_deliveries` é SÓ-INSERÇÃO (o gatilho `f4_fiscal_delivery_stamp` carimba pela nota o estabelecimento, o
 *     ambiente e se vale como nota fiscal, e confere que o arquivo é da nota e que nada saiu de nota sem valor fiscal ao contador);
 *   - `public.fiscal_delivery_settings` é a configuração por estabelecimento (padrão desligado);
 *   - `public.fiscal_batch_exports` é a fila das exportações (o gatilho `f4_fiscal_export_guard` fixa o pedido e as transições).
 * Em memória: `in-memory-delivery.repository.ts`.
 */

import { sql } from 'drizzle-orm';

import { centsFromDb } from '../db-cents.js';
import { AUTO_SEND_PDF_GRACE_MS } from './delivery.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalEnvironment } from '../providers/fiscal-provider.port.js';
import type {
  FiscalAutoCandidate,
  FiscalBatchExportRow,
  FiscalDeliveryDocument,
  FiscalDeliveryEstablishment,
  FiscalDeliveryFiles,
  FiscalDeliveryKind,
  FiscalDeliveryOutcome,
  FiscalDeliveryRow,
  FiscalDeliverySettings,
  FiscalDeliveryTrigger,
  FiscalExportFile,
  FiscalExportQuery,
  FiscalExportStatus,
  FiscalSelection,
  FiscalSelectionFile,
} from './delivery.types.js';

export interface FiscalDeliveryLinkTarget {
  delivery: FiscalDeliveryRow;
  documentStatus: string;
  files: FiscalDeliveryFiles;
}

export interface FiscalDeliveryRepository<Tx = unknown> {
  findDocument(tx: Tx, scope: FiscalScope, documentId: string, owner?: string): Promise<FiscalDeliveryDocument | null>;
  establishment(tx: Tx, scope: FiscalScope, establishmentId: string): Promise<FiscalDeliveryEstablishment | null>;
  /** O XML autorizado e o PDF guardados mais recentes da nota. */
  storedFiles(tx: Tx, scope: FiscalScope, documentId: string): Promise<FiscalDeliveryFiles>;
  /**
   * F4-SRV-TELAS (B): as notas pedidas que a pessoa vê (`owner` = "só os seus") e os arquivos guardados delas (XML
   * autorizado, XML de eventos e PDF). Nota que não aparece é de outra empresa, de outra pessoa ou não existe.
   */
  selection(tx: Tx, scope: FiscalScope, query: { documentIds: readonly string[]; owner?: string }): Promise<FiscalSelection>;
  /** E-mail de cobrança/cadastro do cliente da nota (nunca anonimizado nem excluído). */
  customerEmail(tx: Tx, scope: FiscalScope, partyId: string | null, documentId: string): Promise<string | null>;

  getSettings(tx: Tx, scope: FiscalScope, establishmentId: string): Promise<FiscalDeliverySettings | null>;
  putSettings(tx: Tx, scope: FiscalScope, settings: FiscalDeliverySettings): Promise<FiscalDeliverySettings>;

  findDelivery(tx: Tx, scope: FiscalScope, key: { documentId: string; kind: FiscalDeliveryKind; idempotencyKey: string }): Promise<FiscalDeliveryRow | null>;
  /** FIX-DS-B (B-03): o primeiro envio que SAIU (enviado ou incerto) desta nota a este destinatário, manual ou automático. */
  findSentDelivery(tx: Tx, scope: FiscalScope, key: { documentId: string; kind: FiscalDeliveryKind }): Promise<FiscalDeliveryRow | null>;
  insertDelivery(tx: Tx, row: FiscalDeliveryRow): Promise<boolean>;
  listDeliveries(tx: Tx, scope: FiscalScope, documentId: string): Promise<FiscalDeliveryRow[]>;
  linkTarget(tx: Tx, scope: FiscalScope, deliveryId: string): Promise<FiscalDeliveryLinkTarget | null>;
  autoCandidates(tx: Tx, scope: FiscalScope, now: Date, limit: number): Promise<FiscalAutoCandidate[]>;

  /* exportação */
  findActiveExport(tx: Tx, scope: FiscalScope, key: { establishmentId: string; competence: string; environment: FiscalEnvironment; ownerScope: string | null }): Promise<FiscalBatchExportRow | null>;
  insertExport(tx: Tx, row: FiscalBatchExportRow): Promise<boolean>;
  getExport(tx: Tx, scope: FiscalScope, exportId: string, ownerScope?: string): Promise<FiscalBatchExportRow | null>;
  listExports(tx: Tx, scope: FiscalScope, query: { ownerScope?: string; limit: number }): Promise<FiscalBatchExportRow[]>;
  /** `skipIds`: o que esta rodada já tentou (uma tentativa por pedido por rodada). */
  claimExport(tx: Tx, scope: FiscalScope, now: Date, leaseMs: number, skipIds?: readonly string[]): Promise<FiscalBatchExportRow | null>;
  exportFiles(tx: Tx, scope: FiscalScope, query: FiscalExportQuery): Promise<FiscalExportFile[]>;
  finishExport(tx: Tx, scope: FiscalScope, exportId: string, done: { objectKey: string; sha256: string; sizeBytes: number; fileCount: number; finishedAt: string; expiresAt: string }): Promise<boolean>;
  /** Exportações prontas cujo prazo venceu e cujo ZIP ainda está no armazenamento. */
  expiredExports(tx: Tx, scope: FiscalScope, now: Date, limit: number): Promise<FiscalBatchExportRow[]>;
  markExportPurged(tx: Tx, scope: FiscalScope, exportId: string, at: string): Promise<boolean>;
  failExport(tx: Tx, scope: FiscalScope, exportId: string, failure: { status: Extract<FiscalExportStatus, 'pendente' | 'falhou'>; errorCode: string; finishedAt: string }): Promise<boolean>;
}

export interface FiscalDeliveryBackend<Tx = unknown> {
  readonly repository: FiscalDeliveryRepository<Tx>;
  transaction<T>(scope: FiscalScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Decide numa transação e age depois dela; `queue` segura quem pedir o mesmo envio até a ação acabar. */
  transactionThen<C, T>(scope: FiscalScope, decide: (tx: Tx, queue: (key: string) => Promise<void>) => Promise<C>, act: (decision: C) => Promise<T>): Promise<T>;
}

export function postgresFiscalDeliveryBackend(database: DatabaseService): FiscalDeliveryBackend<DatabaseTransaction> {
  return {
    repository: new PostgresFiscalDeliveryRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    transactionThen: (scope, decide, act) => database.withTenantScopeThen(scope,
      (tx, hold) => decide(tx, (key) => hold(`fiscal-delivery-envio:${scope.tenantId}:${scope.companyId}:${key}`, 'exclusive')), act),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const scoped = (scope: FiscalScope) => UUID.test(scope.tenantId) && UUID.test(scope.companyId);

type DocumentDbRow = {
  id: string; type: string; canonical_status: string; environment: string; establishment_id: string; number: string | null; series: string | null;
  access_key: string | null; document_cents: string | number | null; authorized_at: string | null; recipient_party_id: string | null; origin_owner_id: string;
};

const DOCUMENT_COLUMNS = sql`d.id::text AS id, d.type, d.canonical_status, d.environment, d.establishment_id::text AS establishment_id, d.number, d.series,
  d.access_key, d.document_cents, ${iso('d.authorized_at')} AS authorized_at, d.recipient_party_id::text AS recipient_party_id, d.origin_owner_id`;

function documentFrom(row: DocumentDbRow): FiscalDeliveryDocument {
  return {
    id: row.id, type: row.type, status: row.canonical_status, environment: row.environment as FiscalEnvironment, establishmentId: row.establishment_id,
    number: row.number, series: row.series, accessKey: row.access_key, documentCents: centsFromDb(row.document_cents, 'entrega.document_cents'), authorizedAt: row.authorized_at,
    recipientPartyId: row.recipient_party_id, originOwnerId: row.origin_owner_id,
  };
}

type SettingsDbRow = {
  establishment_id: string; auto_send_customer: boolean; auto_send_accountant: boolean; accountant_email: string | null; auto_customer_since: string | null;
  auto_accountant_since: string | null; updated_by: string | null; updated_at: string | null;
};

export const earliestSince = (customer: string | null, accountant: string | null): string | null => (customer !== null && accountant !== null ? (customer < accountant ? customer : accountant) : (customer ?? accountant));

const settingsFrom = (row: SettingsDbRow): FiscalDeliverySettings => ({
  establishmentId: row.establishment_id, autoSendCustomer: row.auto_send_customer, autoSendAccountant: row.auto_send_accountant, accountantEmail: row.accountant_email,
  autoCustomerSince: row.auto_customer_since, autoAccountantSince: row.auto_accountant_since, autoSince: earliestSince(row.auto_customer_since, row.auto_accountant_since),
  updatedBy: row.updated_by, updatedAt: row.updated_at,
});

type DeliveryDbRow = {
  id: string; tenant_id: string; company_id: string; document_id: string; establishment_id: string; recipient_kind: string; recipient_mask: string;
  recipient_hash: string; trigger: string; idempotency_key: string; outcome: string; error_code: string | null; channel_provider: string | null;
  provider_message_id: string | null; environment: string; legally_valid: boolean; xml_file_id: string | null; pdf_file_id: string | null;
  link_expires_at: string | null; requested_by: string; created_at: string;
};

const DELIVERY_SELECT = sql`SELECT x.id::text AS id, x.tenant_id::text AS tenant_id, x.company_id::text AS company_id, x.document_id::text AS document_id,
  x.establishment_id::text AS establishment_id, x.recipient_kind, x.recipient_mask, x.recipient_hash, x.trigger, x.idempotency_key, x.outcome, x.error_code,
  x.channel_provider, x.provider_message_id, x.environment, x.legally_valid, x.xml_file_id::text AS xml_file_id, x.pdf_file_id::text AS pdf_file_id,
  ${iso('x.link_expires_at')} AS link_expires_at, x.requested_by, ${iso('x.created_at')} AS created_at
  FROM public.fiscal_deliveries AS x`;

const deliveryFrom = (row: DeliveryDbRow): FiscalDeliveryRow => ({
  id: row.id, tenantId: row.tenant_id, companyId: row.company_id, documentId: row.document_id, establishmentId: row.establishment_id,
  recipientKind: row.recipient_kind as FiscalDeliveryKind, recipient: row.recipient_mask, recipientHash: row.recipient_hash, trigger: row.trigger as FiscalDeliveryTrigger,
  idempotencyKey: row.idempotency_key, outcome: row.outcome as FiscalDeliveryOutcome, errorCode: row.error_code, channelProvider: row.channel_provider,
  providerMessageId: row.provider_message_id, environment: row.environment as FiscalEnvironment, legallyValid: row.legally_valid, xmlFileId: row.xml_file_id,
  pdfFileId: row.pdf_file_id, linkExpiresAt: row.link_expires_at, requestedBy: row.requested_by, createdAt: row.created_at,
});

type ExportDbRow = {
  id: string; tenant_id: string; company_id: string; establishment_id: string; competence: string; environment: string; owner_scope: string | null;
  status: string; file_count: number | null; size_bytes: string | number | null; sha256: string | null; error_code: string | null; attempts: number;
  requested_by: string; requested_at: string; started_at: string | null; finished_at: string | null; expires_at: string | null; object_key: string | null; object_purged_at: string | null;
};

const EXPORT_SELECT = sql`SELECT b.id::text AS id, b.tenant_id::text AS tenant_id, b.company_id::text AS company_id, b.establishment_id::text AS establishment_id,
  b.competence, b.environment, b.owner_scope, b.status, b.file_count, b.size_bytes, b.sha256, b.error_code, b.attempts, b.requested_by,
  ${iso('b.requested_at')} AS requested_at, ${iso('b.started_at')} AS started_at, ${iso('b.finished_at')} AS finished_at, ${iso('b.expires_at')} AS expires_at,
  b.object_key, ${iso('b.object_purged_at')} AS object_purged_at
  FROM public.fiscal_batch_exports AS b`;
const EXPORT_RETURNING = sql`RETURNING id::text AS id, tenant_id::text AS tenant_id, company_id::text AS company_id, establishment_id::text AS establishment_id,
  competence, environment, owner_scope, status, file_count, size_bytes, sha256, error_code, attempts, requested_by,
  ${iso('requested_at')} AS requested_at, ${iso('started_at')} AS started_at, ${iso('finished_at')} AS finished_at, ${iso('expires_at')} AS expires_at, object_key, ${iso('object_purged_at')} AS object_purged_at`;

const exportFrom = (row: ExportDbRow): FiscalBatchExportRow => ({
  id: row.id, tenantId: row.tenant_id, companyId: row.company_id, establishmentId: row.establishment_id, competence: row.competence,
  environment: row.environment as FiscalEnvironment, ownerScoped: row.owner_scope !== null, ownerScope: row.owner_scope, status: row.status as FiscalExportStatus,
  fileCount: row.file_count === null ? null : Number(row.file_count), sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes), sha256: row.sha256,
  errorCode: row.error_code, attempts: Number(row.attempts), requestedBy: row.requested_by, requestedAt: row.requested_at, startedAt: row.started_at,
  finishedAt: row.finished_at, expiresAt: row.expires_at, objectKey: row.object_key, objectPurgedAt: row.object_purged_at,
});

const deliveryScope = (alias: string, scope: FiscalScope) => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId}::uuid AND ${sql.raw(alias)}.company_id = ${scope.companyId}::uuid`;

export class PostgresFiscalDeliveryRepository implements FiscalDeliveryRepository<DatabaseTransaction> {
  private async rows<T>(tx: DatabaseTransaction, query: SQL): Promise<T[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as T[];
  }

  async findDocument(tx: DatabaseTransaction, scope: FiscalScope, documentId: string, owner?: string): Promise<FiscalDeliveryDocument | null> {
    if (!scoped(scope) || !UUID.test(documentId)) return null;
    const ownerWhere = owner === undefined ? sql`` : sql` AND d.origin_owner_id = ${owner}`;
    const [row] = await this.rows<DocumentDbRow>(tx, sql`SELECT ${DOCUMENT_COLUMNS} FROM public.fiscal_documents AS d
      WHERE ${deliveryScope('d', scope)} AND d.model_version = 2 AND d.id = ${documentId}::uuid${ownerWhere}`);
    return row ? documentFrom(row) : null;
  }

  async establishment(tx: DatabaseTransaction, scope: FiscalScope, establishmentId: string): Promise<FiscalDeliveryEstablishment | null> {
    if (!UUID.test(establishmentId)) return null;
    const [row] = await this.rows<{ name: string; cnpj: string; time_zone: string }>(tx, sql`SELECT e.name, e.cnpj, e.time_zone FROM public.company_establishments AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${establishmentId}::uuid`);
    return row ? { name: row.name, cnpj: row.cnpj.toUpperCase().replace(/[^0-9A-Z]/gu, ''), timeZone: row.time_zone } : null;
  }

  async storedFiles(tx: DatabaseTransaction, scope: FiscalScope, documentId: string): Promise<FiscalDeliveryFiles> {
    if (!scoped(scope) || !UUID.test(documentId)) return { xml: null, pdf: null };
    const rows = await this.rows<{ id: string; kind: string; object_key: string }>(tx, sql`SELECT DISTINCT ON (f.kind) f.id::text AS id, f.kind, f.object_key
      FROM public.fiscal_document_files AS f
      WHERE ${deliveryScope('f', scope)} AND f.document_id = ${documentId}::uuid AND f.kind IN ('xml_autorizado', 'pdf')
      ORDER BY f.kind, f.created_at DESC, f.id`);
    const pick = (kind: string) => {
      const row = rows.find((item) => item.kind === kind);
      return row ? { id: row.id, objectKey: row.object_key } : null;
    };
    return { xml: pick('xml_autorizado'), pdf: pick('pdf') };
  }

  async selection(tx: DatabaseTransaction, scope: FiscalScope, query: { documentIds: readonly string[]; owner?: string }): Promise<FiscalSelection> {
    const ids = query.documentIds.filter((id) => UUID.test(id));
    if (!scoped(scope) || ids.length === 0) return { documents: [], files: [] };
    const idList = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
    const ownerWhere = query.owner === undefined ? sql`` : sql` AND d.origin_owner_id = ${query.owner}`;
    const documents = await this.rows<DocumentDbRow>(tx, sql`SELECT ${DOCUMENT_COLUMNS} FROM public.fiscal_documents AS d
      WHERE ${deliveryScope('d', scope)} AND d.model_version = 2 AND d.id IN (${idList})${ownerWhere}`);
    const visible = documents.map((row) => row.id);
    if (visible.length === 0) return { documents: [], files: [] };
    const files = await this.rows<{ id: string; document_id: string; kind: string; event_id: string | null; sha256: string; size_bytes: string | number; object_key: string }>(tx,
      sql`SELECT f.id::text AS id, f.document_id::text AS document_id, f.kind, f.event_id::text AS event_id, f.sha256, f.size_bytes, f.object_key
        FROM public.fiscal_document_files AS f
        WHERE ${deliveryScope('f', scope)} AND f.document_id IN (${sql.join(visible.map((id) => sql`${id}::uuid`), sql`, `)})
          AND f.kind IN ('xml_autorizado', 'xml_evento', 'pdf')
        ORDER BY f.document_id, f.created_at, f.id`);
    return {
      documents: documents.map((row) => {
        const document = documentFrom(row);
        return { id: document.id, type: document.type, status: document.status, environment: document.environment, accessKey: document.accessKey,
          number: document.number, series: document.series, documentCents: document.documentCents };
      }),
      files: files.map((row) => ({
        fileId: row.id, documentId: row.document_id, kind: row.kind as FiscalSelectionFile['kind'], eventId: row.event_id, sha256: row.sha256,
        sizeBytes: Number(row.size_bytes), objectKey: row.object_key,
      })),
    };
  }

  async customerEmail(tx: DatabaseTransaction, scope: FiscalScope, partyId: string | null): Promise<string | null> {
    if (!partyId || !UUID.test(partyId)) return null;
    const [row] = await this.rows<{ email: string | null }>(tx, sql`SELECT COALESCE(bc.email, p.email) AS email
      FROM public.parties AS p
      LEFT JOIN LATERAL (
        SELECT c.email FROM public.party_contacts AS c
         WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id AND c.party_id = p.id AND c.deleted_at IS NULL AND c.is_billing AND c.email IS NOT NULL
         ORDER BY c.position, c.created_at LIMIT 1) AS bc ON true
      WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${partyId}::uuid AND p.deleted_at IS NULL AND p.anonymized_at IS NULL`);
    return row?.email ?? null;
  }

  async getSettings(tx: DatabaseTransaction, scope: FiscalScope, establishmentId: string): Promise<FiscalDeliverySettings | null> {
    if (!scoped(scope) || !UUID.test(establishmentId)) return null;
    const [row] = await this.rows<SettingsDbRow>(tx, sql`SELECT s.establishment_id::text AS establishment_id, s.auto_send_customer, s.auto_send_accountant,
      s.accountant_email, ${iso('s.auto_customer_since')} AS auto_customer_since, ${iso('s.auto_accountant_since')} AS auto_accountant_since, s.updated_by, ${iso('s.updated_at')} AS updated_at
      FROM public.fiscal_delivery_settings AS s WHERE ${deliveryScope('s', scope)} AND s.establishment_id = ${establishmentId}::uuid`);
    return row ? settingsFrom(row) : null;
  }

  async putSettings(tx: DatabaseTransaction, scope: FiscalScope, settings: FiscalDeliverySettings): Promise<FiscalDeliverySettings> {
    const [row] = await this.rows<SettingsDbRow>(tx, sql`INSERT INTO public.fiscal_delivery_settings (tenant_id, company_id, establishment_id, auto_send_customer,
        auto_send_accountant, accountant_email, auto_customer_since, auto_accountant_since, updated_by, updated_at)
      VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${settings.establishmentId}::uuid, ${settings.autoSendCustomer}, ${settings.autoSendAccountant},
        ${settings.accountantEmail}, ${settings.autoCustomerSince}::timestamptz, ${settings.autoAccountantSince}::timestamptz, ${settings.updatedBy}, ${settings.updatedAt}::timestamptz)
      ON CONFLICT (tenant_id, company_id, establishment_id) DO UPDATE SET auto_send_customer = EXCLUDED.auto_send_customer,
        auto_send_accountant = EXCLUDED.auto_send_accountant, accountant_email = EXCLUDED.accountant_email, auto_customer_since = EXCLUDED.auto_customer_since,
        auto_accountant_since = EXCLUDED.auto_accountant_since, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
      RETURNING establishment_id::text AS establishment_id, auto_send_customer, auto_send_accountant, accountant_email, ${iso('auto_customer_since')} AS auto_customer_since,
        ${iso('auto_accountant_since')} AS auto_accountant_since, updated_by, ${iso('updated_at')} AS updated_at`);
    return settingsFrom(row!);
  }

  async findDelivery(tx: DatabaseTransaction, scope: FiscalScope, key: { documentId: string; kind: FiscalDeliveryKind; idempotencyKey: string }): Promise<FiscalDeliveryRow | null> {
    if (!scoped(scope) || !UUID.test(key.documentId)) return null;
    const [row] = await this.rows<DeliveryDbRow>(tx, sql`${DELIVERY_SELECT} WHERE ${deliveryScope('x', scope)} AND x.document_id = ${key.documentId}::uuid
      AND x.recipient_kind = ${key.kind} AND x.idempotency_key = ${key.idempotencyKey}`);
    return row ? deliveryFrom(row) : null;
  }

  async findSentDelivery(tx: DatabaseTransaction, scope: FiscalScope, key: { documentId: string; kind: FiscalDeliveryKind }): Promise<FiscalDeliveryRow | null> {
    if (!scoped(scope) || !UUID.test(key.documentId)) return null;
    const [row] = await this.rows<DeliveryDbRow>(tx, sql`${DELIVERY_SELECT} WHERE ${deliveryScope('x', scope)} AND x.document_id = ${key.documentId}::uuid
      AND x.recipient_kind = ${key.kind} AND x.outcome IN ('enviado', 'incerto') ORDER BY x.created_at, x.id LIMIT 1`);
    return row ? deliveryFrom(row) : null;
  }

  async insertDelivery(tx: DatabaseTransaction, row: FiscalDeliveryRow): Promise<boolean> {
    // Estabelecimento, ambiente e validade fiscal: o gatilho carimba pela nota.
    const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_deliveries (id, tenant_id, company_id, document_id, establishment_id,
        recipient_kind, recipient_mask, recipient_hash, trigger, idempotency_key, outcome, error_code, channel_provider, provider_message_id, environment,
        legally_valid, xml_file_id, pdf_file_id, link_expires_at, requested_by, created_at)
      VALUES (${row.id}::uuid, ${row.tenantId}::uuid, ${row.companyId}::uuid, ${row.documentId}::uuid, ${row.establishmentId}::uuid, ${row.recipientKind},
        ${row.recipient}, ${row.recipientHash}, ${row.trigger}, ${row.idempotencyKey}, ${row.outcome}, ${row.errorCode}, ${row.channelProvider}, ${row.providerMessageId},
        ${row.environment}, ${row.legallyValid}, ${row.xmlFileId}::uuid, ${row.pdfFileId}::uuid, ${row.linkExpiresAt}::timestamptz, ${row.requestedBy}, ${row.createdAt}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING id::text AS id`);
    return inserted.length === 1;
  }

  async listDeliveries(tx: DatabaseTransaction, scope: FiscalScope, documentId: string): Promise<FiscalDeliveryRow[]> {
    if (!scoped(scope) || !UUID.test(documentId)) return [];
    return (await this.rows<DeliveryDbRow>(tx, sql`${DELIVERY_SELECT} WHERE ${deliveryScope('x', scope)} AND x.document_id = ${documentId}::uuid
      ORDER BY x.created_at, x.id`)).map(deliveryFrom);
  }

  async linkTarget(tx: DatabaseTransaction, scope: FiscalScope, deliveryId: string): Promise<FiscalDeliveryLinkTarget | null> {
    if (!scoped(scope) || !UUID.test(deliveryId)) return null;
    const [row] = await this.rows<DeliveryDbRow & { document_status: string; xml_key: string | null; pdf_key: string | null }>(tx, sql`SELECT x.id::text AS id,
        x.tenant_id::text AS tenant_id, x.company_id::text AS company_id, x.document_id::text AS document_id, x.establishment_id::text AS establishment_id,
        x.recipient_kind, x.recipient_mask, x.recipient_hash, x.trigger, x.idempotency_key, x.outcome, x.error_code, x.channel_provider, x.provider_message_id,
        x.environment, x.legally_valid, x.xml_file_id::text AS xml_file_id, x.pdf_file_id::text AS pdf_file_id, ${iso('x.link_expires_at')} AS link_expires_at,
        x.requested_by, ${iso('x.created_at')} AS created_at, d.canonical_status AS document_status, xf.object_key AS xml_key, pf.object_key AS pdf_key
      FROM public.fiscal_deliveries AS x
      JOIN public.fiscal_documents AS d ON d.tenant_id = x.tenant_id AND d.company_id = x.company_id AND d.id = x.document_id
      LEFT JOIN public.fiscal_document_files AS xf ON xf.tenant_id = x.tenant_id AND xf.company_id = x.company_id AND xf.id = x.xml_file_id AND xf.document_id = x.document_id
      LEFT JOIN public.fiscal_document_files AS pf ON pf.tenant_id = x.tenant_id AND pf.company_id = x.company_id AND pf.id = x.pdf_file_id AND pf.document_id = x.document_id
      WHERE ${deliveryScope('x', scope)} AND x.id = ${deliveryId}::uuid`);
    if (!row) return null;
    return {
      delivery: deliveryFrom(row), documentStatus: row.document_status,
      files: { xml: row.xml_file_id && row.xml_key ? { id: row.xml_file_id, objectKey: row.xml_key } : null, pdf: row.pdf_file_id && row.pdf_key ? { id: row.pdf_file_id, objectKey: row.pdf_key } : null },
    };
  }

  async autoCandidates(tx: DatabaseTransaction, scope: FiscalScope, now: Date, limit: number): Promise<FiscalAutoCandidate[]> {
    if (!scoped(scope)) return [];
    const graceUntil = new Date(now.getTime() - AUTO_SEND_PDF_GRACE_MS).toISOString();
    const rows = await this.rows<DocumentDbRow & { want_customer: boolean; want_accountant: boolean }>(tx, sql`SELECT * FROM (
      SELECT ${DOCUMENT_COLUMNS},
        (s.auto_send_customer AND d.authorized_at >= s.auto_customer_since AND NOT EXISTS (SELECT 1 FROM public.fiscal_deliveries AS x WHERE x.tenant_id = d.tenant_id AND x.company_id = d.company_id
           AND x.document_id = d.id AND x.recipient_kind = 'cliente' AND (x.trigger = 'automatico' OR x.outcome IN ('enviado', 'incerto')))) AS want_customer,
        (s.auto_send_accountant AND s.accountant_email IS NOT NULL AND d.authorized_at >= s.auto_accountant_since AND NOT EXISTS (SELECT 1 FROM public.fiscal_deliveries AS x WHERE x.tenant_id = d.tenant_id
           AND x.company_id = d.company_id AND x.document_id = d.id AND x.recipient_kind = 'contador' AND (x.trigger = 'automatico' OR x.outcome IN ('enviado', 'incerto')))) AS want_accountant
      FROM public.fiscal_delivery_settings AS s
      JOIN public.fiscal_documents AS d ON d.tenant_id = s.tenant_id AND d.company_id = s.company_id AND d.establishment_id = s.establishment_id
      WHERE ${deliveryScope('s', scope)} AND (s.auto_send_customer OR s.auto_send_accountant)
        AND d.model_version = 2 AND d.canonical_status = 'autorizada' AND d.environment = 'producao'
        AND EXISTS (SELECT 1 FROM public.fiscal_document_files AS f WHERE f.tenant_id = d.tenant_id AND f.company_id = d.company_id AND f.document_id = d.id AND f.kind = 'xml_autorizado')
        AND (d.authorized_at <= ${graceUntil}::timestamptz OR EXISTS (SELECT 1 FROM public.fiscal_document_files AS f WHERE f.tenant_id = d.tenant_id
             AND f.company_id = d.company_id AND f.document_id = d.id AND f.kind = 'pdf'))
    ) AS candidate WHERE candidate.want_customer OR candidate.want_accountant ORDER BY candidate.authorized_at, candidate.id LIMIT ${limit}`);
    const out: FiscalAutoCandidate[] = [];
    for (const row of rows) {
      const document = documentFrom(row);
      if (row.want_customer) out.push({ document, kind: 'cliente' });
      if (row.want_accountant) out.push({ document, kind: 'contador' });
    }
    return out;
  }

  /* ------------------------------------------------ exportação ------------------------------------------------ */

  async findActiveExport(tx: DatabaseTransaction, scope: FiscalScope, key: { establishmentId: string; competence: string; environment: FiscalEnvironment; ownerScope: string | null }): Promise<FiscalBatchExportRow | null> {
    if (!scoped(scope) || !UUID.test(key.establishmentId)) return null;
    const [row] = await this.rows<ExportDbRow>(tx, sql`${EXPORT_SELECT} WHERE ${deliveryScope('b', scope)} AND b.establishment_id = ${key.establishmentId}::uuid
      AND b.competence = ${key.competence} AND b.environment = ${key.environment} AND b.owner_scope IS NOT DISTINCT FROM ${key.ownerScope}
      AND b.status IN ('pendente', 'gerando') ORDER BY b.requested_at, b.id LIMIT 1`);
    return row ? exportFrom(row) : null;
  }

  async insertExport(tx: DatabaseTransaction, row: FiscalBatchExportRow): Promise<boolean> {
    const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_batch_exports (id, tenant_id, company_id, establishment_id, competence,
        environment, owner_scope, status, requested_by, requested_at)
      VALUES (${row.id}::uuid, ${row.tenantId}::uuid, ${row.companyId}::uuid, ${row.establishmentId}::uuid, ${row.competence}, ${row.environment}, ${row.ownerScope},
        'pendente', ${row.requestedBy}, ${row.requestedAt}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING id::text AS id`);
    return inserted.length === 1;
  }

  async getExport(tx: DatabaseTransaction, scope: FiscalScope, exportId: string, ownerScope?: string): Promise<FiscalBatchExportRow | null> {
    if (!scoped(scope) || !UUID.test(exportId)) return null;
    const ownerWhere = ownerScope === undefined ? sql`` : sql` AND b.owner_scope = ${ownerScope}`;
    const [row] = await this.rows<ExportDbRow>(tx, sql`${EXPORT_SELECT} WHERE ${deliveryScope('b', scope)} AND b.id = ${exportId}::uuid${ownerWhere}`);
    return row ? exportFrom(row) : null;
  }

  async listExports(tx: DatabaseTransaction, scope: FiscalScope, query: { ownerScope?: string; limit: number }): Promise<FiscalBatchExportRow[]> {
    if (!scoped(scope)) return [];
    const ownerWhere = query.ownerScope === undefined ? sql`` : sql` AND b.owner_scope = ${query.ownerScope}`;
    return (await this.rows<ExportDbRow>(tx, sql`${EXPORT_SELECT} WHERE ${deliveryScope('b', scope)}${ownerWhere} ORDER BY b.requested_at DESC, b.id LIMIT ${query.limit}`)).map(exportFrom);
  }

  async claimExport(tx: DatabaseTransaction, scope: FiscalScope, now: Date, leaseMs: number, skipIds: readonly string[] = []): Promise<FiscalBatchExportRow | null> {
    if (!scoped(scope)) return null;
    const lease = new Date(now.getTime() - leaseMs).toISOString();
    const skip = skipIds.filter((id) => UUID.test(id));
    const skipWhere = skip.length === 0 ? sql`` : sql` AND b.id NOT IN (${sql.join(skip.map((id) => sql`${id}::uuid`), sql`, `)})`;
    const [row] = await this.rows<ExportDbRow>(tx, sql`UPDATE public.fiscal_batch_exports SET status = 'gerando', started_at = ${now.toISOString()}::timestamptz, attempts = attempts + 1
      WHERE id = (SELECT b.id FROM public.fiscal_batch_exports AS b WHERE ${deliveryScope('b', scope)}
        AND (b.status = 'pendente' OR (b.status = 'gerando' AND b.started_at < ${lease}::timestamptz))${skipWhere} ORDER BY b.requested_at, b.id LIMIT 1 FOR UPDATE SKIP LOCKED)
      ${EXPORT_RETURNING}`);
    return row ? exportFrom(row) : null;
  }

  async exportFiles(tx: DatabaseTransaction, scope: FiscalScope, query: FiscalExportQuery): Promise<FiscalExportFile[]> {
    if (!scoped(scope) || !UUID.test(query.establishmentId)) return [];
    const ownerWhere = query.ownerScope === null ? sql`` : sql` AND f.document_id IS NOT NULL AND d.origin_owner_id = ${query.ownerScope}`;
    const rows = await this.rows<{
      file_id: string; kind: string; sha256: string; object_key: string; access_key: string | null; document_id: string | null; received_id: string | null;
      event_id: string | null; status: string | null; value_cents: string | number | null;
    }>(tx, sql`SELECT f.id::text AS file_id, f.kind, f.sha256, f.object_key, f.access_key, f.document_id::text AS document_id, f.received_id::text AS received_id,
        f.event_id::text AS event_id,
        CASE f.kind WHEN 'xml_autorizado' THEN d.canonical_status WHEN 'xml_evento' THEN e.kind || ':' || e.result WHEN 'xml_inutilizacao' THEN 'homologada' ELSE r.provider_status END AS status,
        CASE f.kind WHEN 'xml_autorizado' THEN d.document_cents WHEN 'xml_recebido' THEN r.total_cents ELSE NULL END AS value_cents
      FROM public.fiscal_document_files AS f
      LEFT JOIN public.fiscal_documents AS d ON d.tenant_id = f.tenant_id AND d.company_id = f.company_id AND d.id = f.document_id
      LEFT JOIN public.fiscal_document_events AS e ON e.tenant_id = f.tenant_id AND e.company_id = f.company_id AND e.document_id = f.document_id AND e.id = f.event_id
      LEFT JOIN public.fiscal_received_documents AS r ON r.tenant_id = f.tenant_id AND r.company_id = f.company_id AND r.id = f.received_id
      WHERE ${deliveryScope('f', scope)} AND f.establishment_id = ${query.establishmentId}::uuid AND f.competence = ${query.competence}
        AND f.environment = ${query.environment} AND f.kind <> 'pdf'${ownerWhere}
      ORDER BY f.created_at, f.id LIMIT ${query.limit}`);
    return rows.map((row) => ({
      fileId: row.file_id, kind: row.kind as FiscalExportFile['kind'], sha256: row.sha256, objectKey: row.object_key, accessKey: row.access_key, documentId: row.document_id,
      receivedId: row.received_id, eventId: row.event_id, status: row.status ?? 'desconhecida', valueCents: row.value_cents === null ? null : centsFromDb(row.value_cents, 'entrega.value_cents'),
    }));
  }

  async finishExport(tx: DatabaseTransaction, scope: FiscalScope, exportId: string, done: { objectKey: string; sha256: string; sizeBytes: number; fileCount: number; finishedAt: string; expiresAt: string }): Promise<boolean> {
    const rows = await this.rows<{ id: string }>(tx, sql`UPDATE public.fiscal_batch_exports AS b SET status = 'pronta', object_key = ${done.objectKey}, sha256 = ${done.sha256},
        size_bytes = ${done.sizeBytes}, file_count = ${done.fileCount}, finished_at = ${done.finishedAt}::timestamptz, expires_at = ${done.expiresAt}::timestamptz, error_code = NULL
      WHERE ${deliveryScope('b', scope)} AND b.id = ${exportId}::uuid AND b.status = 'gerando' RETURNING b.id::text AS id`);
    return rows.length === 1;
  }

  async expiredExports(tx: DatabaseTransaction, scope: FiscalScope, now: Date, limit: number): Promise<FiscalBatchExportRow[]> {
    if (!scoped(scope)) return [];
    return (await this.rows<ExportDbRow>(tx, sql`${EXPORT_SELECT} WHERE ${deliveryScope('b', scope)} AND b.status = 'pronta' AND b.object_purged_at IS NULL AND b.object_key IS NOT NULL
      AND b.expires_at < ${now.toISOString()}::timestamptz ORDER BY b.expires_at, b.id LIMIT ${limit}`)).map(exportFrom);
  }

  async markExportPurged(tx: DatabaseTransaction, scope: FiscalScope, exportId: string, at: string): Promise<boolean> {
    const rows = await this.rows<{ id: string }>(tx, sql`UPDATE public.fiscal_batch_exports AS b SET object_purged_at = ${at}::timestamptz
      WHERE ${deliveryScope('b', scope)} AND b.id = ${exportId}::uuid AND b.status = 'pronta' AND b.object_purged_at IS NULL RETURNING b.id::text AS id`);
    return rows.length === 1;
  }

  async failExport(tx: DatabaseTransaction, scope: FiscalScope, exportId: string, failure: { status: 'pendente' | 'falhou'; errorCode: string; finishedAt: string }): Promise<boolean> {
    const rows = await this.rows<{ id: string }>(tx, sql`UPDATE public.fiscal_batch_exports AS b SET status = ${failure.status}, error_code = ${failure.errorCode},
        finished_at = ${failure.status === 'falhou' ? failure.finishedAt : null}::timestamptz
      WHERE ${deliveryScope('b', scope)} AND b.id = ${exportId}::uuid AND b.status = 'gerando' RETURNING b.id::text AS id`);
    return rows.length === 1;
  }
}
