/**
 * F4-F1: repositório das notas recebidas e dos cursores. Postgres com `dz23_app` no escopo da empresa
 * (`withTenantScope`, RLS ENABLE + FORCE). A chave, o modelo, o emitente, o estabelecimento, o emissor e o ambiente
 * nunca mudam (o banco só dá UPDATE nas colunas que mudam; o gatilho recusa "desbaixar" o XML). Sem DELETE.
 * Em memória: `in-memory-received.repository.ts`.
 */

import { sql } from 'drizzle-orm';

import { centsFromDb } from '../db-cents.js';
import { otherEnvironments, totalsEnvironment } from '../issuance/environment-totals.js';
import { addDays } from './manifestation-rules.js';
import { RECEIVED_SUPPLIER_LIMIT } from './received.types.js';

import type { SQL } from 'drizzle-orm';
import type { NoteAmountDue } from '../../../../shared/src/acquisition-reform.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FiscalArchiveReceived, FiscalFileRow, FiscalReceivedArchivePort } from '../archive/archive.types.js';
import type { FiscalReformTaxes } from '../issuance/fiscal-document.types.js';
import type { FiscalEnvironment, FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type {
  ReceivedReformTaxesView,
  ReceivedSupplierTotals,
  ReceivedSupplierTotalsQuery,
  ReceivedCursor,
  ReceivedDocument,
  ReceivedEstablishment,
  ReceivedFileView,
  ReceivedListQuery,
  ReceivedListResult,
  ReceivedManifestationStatus,
  ReceivedModel,
  ReceivedPayloadKind,
  ReceivedProviderStatus,
  ReceivedRow,
  ReceivedScope,
  ReceivedUpsertResult,
} from './received.types.js';

export interface FiscalReceivedRepository<Tx = unknown> {
  establishment(tx: Tx, scope: ReceivedScope, establishmentId: string): Promise<ReceivedEstablishment | null>;
  activeEstablishments(tx: Tx, scope: ReceivedScope): Promise<ReceivedEstablishment[]>;
  /** Cria o cursor se faltar e devolve-o travado para esta transação. */
  lockCursor(tx: Tx, scope: ReceivedScope, establishmentId: string, providerId: FiscalProviderId): Promise<ReceivedCursor>;
  findCursor(tx: Tx, scope: ReceivedScope, establishmentId: string, providerId?: FiscalProviderId): Promise<ReceivedCursor | null>;
  /** Grava o cursor só se ele ainda estiver em `expected` (outra rodada não andou antes). */
  saveCursor(tx: Tx, scope: ReceivedScope, cursor: ReceivedCursor, expected: string | null): Promise<boolean>;
  upsert(tx: Tx, row: ReceivedRow): Promise<ReceivedUpsertResult>;
  findByKey(tx: Tx, scope: ReceivedScope, accessKey: string): Promise<ReceivedRow | null>;
  findById(tx: Tx, scope: ReceivedScope, id: string): Promise<ReceivedRow | null>;
  markXmlDownloaded(tx: Tx, scope: ReceivedScope, id: string, at: string): Promise<void>;
  /** F4-SRV-TELAS (F): grava UMA vez o IBS/CBS lido do XML (`null` = lido, sem destaque); já lido não muda. */
  recordReformTaxes(tx: Tx, scope: ReceivedScope, id: string, taxes: FiscalReformTaxes | null, at: string): Promise<void>;
  /** FIX-CUSTO-2027: grava UMA vez o valor devido lido do XML; já lido não muda (o gatilho do banco também recusa). */
  recordAmountDue(tx: Tx, scope: ReceivedScope, id: string, due: NoteAmountDue): Promise<void>;
  /** F4-SRV-TELAS (F): soma por fornecedor no período, só de recebidas autorizadas com XML guardado. */
  supplierTotals(tx: Tx, scope: ReceivedScope, query: ReceivedSupplierTotalsQuery): Promise<ReceivedSupplierTotals>;
  /** Recebidos que o emissor já entrega completos e ainda sem XML guardado. */
  pendingXml(tx: Tx, scope: ReceivedScope, establishmentId: string, limit: number): Promise<ReceivedRow[]>;
  /** `now` (ISO): "vence em 7 dias" conta pelo dia civil no fuso de CADA estabelecimento (F4-F2). */
  list(tx: Tx, scope: ReceivedScope, query: ReceivedListQuery, now: string): Promise<ReceivedListResult>;
  listFiles(tx: Tx, scope: ReceivedScope, receivedId: string): Promise<ReceivedFileView[]>;
  /** F4-F2: o arquivo guardado DESTA nota recebida (com o caminho do objeto, que nunca sai do servidor). */
  findFile(tx: Tx, scope: ReceivedScope, receivedId: string, fileId: string): Promise<ReceivedStoredFile | null>;
}

/** Arquivo da nota recebida para o download (o caminho do objeto fica no servidor). */
export interface ReceivedStoredFile extends ReceivedFileView {
  objectKey: string;
  accessKey: string;
}

export interface FiscalReceivedBackend<Tx = unknown> {
  readonly repository: FiscalReceivedRepository<Tx>;
  /** Porta do arquivo fiscal (G1) para o `xml_recebido`. */
  readonly archivePort: FiscalReceivedArchivePort<Tx>;
  transaction<T>(scope: ReceivedScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

export function postgresFiscalReceivedBackend(database: DatabaseService): FiscalReceivedBackend<DatabaseTransaction> {
  const repository = new PostgresFiscalReceivedRepository();
  return {
    repository,
    archivePort: repository,
    transaction: (scope, work) => database.withTenantScope(scope, work),
  };
}

/** Data (AAAA-MM-DD) somada de dias (calendário civil). */
export function addCivilDays(date: string, days: number): string {
  return addDays(date, days);
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const scoped = (scope: ReceivedScope) => UUID.test(scope.tenantId) && UUID.test(scope.companyId);

type ReceivedDbRow = {
  id: string; tenant_id: string; company_id: string; establishment_id: string; provider_id: string; environment: string; model: string;
  access_key: string; nsu: string | null; issuer_cnpj: string; issuer_name: string | null; recipient_cnpj: string | null; total_cents: string | number | null;
  issued_at: string | null; provider_status: string; payload_kind: string; manifestation_status: string; manifestation_deadline: string | null;
  xml_downloaded: boolean; payable_document_id: string | null; product_import_id: string | null; first_seen_at: string; last_seen_at: string; created_by: string;
  reform_ibs_cents: string | number | null; reform_cbs_cents: string | number | null; reform_read_at: string | null;
  amount_due_source: string | null; amount_due_cents: string | number | null; time_zone: string;
};

/** Fuso do estabelecimento destinatário da linha `r` (F4-F2; a F1 usava São Paulo para todos). */
const RECEIVED_TIME_ZONE = sql.raw(`(SELECT e.time_zone FROM public.company_establishments AS e
  WHERE e.tenant_id = r.tenant_key AND e.company_id = r.company_key AND e.id = r.establishment_id)`);

const RECEIVED_SELECT = sql`SELECT r.id::text AS id, r.tenant_id::text AS tenant_id, r.company_id::text AS company_id, r.establishment_id::text AS establishment_id,
  r.provider_id, r.environment, r.model, r.access_key, r.nsu, r.issuer_cnpj, r.issuer_name, r.recipient_cnpj, r.total_cents, ${iso('r.issued_at')} AS issued_at,
  r.provider_status, r.payload_kind, r.manifestation_status, r.manifestation_deadline::text AS manifestation_deadline, r.xml_downloaded,
  r.payable_document_id::text AS payable_document_id, p.id::text AS product_import_id, ${iso('r.first_seen_at')} AS first_seen_at,
  ${iso('r.last_seen_at')} AS last_seen_at, r.created_by, r.reform_ibs_cents, r.reform_cbs_cents, ${iso('r.reform_read_at')} AS reform_read_at,
  r.amount_due_source, r.amount_due_cents, ${RECEIVED_TIME_ZONE} AS time_zone
  FROM public.fiscal_received_documents AS r
  LEFT JOIN public.fiscal_received_product_imports AS p ON p.tenant_id = r.tenant_key AND p.company_id = r.company_key AND p.access_key = r.access_key`;

/**
 * FIX-O7 (G-05): a nota já teve entrada de estoque — entrada pelo XML da F5-C3 (`purchase_xml_entries`, qualquer tipo, da MESMA
 * empresa e chave; só leitura) ou importação de produtos do caminho antigo (`fiscal_received_product_imports`).
 */
const ENTERED = sql`(EXISTS (SELECT 1 FROM public.purchase_xml_entries AS e
      WHERE e.tenant_id = r.tenant_key AND e.company_id = r.company_key AND e.access_key = r.access_key)
    OR EXISTS (SELECT 1 FROM public.fiscal_received_product_imports AS pi
      WHERE pi.tenant_id = r.tenant_key AND pi.company_id = r.company_key AND pi.access_key = r.access_key))`;

function receivedFrom(row: ReceivedDbRow): ReceivedRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, establishmentId: row.establishment_id, timeZone: row.time_zone, providerId: row.provider_id as FiscalProviderId,
    environment: row.environment as FiscalEnvironment, model: row.model as ReceivedModel, accessKey: row.access_key, nsu: row.nsu, issuerCnpj: row.issuer_cnpj,
    issuerName: row.issuer_name, recipientCnpj: row.recipient_cnpj, totalCents: row.total_cents === null ? null : centsFromDb(row.total_cents, 'recebidas.total_cents'), issuedAt: row.issued_at,
    providerStatus: row.provider_status as ReceivedProviderStatus, payloadKind: row.payload_kind as ReceivedPayloadKind,
    manifestationStatus: row.manifestation_status as ReceivedManifestationStatus, manifestationDeadline: row.manifestation_deadline,
    xmlDownloaded: row.xml_downloaded, payableDocumentId: row.payable_document_id, productImportId: row.product_import_id,
    firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, createdBy: row.created_by,
    reformReadAt: row.reform_read_at,
    reformRead: row.reform_ibs_cents === null || row.reform_cbs_cents === null ? null
      : { ibsCents: centsFromDb(row.reform_ibs_cents, 'recebidas.reform_ibs_cents'), cbsCents: centsFromDb(row.reform_cbs_cents, 'recebidas.reform_cbs_cents') },
    amountDueRead: receivedAmountDueFrom(row.amount_due_source, row.amount_due_cents),
  };
}

/** FIX-CUSTO-2027: o valor devido gravado (`vnf` não tem valor próprio). */
export function receivedAmountDueFrom(source: string | null, cents: string | number | null): NoteAmountDue | null {
  if (source === 'vnf') return { source, cents: null };
  return source === 'vnftot' || source === 'calculado' ? { source, cents: centsFromDb(cents, 'recebidas.amount_due_cents') } : null;
}

type CursorDbRow = {
  establishment_id: string; provider_id: string; cursor: string | null; last_checked_at: string | null; next_allowed_at: string | null;
  complete: boolean; gap_count: number; last_error_code: string | null;
};

const CURSOR_COLUMNS = sql`c.establishment_id::text AS establishment_id, c.provider_id, c.cursor, ${iso('c.last_checked_at')} AS last_checked_at,
  ${iso('c.next_allowed_at')} AS next_allowed_at, c.complete, c.gap_count, c.last_error_code`;

function cursorFrom(row: CursorDbRow): ReceivedCursor {
  return {
    establishmentId: row.establishment_id, providerId: row.provider_id as FiscalProviderId, cursor: row.cursor, lastCheckedAt: row.last_checked_at,
    nextAllowedAt: row.next_allowed_at, complete: row.complete, gapCount: Number(row.gap_count), lastErrorCode: row.last_error_code,
  };
}

type EstablishmentDbRow = { id: string; cnpj: string; is_head_office: boolean; active: boolean; time_zone: string };

type FileDbRow = { id: string; kind: string; event_id: string | null; sha256: string; size_bytes: number; created_at: string; object_key: string; access_key: string | null };

const FILE_SELECT = sql`SELECT f.id::text AS id, f.kind, f.event_id::text AS event_id, f.sha256, f.size_bytes, ${iso('f.created_at')} AS created_at,
  f.object_key, f.access_key FROM public.fiscal_document_files AS f`;

function fileViewFrom(row: FileDbRow): ReceivedFileView {
  return {
    id: row.id, kind: row.kind === 'xml_evento' ? 'xml_evento' : 'xml_recebido', eventId: row.event_id, sha256: row.sha256,
    sizeBytes: Number(row.size_bytes), createdAt: row.created_at,
  };
}

const receivedScope = (scope: ReceivedScope) => sql`r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid`;
const TO_MANIFEST =sql.raw(`(r.model = 'nfe' AND r.provider_status = 'autorizada' AND r.manifestation_status IN ('sem_manifestacao', 'ciencia'))`);

export class PostgresFiscalReceivedRepository implements FiscalReceivedRepository<DatabaseTransaction>, FiscalReceivedArchivePort<DatabaseTransaction> {
  private async rows<T>(tx: DatabaseTransaction, query: SQL): Promise<T[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as T[];
  }

  private establishmentFrom(row: EstablishmentDbRow): ReceivedEstablishment {
    return { id: row.id, cnpj: row.cnpj.toUpperCase().replace(/[^0-9A-Z]/gu, ''), isHeadOffice: row.is_head_office, active: row.active, timeZone: row.time_zone };
  }

  async establishment(tx: DatabaseTransaction, scope: ReceivedScope, establishmentId: string): Promise<ReceivedEstablishment | null> {
    if (!UUID.test(establishmentId)) return null;
    const [row] = await this.rows<EstablishmentDbRow>(tx, sql`SELECT e.id::text AS id, e.cnpj,
      e.is_head_office, e.active, e.time_zone FROM public.company_establishments AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${establishmentId}::uuid`);
    return row ? this.establishmentFrom(row) : null;
  }

  async activeEstablishments(tx: DatabaseTransaction, scope: ReceivedScope): Promise<ReceivedEstablishment[]> {
    const rows = await this.rows<EstablishmentDbRow>(tx, sql`SELECT e.id::text AS id, e.cnpj,
      e.is_head_office, e.active, e.time_zone FROM public.company_establishments AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.active ORDER BY e.is_head_office DESC, e.id`);
    return rows.map((row) => this.establishmentFrom(row));
  }

  async lockCursor(tx: DatabaseTransaction, scope: ReceivedScope, establishmentId: string, providerId: FiscalProviderId): Promise<ReceivedCursor> {
    await this.rows(tx, sql`INSERT INTO public.fiscal_received_cursors (tenant_id, company_id, establishment_id, provider_id)
      VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${establishmentId}::uuid, ${providerId}) ON CONFLICT DO NOTHING`);
    const [row] = await this.rows<CursorDbRow>(tx, sql`SELECT ${CURSOR_COLUMNS} FROM public.fiscal_received_cursors AS c
      WHERE c.tenant_id = ${scope.tenantId}::uuid AND c.company_id = ${scope.companyId}::uuid AND c.establishment_id = ${establishmentId}::uuid
        AND c.provider_id = ${providerId} FOR UPDATE`);
    if (!row) throw new Error('FISCAL_RECEIVED_CURSOR_MISSING');
    return cursorFrom(row);
  }

  async findCursor(tx: DatabaseTransaction, scope: ReceivedScope, establishmentId: string, providerId?: FiscalProviderId): Promise<ReceivedCursor | null> {
    if (!scoped(scope) || !UUID.test(establishmentId)) return null;
    const provider = providerId === undefined ? sql`` : sql` AND c.provider_id = ${providerId}`;
    const [row] = await this.rows<CursorDbRow>(tx, sql`SELECT ${CURSOR_COLUMNS} FROM public.fiscal_received_cursors AS c
      WHERE c.tenant_id = ${scope.tenantId}::uuid AND c.company_id = ${scope.companyId}::uuid AND c.establishment_id = ${establishmentId}::uuid${provider}
      ORDER BY c.updated_at DESC LIMIT 1`);
    return row ? cursorFrom(row) : null;
  }

  async saveCursor(tx: DatabaseTransaction, scope: ReceivedScope, cursor: ReceivedCursor, expected: string | null): Promise<boolean> {
    const updated = await this.rows<{ ok: number }>(tx, sql`UPDATE public.fiscal_received_cursors AS c SET cursor = ${cursor.cursor},
        last_checked_at = ${cursor.lastCheckedAt}::timestamptz, next_allowed_at = ${cursor.nextAllowedAt}::timestamptz, complete = ${cursor.complete},
        gap_count = ${cursor.gapCount}, last_error_code = ${cursor.lastErrorCode}, updated_at = pg_catalog.now()
      WHERE c.tenant_id = ${scope.tenantId}::uuid AND c.company_id = ${scope.companyId}::uuid AND c.establishment_id = ${cursor.establishmentId}::uuid
        AND c.provider_id = ${cursor.providerId} AND c.cursor IS NOT DISTINCT FROM ${expected}
      RETURNING 1 AS ok`);
    return updated.length === 1;
  }

  async upsert(tx: DatabaseTransaction, row: ReceivedRow): Promise<ReceivedUpsertResult> {
    // A chave é única por empresa: replay atualiza só o que o emissor informa de novo, e só no MESMO estabelecimento.
    const result = await this.rows<{ inserted: boolean }>(tx, sql`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id,
        provider_id, environment, model, access_key, nsu, issuer_cnpj, issuer_name, recipient_cnpj, total_cents, issued_at, provider_status, payload_kind,
        manifestation_status, manifestation_deadline, first_seen_at, last_seen_at, created_by)
      VALUES (${row.id}::uuid, ${row.tenantId}::uuid, ${row.companyId}::uuid, ${row.establishmentId}::uuid, ${row.providerId}, ${row.environment}, ${row.model},
        ${row.accessKey}, ${row.nsu}, ${row.issuerCnpj}, ${row.issuerName}, ${row.recipientCnpj}, ${row.totalCents}, ${row.issuedAt}::timestamptz,
        ${row.providerStatus}, ${row.payloadKind}, ${row.manifestationStatus}, ${row.manifestationDeadline}::date, ${row.firstSeenAt}::timestamptz,
        ${row.lastSeenAt}::timestamptz, ${row.createdBy})
      ON CONFLICT (tenant_id, company_id, access_key) DO UPDATE SET
        nsu = COALESCE(EXCLUDED.nsu, fiscal_received_documents.nsu),
        issuer_name = COALESCE(EXCLUDED.issuer_name, fiscal_received_documents.issuer_name),
        recipient_cnpj = COALESCE(EXCLUDED.recipient_cnpj, fiscal_received_documents.recipient_cnpj),
        total_cents = COALESCE(EXCLUDED.total_cents, fiscal_received_documents.total_cents),
        issued_at = COALESCE(EXCLUDED.issued_at, fiscal_received_documents.issued_at),
        provider_status = EXCLUDED.provider_status,
        payload_kind = CASE WHEN fiscal_received_documents.payload_kind = 'completo' THEN 'completo' ELSE EXCLUDED.payload_kind END,
        manifestation_status = CASE WHEN EXCLUDED.manifestation_status = 'sem_manifestacao' THEN fiscal_received_documents.manifestation_status
                                    ELSE EXCLUDED.manifestation_status END,
        manifestation_deadline = COALESCE(EXCLUDED.manifestation_deadline, fiscal_received_documents.manifestation_deadline),
        last_seen_at = EXCLUDED.last_seen_at,
        updated_at = pg_catalog.now(),
        updated_by = EXCLUDED.created_by
      WHERE fiscal_received_documents.establishment_id = EXCLUDED.establishment_id
        AND fiscal_received_documents.provider_id = EXCLUDED.provider_id
        AND fiscal_received_documents.environment = EXCLUDED.environment
      RETURNING (xmax = 0) AS inserted`);
    if (result.length === 0) return 'conflict';
    return result[0]!.inserted ? 'inserted' : 'updated';
  }

  async findByKey(tx: DatabaseTransaction, scope: ReceivedScope, accessKey: string): Promise<ReceivedRow | null> {
    if (!scoped(scope)) return null;
    const [row] = await this.rows<ReceivedDbRow>(tx, sql`${RECEIVED_SELECT} WHERE ${receivedScope(scope)} AND r.access_key = ${accessKey}`);
    return row ? receivedFrom(row) : null;
  }

  async findById(tx: DatabaseTransaction, scope: ReceivedScope, id: string): Promise<ReceivedRow | null> {
    if (!scoped(scope) || !UUID.test(id)) return null;
    const [row] = await this.rows<ReceivedDbRow>(tx, sql`${RECEIVED_SELECT} WHERE ${receivedScope(scope)} AND r.id = ${id}::uuid`);
    return row ? receivedFrom(row) : null;
  }

  async markXmlDownloaded(tx: DatabaseTransaction, scope: ReceivedScope, id: string, at: string): Promise<void> {
    await this.rows(tx, sql`UPDATE public.fiscal_received_documents AS r SET xml_downloaded = true, payload_kind = 'completo',
      updated_at = ${at}::timestamptz WHERE ${receivedScope(scope)} AND r.id = ${id}::uuid`);
  }

  async recordReformTaxes(tx: DatabaseTransaction, scope: ReceivedScope, id: string, taxes: FiscalReformTaxes | null, at: string): Promise<void> {
    if (!scoped(scope) || !UUID.test(id)) return;
    await this.rows(tx, sql`UPDATE public.fiscal_received_documents AS r SET reform_ibs_cents = ${taxes?.ibsCents ?? null},
        reform_cbs_cents = ${taxes?.cbsCents ?? null}, reform_read_at = ${at}::timestamptz, updated_at = ${at}::timestamptz
      WHERE ${receivedScope(scope)} AND r.id = ${id}::uuid AND r.reform_read_at IS NULL`);
  }

  async recordAmountDue(tx: DatabaseTransaction, scope: ReceivedScope, id: string, due: NoteAmountDue): Promise<void> {
    if (!scoped(scope) || !UUID.test(id)) return;
    await this.rows(tx, sql`UPDATE public.fiscal_received_documents AS r SET amount_due_source = ${due.source}, amount_due_cents = ${due.cents}
      WHERE ${receivedScope(scope)} AND r.id = ${id}::uuid AND r.amount_due_source IS NULL`);
  }

  async supplierTotals(tx: DatabaseTransaction, scope: ReceivedScope, query: ReceivedSupplierTotalsQuery): Promise<ReceivedSupplierTotals> {
    const empty = { documents: 0, totalCents: 0, ibsCents: 0, cbsCents: 0, unreadDocuments: 0 };
    if (!scoped(scope)) return { items: [], totals: empty, environment: null, otherEnvironments: [], informative: true };
    const filters: SQL[] = [receivedScope(scope), sql`r.xml_downloaded`, sql`r.provider_status = 'autorizada'`];
    if (query.establishmentId) filters.push(UUID.test(query.establishmentId) ? sql`r.establishment_id = ${query.establishmentId}::uuid` : sql`false`);
    if (query.from) filters.push(sql`(r.issued_at AT TIME ZONE ${RECEIVED_TIME_ZONE})::date >= ${query.from}::date`);
    if (query.to) filters.push(sql`(r.issued_at AT TIME ZONE ${RECEIVED_TIME_ZONE})::date <= ${query.to}::date`);
    // FIX-CODEX-O6 (D1): a soma é de UM ambiente só (o pedido, ou o mais real com recebida nos filtros).
    const present = await this.rows<{ environment: FiscalEnvironment }>(tx, sql`SELECT DISTINCT r.environment
      FROM public.fiscal_received_documents AS r WHERE ${sql.join(filters, sql` AND `)}`);
    const presentEnvironments = present.map((row) => row.environment);
    const environment = totalsEnvironment(query.environment, presentEnvironments);
    filters.push(environment === null ? sql`false` : sql`r.environment = ${environment}`);
    const where = sql.join(filters, sql` AND `);
    const sums = sql`pg_catalog.count(*)::int AS documents, COALESCE(pg_catalog.sum(r.total_cents), 0)::text AS total_cents,
      COALESCE(pg_catalog.sum(r.reform_ibs_cents), 0)::text AS ibs_cents, COALESCE(pg_catalog.sum(r.reform_cbs_cents), 0)::text AS cbs_cents,
      pg_catalog.count(*) FILTER (WHERE r.reform_read_at IS NULL)::int AS unread`;
    type SumRow = { documents: number; total_cents: string; ibs_cents: string; cbs_cents: string; unread: number };
    const sumsOf = (row: SumRow | undefined) => ({
      // Achado 7 (Codex, TRADUTOR-2): soma bigint lida como texto; fora do inteiro seguro → erro explícito, nunca Number calado.
      documents: Number(row?.documents ?? 0), totalCents: centsFromDb(row?.total_cents, 'recebidas.fornecedores.total_cents'),
      ibsCents: centsFromDb(row?.ibs_cents, 'recebidas.fornecedores.ibs_cents'), cbsCents: centsFromDb(row?.cbs_cents, 'recebidas.fornecedores.cbs_cents'),
      unreadDocuments: Number(row?.unread ?? 0),
    });
    const items = await this.rows<SumRow & { issuer_cnpj: string; issuer_name: string | null }>(tx, sql`SELECT r.issuer_cnpj,
        (pg_catalog.array_agg(r.issuer_name ORDER BY r.issued_at DESC NULLS LAST) FILTER (WHERE r.issuer_name IS NOT NULL))[1] AS issuer_name, ${sums}
      FROM public.fiscal_received_documents AS r WHERE ${where}
      GROUP BY r.issuer_cnpj
      ORDER BY COALESCE(pg_catalog.sum(r.reform_ibs_cents), 0) + COALESCE(pg_catalog.sum(r.reform_cbs_cents), 0) DESC, r.issuer_cnpj
      LIMIT ${RECEIVED_SUPPLIER_LIMIT}`);
    const [totals] = await this.rows<SumRow>(tx, sql`SELECT ${sums} FROM public.fiscal_received_documents AS r WHERE ${where}`);
    return {
      items: items.map((row) => ({ issuerCnpj: row.issuer_cnpj, issuerName: row.issuer_name, ...sumsOf(row) })),
      totals: sumsOf(totals),
      environment,
      otherEnvironments: otherEnvironments(environment, presentEnvironments),
      informative: true,
    };
  }

  async pendingXml(tx: DatabaseTransaction, scope: ReceivedScope, establishmentId: string, limit: number): Promise<ReceivedRow[]> {
    if (!scoped(scope) || !UUID.test(establishmentId)) return [];
    const rows = await this.rows<ReceivedDbRow>(tx, sql`${RECEIVED_SELECT} WHERE ${receivedScope(scope)} AND r.establishment_id = ${establishmentId}::uuid
      AND r.payload_kind = 'completo' AND NOT r.xml_downloaded ORDER BY r.first_seen_at, r.id LIMIT ${limit}`);
    return rows.map(receivedFrom);
  }

  async list(tx: DatabaseTransaction, scope: ReceivedScope, query: ReceivedListQuery, now: string): Promise<ReceivedListResult> {
    if (!scoped(scope)) return { items: [], total: 0, counters: { toManifest: 0, dueIn7Days: 0 } };
    // Hoje no fuso do estabelecimento de cada nota (F4-F2; pendência da F1).
    const today = sql`((${now}::timestamptz AT TIME ZONE ${RECEIVED_TIME_ZONE})::date)`;
    const due = sql`(${TO_MANIFEST} AND r.manifestation_deadline BETWEEN ${today} AND ${today} + 7)`;
    const filters: SQL[] = [receivedScope(scope)];
    if (query.establishmentId) filters.push(UUID.test(query.establishmentId) ? sql`r.establishment_id = ${query.establishmentId}::uuid` : sql`false`);
    if (query.model) filters.push(sql`r.model = ${query.model}`);
    if (query.providerStatus) filters.push(sql`r.provider_status = ${query.providerStatus}`);
    if (query.manifestation === 'a_manifestar') filters.push(TO_MANIFEST);
    else if (query.manifestation === 'vence_7_dias') filters.push(due);
    else if (query.manifestation) filters.push(sql`r.manifestation_status = ${query.manifestation}`);
    if (query.from) filters.push(sql`(r.issued_at AT TIME ZONE ${RECEIVED_TIME_ZONE})::date >= ${query.from}::date`);
    if (query.to) filters.push(sql`(r.issued_at AT TIME ZONE ${RECEIVED_TIME_ZONE})::date <= ${query.to}::date`);
    if (query.search) {
      const term = `%${query.search.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;
      filters.push(sql`(r.access_key LIKE ${term} OR r.issuer_cnpj LIKE ${term} OR r.issuer_name ILIKE ${term})`);
    }
    if (query.hasXml !== undefined) filters.push(sql`r.xml_downloaded = ${query.hasXml}`);
    if (query.payable !== undefined) filters.push(query.payable === 'com' ? sql`r.payable_document_id IS NOT NULL` : sql`r.payable_document_id IS NULL`);
    if (query.entered !== undefined) filters.push(query.entered === 'sim' ? ENTERED : sql`NOT ${ENTERED}`);
    const where = sql.join(filters, sql` AND `);
    const items = await this.rows<ReceivedDbRow>(tx, sql`${RECEIVED_SELECT} WHERE ${where}
      ORDER BY r.issued_at DESC NULLS LAST, r.first_seen_at DESC, r.id LIMIT ${query.limit ?? 50} OFFSET ${query.offset ?? 0}`);
    const [total] = await this.rows<{ n: number }>(tx, sql`SELECT pg_catalog.count(*)::int AS n FROM public.fiscal_received_documents AS r WHERE ${where}`);
    const [counters] = await this.rows<{ to_manifest: number; due: number }>(tx, sql`SELECT
        pg_catalog.count(*) FILTER (WHERE ${TO_MANIFEST})::int AS to_manifest, pg_catalog.count(*) FILTER (WHERE ${due})::int AS due
      FROM public.fiscal_received_documents AS r WHERE ${receivedScope(scope)}`);
    return {
      items: items.map((row) => toReceivedView(receivedFrom(row))),
      total: Number(total?.n ?? 0),
      counters: { toManifest: Number(counters?.to_manifest ?? 0), dueIn7Days: Number(counters?.due ?? 0) },
    };
  }

  async listFiles(tx: DatabaseTransaction, scope: ReceivedScope, receivedId: string): Promise<ReceivedFileView[]> {
    if (!scoped(scope) || !UUID.test(receivedId)) return [];
    const rows = await this.rows<FileDbRow>(tx, sql`${FILE_SELECT}
      WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid AND f.received_id = ${receivedId}::uuid
        AND f.kind = ANY (ARRAY['xml_recebido', 'xml_evento']) ORDER BY f.created_at, f.kind, f.id`);
    return rows.map((row) => fileViewFrom(row));
  }

  async findFile(tx: DatabaseTransaction, scope: ReceivedScope, receivedId: string, fileId: string): Promise<ReceivedStoredFile | null> {
    if (!scoped(scope) || !UUID.test(receivedId) || !UUID.test(fileId)) return null;
    const [row] = await this.rows<FileDbRow>(tx, sql`${FILE_SELECT}
      WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid AND f.received_id = ${receivedId}::uuid AND f.id = ${fileId}::uuid
        AND f.kind = ANY (ARRAY['xml_recebido', 'xml_evento'])`);
    return row ? { ...fileViewFrom(row), objectKey: row.object_key, accessKey: row.access_key ?? '' } : null;
  }

  /* ------------------------------------------- porta do arquivo fiscal (G1) ------------------------------------------- */

  async findReceived(tx: DatabaseTransaction, scope: ReceivedScope, receivedId: string): Promise<FiscalArchiveReceived | null> {
    const row = await this.findById(tx, scope, receivedId);
    if (!row) return null;
    const establishment = await this.establishment(tx, scope, row.establishmentId);
    if (!establishment) return null;
    return archiveReceivedOf(row, establishment.timeZone);
  }

  async findStoredReceived(tx: DatabaseTransaction, scope: ReceivedScope, key: { receivedId: string; sha256: string }): Promise<FiscalFileRow | null> {
    if (!scoped(scope) || !UUID.test(key.receivedId)) return null;
    const [row] = await this.rows<{
      id: string; event_id: string | null; sha256: string; size_bytes: number; source: string; environment: string; establishment_id: string; competence: string;
      access_key: string | null; retention_policy_version: number; object_key: string; created_by: string; created_at: string;
    }>(tx, sql`SELECT f.id::text AS id, f.event_id::text AS event_id, f.sha256, f.size_bytes, f.source, f.environment, f.establishment_id::text AS establishment_id,
        f.competence, f.access_key, f.retention_policy_version, f.object_key, f.created_by, ${iso('f.created_at')} AS created_at
      FROM public.fiscal_document_files AS f
      WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid AND f.received_id = ${key.receivedId}::uuid
        AND f.kind = 'xml_recebido' AND f.sha256 = ${key.sha256}`);
    if (!row) return null;
    return {
      id: row.id, tenantId: scope.tenantId, companyId: scope.companyId, documentId: null, receivedId: key.receivedId, eventId: null, kind: 'xml_recebido',
      pdfKind: null, sha256: row.sha256, sizeBytes: Number(row.size_bytes), contentType: 'application/xml', source: row.source as FiscalProviderId,
      environment: row.environment as FiscalEnvironment, establishmentId: row.establishment_id, competence: row.competence, accessKey: row.access_key,
      origin: null, retentionClass: 'nota_fiscal', retentionPolicyVersion: Number(row.retention_policy_version), objectKey: row.object_key,
      createdBy: row.created_by, createdAt: row.created_at, originOwnerId: null,
    };
  }
}

/**
 * Competência (AAAA-MM) do recebido: a emissão (senão a primeira captura) no fuso do ESTABELECIMENTO destinatário
 * (FIX-DS-B, B-11; ADR-0004 §2.1). O gatilho do banco (20261210001222) carimba a mesma competência no arquivo fiscal.
 */
export function receivedCompetence(row: Pick<ReceivedRow, 'issuedAt' | 'firstSeenAt'>, timeZone: string): string {
  const instant = new Date(row.issuedAt ?? row.firstSeenAt);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).format(instant);
  return parts.slice(0, 7);
}

export function archiveReceivedOf(row: ReceivedRow, timeZone: string): FiscalArchiveReceived {
  return {
    id: row.id, model: row.model, providerId: row.providerId, environment: row.environment, establishmentId: row.establishmentId,
    accessKey: row.accessKey, issuerCnpj: row.issuerCnpj, competence: receivedCompetence(row, timeZone),
  };
}

/** F4-SRV-TELAS (F): situação do IBS/CBS lido do XML guardado (o mesmo para o banco e a memória). */
export function reformTaxesView(row: Pick<ReceivedRow, 'reformReadAt' | 'reformRead'>): ReceivedReformTaxesView {
  if (!row.reformReadAt) return { status: 'nao_lido', ibsCents: null, cbsCents: null };
  if (!row.reformRead) return { status: 'sem_destaque', ibsCents: null, cbsCents: null };
  return { status: 'lido', ibsCents: row.reformRead.ibsCents, cbsCents: row.reformRead.cbsCents };
}

/** O que a API mostra: sem o escopo nem o autor técnico; com o IBS/CBS lido do XML. */
export function toReceivedView(row: ReceivedRow): ReceivedDocument {
  const { tenantId: _tenant, companyId: _company, createdBy: _author, reformReadAt: _readAt, reformRead: _read, amountDueRead, ...view } = row;
  return { ...view, reformTaxes: reformTaxesView(row), ...(amountDueRead && amountDueRead.source !== 'vnf' ? { amountDue: { ...amountDueRead } } : {}) };
}
