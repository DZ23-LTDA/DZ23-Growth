/**
 * F4-G1: repositório do arquivo fiscal. Postgres com `dz23_app` no escopo da empresa (`withTenantScope`, RLS) — a
 * tabela `public.fiscal_document_files` é só-inserção e o gatilho `f4_fiscal_file_stamp` carimba, pela nota, o
 * estabelecimento, o ambiente, a chave, a origem, a competência, o tipo do PDF e a versão da política `nota_fiscal`
 * (o que o app manda nesses campos é sobrescrito). Em memória: `in-memory-archive.repository.ts`.
 */

import { sql } from 'drizzle-orm';

import { ARCHIVED_EVENT_KINDS, LEGACY_ARCHIVED_EVENT_KINDS } from './archive.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { DocumentKind, FiscalEnvironment, FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type {
  FiscalArchiveDocument,
  FiscalArchiveEventRef,
  FiscalArchiveNumberVoid,
  FiscalFileKind,
  FiscalFileRow,
  FiscalPdfKind,
  FiscalRetentionPolicy,
} from './archive.types.js';

export interface FiscalStoredFileKey {
  documentId: string;
  kind: FiscalFileKind;
  eventId: string | null;
  sha256: string;
}

/**
 * O que falta guardar: o XML autorizado ou o XML de um evento registrado da nota; FIX-DS-B (B-01) o PDF da nota autorizada que
 * já tem o XML; FIX-DS-B (item 3) o XML da inutilização homologada. `attempts` = tentativas já feitas (recuo e desistência).
 */
export type FiscalPendingArchive =
  | { document: FiscalArchiveDocument; missing: 'xml_autorizado' }
  | { document: FiscalArchiveDocument; missing: 'xml_evento'; event: { id: string; kind: string; sequence: number } }
  | { document: FiscalArchiveDocument; missing: 'pdf'; attempts: number }
  | { numberVoid: FiscalArchiveNumberVoid; missing: 'xml_inutilizacao'; attempts: number };

/** FIX-DS-B (B-01): uma tentativa da rotina (PDF da nota ou XML da inutilização). */
export interface FiscalArchiveAttempt {
  target: { documentId: string } | { numberVoidId: string };
  fileKind: 'pdf' | 'xml_inutilizacao';
  attempts: number;
  nextAttemptAt: string;
  /** O emissor não oferece o arquivo (ou a rotina desistiu): não repesca mais. */
  unavailable: boolean;
  errorCode: string | null;
  at: string;
}

export interface FiscalArchiveRepository<Tx = unknown> {
  findDocument(tx: Tx, scope: FiscalScope, documentId: string, owner?: string): Promise<FiscalArchiveDocument | null>;
  establishmentCnpj(tx: Tx, scope: FiscalScope, establishmentId: string): Promise<string | null>;
  findEvent(tx: Tx, scope: FiscalScope, documentId: string, eventId: string): Promise<FiscalArchiveEventRef | null>;
  findStored(tx: Tx, scope: FiscalScope, key: FiscalStoredFileKey): Promise<FiscalFileRow | null>;
  /** false = já havia a mesma linha (corrida): quem chama relê com `findStored`. */
  insertFile(tx: Tx, row: FiscalFileRow): Promise<boolean>;
  getFile(tx: Tx, scope: FiscalScope, fileId: string, owner?: string): Promise<FiscalFileRow | null>;
  listFiles(tx: Tx, scope: FiscalScope, documentId: string): Promise<FiscalFileRow[]>;
  /** `now` (ISO): o PDF e o XML da inutilização só voltam depois da próxima tentativa marcada (e nunca se `unavailable`). */
  pending(tx: Tx, scope: FiscalScope, limit: number, now: string): Promise<FiscalPendingArchive[]>;
  /** FIX-DS-B (item 3): a inutilização desta empresa (com o fuso do estabelecimento). */
  findNumberVoid(tx: Tx, scope: FiscalScope, numberVoidId: string): Promise<FiscalArchiveNumberVoid | null>;
  findStoredVoid(tx: Tx, scope: FiscalScope, key: { numberVoidId: string; sha256: string }): Promise<FiscalFileRow | null>;
  /** FIX-DS-B (B-01): grava (ou atualiza) a tentativa da rotina. */
  recordAttempt(tx: Tx, scope: FiscalScope, attempt: FiscalArchiveAttempt): Promise<void>;
  /** Datas do fato (AAAA-MM-DD) dos arquivos fiscais com este caminho de objeto ou este conteúdo (sha256). */
  retentionFacts(tx: Tx, scope: FiscalScope, target: { objectKey: string; sha256: string }): Promise<string[]>;
  currentPolicy(tx: Tx): Promise<FiscalRetentionPolicy>;
}

export interface FiscalArchiveBackend<Tx = unknown> {
  readonly repository: FiscalArchiveRepository<Tx>;
  transaction<T>(scope: FiscalScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

export function postgresFiscalArchiveBackend(database: DatabaseService): FiscalArchiveBackend<DatabaseTransaction> {
  return {
    repository: new PostgresFiscalArchiveRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
  };
}

/** Sem política gravada: a leitura mais conservadora (nunca expira). */
export const CONSERVATIVE_RETENTION_POLICY: FiscalRetentionPolicy = Object.freeze({
  version: 1, aValidar: true, rule: 'fim_do_ano', amount: 5, afterPeriod: 'a_definir',
});

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const scoped = (scope: FiscalScope) => UUID.test(scope.tenantId) && UUID.test(scope.companyId);

type DocumentDbRow = {
  id: string; type: string; canonical_status: string; environment: string; provider_id: string; establishment_id: string; reference: string;
  access_key: string | null; number: string | null; verification_code: string | null; protocol: string | null; fact_date: string;
  authorized_at: string | null; updated_at: string; origin_kind: string; origin_id: string; origin_owner_id: string;
};

const DOCUMENT_COLUMNS = sql`d.id::text AS id, d.type, d.canonical_status, d.environment, d.provider_id, d.establishment_id::text AS establishment_id,
  d.reference, d.access_key, d.number, d.verification_code, d.protocol, d.fact_date::text AS fact_date, ${iso('d.authorized_at')} AS authorized_at,
  ${iso('d.updated_at')} AS updated_at, d.origin_kind, d.origin_id, d.origin_owner_id`;

function documentFrom(row: DocumentDbRow): FiscalArchiveDocument {
  return {
    id: row.id, type: row.type as DocumentKind, status: row.canonical_status, environment: row.environment as FiscalEnvironment,
    providerId: row.provider_id as FiscalProviderId, establishmentId: row.establishment_id, reference: row.reference, accessKey: row.access_key,
    number: row.number, verificationCode: row.verification_code, protocol: row.protocol, factDate: row.fact_date, authorizedAt: row.authorized_at,
    updatedAt: row.updated_at, origin: { kind: row.origin_kind as FiscalArchiveDocument['origin']['kind'], id: row.origin_id }, originOwnerId: row.origin_owner_id,
  };
}

type FileDbRow = {
  id: string; tenant_id: string; company_id: string; document_id: string | null; received_id: string | null; event_id: string | null; kind: string;
  pdf_kind: string | null; sha256: string; size_bytes: number; content_type: string; source: string; environment: string; establishment_id: string;
  competence: string; access_key: string | null; origin_kind: string | null; origin_id: string | null; retention_class: string;
  retention_policy_version: number; object_key: string; created_by: string; created_at: string; origin_owner_id: string | null; number_void_id: string | null;
};

const FILE_SELECT = sql`SELECT f.id::text AS id, f.tenant_id::text AS tenant_id, f.company_id::text AS company_id, f.document_id::text AS document_id,
  f.received_id::text AS received_id, f.event_id::text AS event_id, f.kind, f.pdf_kind, f.sha256, f.size_bytes, f.content_type, f.source, f.environment,
  f.establishment_id::text AS establishment_id, f.competence, f.access_key, f.origin_kind, f.origin_id, f.retention_class, f.retention_policy_version,
  f.object_key, f.created_by, ${iso('f.created_at')} AS created_at, d.origin_owner_id, f.number_void_id::text AS number_void_id
  FROM public.fiscal_document_files AS f
  LEFT JOIN public.fiscal_documents AS d ON d.tenant_id = f.tenant_id AND d.company_id = f.company_id AND d.id = f.document_id`;

function fileFrom(row: FileDbRow): FiscalFileRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, documentId: row.document_id, receivedId: row.received_id, eventId: row.event_id,
    kind: row.kind as FiscalFileKind, pdfKind: row.pdf_kind as FiscalPdfKind | null, sha256: row.sha256, sizeBytes: Number(row.size_bytes),
    contentType: row.content_type as FiscalFileRow['contentType'], source: row.source as FiscalProviderId, environment: row.environment as FiscalEnvironment,
    establishmentId: row.establishment_id, competence: row.competence, accessKey: row.access_key,
    origin: row.origin_kind && row.origin_id ? { kind: row.origin_kind as FiscalArchiveDocument['origin']['kind'], id: row.origin_id } : null,
    retentionClass: 'nota_fiscal', retentionPolicyVersion: Number(row.retention_policy_version), objectKey: row.object_key, createdBy: row.created_by,
    createdAt: row.created_at, originOwnerId: row.origin_owner_id, numberVoidId: row.number_void_id ?? null,
  };
}

const fileScope = (scope: FiscalScope) => sql`f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid`;

type VoidDbRow = {
  id: string; model: string; series: string; number_from: number; number_to: number; state: string; protocol: string | null; provider_id: string;
  environment: string; establishment_id: string; registered_at: string | null; time_zone: string;
};

const VOID_COLUMNS = sql`v.id::text AS id, v.model, v.series, v.number_from, v.number_to, v.state, v.protocol, v.provider_id, v.environment,
  v.establishment_id::text AS establishment_id, ${iso('v.registered_at')} AS registered_at, e.time_zone`;

function voidFrom(row: VoidDbRow): FiscalArchiveNumberVoid {
  return {
    id: row.id, model: row.model as FiscalArchiveNumberVoid['model'], series: row.series, from: Number(row.number_from), to: Number(row.number_to), state: row.state,
    protocol: row.protocol, providerId: row.provider_id as FiscalProviderId, environment: row.environment as FiscalEnvironment, establishmentId: row.establishment_id,
    registeredAt: row.registered_at, timeZone: row.time_zone,
  };
}
const AUTHORIZED_FAMILY = sql.raw(`ARRAY['autorizada', 'cancelamento_pendente', 'cancelada']`);

/** Lista FIXA do código (tipos de evento, só [a-z_]) como ARRAY de texto; nunca dado de fora. */
function sqlTextArray(values: readonly string[]): SQL {
  if (values.length === 0 || values.some((value) => !/^[a-z_]{2,40}$/u.test(value))) throw new Error('FISCAL_ARCHIVE_EVENT_KINDS_INVALID');
  return sql.raw(`ARRAY[${values.map((value) => `'${value}'`).join(', ')}]::text[]`);
}

export class PostgresFiscalArchiveRepository implements FiscalArchiveRepository<DatabaseTransaction> {
  private async rows<T>(tx: DatabaseTransaction, query: SQL): Promise<T[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as T[];
  }

  async findDocument(tx: DatabaseTransaction, scope: FiscalScope, documentId: string, owner?: string): Promise<FiscalArchiveDocument | null> {
    if (!scoped(scope) || !UUID.test(documentId)) return null;
    const ownerWhere = owner === undefined ? sql`` : sql` AND d.origin_owner_id = ${owner}`;
    const [row] = await this.rows<DocumentDbRow>(tx, sql`SELECT ${DOCUMENT_COLUMNS} FROM public.fiscal_documents AS d
      WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.model_version = 2 AND d.id = ${documentId}::uuid${ownerWhere}`);
    return row ? documentFrom(row) : null;
  }

  async establishmentCnpj(tx: DatabaseTransaction, scope: FiscalScope, establishmentId: string): Promise<string | null> {
    if (!UUID.test(establishmentId)) return null;
    const [row] = await this.rows<{ cnpj: string }>(tx, sql`SELECT e.cnpj FROM public.company_establishments AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${establishmentId}::uuid`);
    return row ? row.cnpj.toUpperCase().replace(/[^0-9A-Z]/gu, '') : null;
  }

  async findEvent(tx: DatabaseTransaction, scope: FiscalScope, documentId: string, eventId: string): Promise<FiscalArchiveEventRef | null> {
    if (!scoped(scope) || !UUID.test(documentId) || !UUID.test(eventId)) return null;
    const [row] = await this.rows<{ id: string; document_id: string; kind: string; sequence: number; result: string }>(tx, sql`SELECT e.id::text AS id,
      e.document_id::text AS document_id, e.kind, e.sequence, e.result FROM public.fiscal_document_events AS e
      WHERE e.tenant_id = ${scope.tenantId}::uuid AND e.company_id = ${scope.companyId}::uuid AND e.document_id = ${documentId}::uuid AND e.id = ${eventId}::uuid`);
    return row ? { id: row.id, documentId: row.document_id, kind: row.kind, sequence: Number(row.sequence), result: row.result } : null;
  }

  async findStored(tx: DatabaseTransaction, scope: FiscalScope, key: FiscalStoredFileKey): Promise<FiscalFileRow | null> {
    if (!scoped(scope) || !UUID.test(key.documentId)) return null;
    const [row] = await this.rows<FileDbRow>(tx, sql`${FILE_SELECT} WHERE ${fileScope(scope)} AND f.document_id = ${key.documentId}::uuid
      AND f.kind = ${key.kind} AND f.event_id IS NOT DISTINCT FROM ${key.eventId}::uuid AND f.sha256 = ${key.sha256}`);
    return row ? fileFrom(row) : null;
  }

  async insertFile(tx: DatabaseTransaction, row: FiscalFileRow): Promise<boolean> {
    // Estabelecimento, ambiente, chave, origem, competência, tipo do PDF, classe e versão da guarda: o gatilho carimba pela nota.
    const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, document_id, received_id,
      number_void_id, event_id, kind, pdf_kind, source, environment, establishment_id, competence, access_key, origin_kind, origin_id, object_key, content_type,
      size_bytes, sha256, retention_class, retention_policy_version, created_by)
      VALUES (${row.id}::uuid, ${row.tenantId}::uuid, ${row.companyId}::uuid, ${row.documentId}::uuid, ${row.receivedId}::uuid, ${row.numberVoidId ?? null}::uuid, ${row.eventId}::uuid,
        ${row.kind}, ${row.pdfKind}, ${row.source}, ${row.environment}, ${row.establishmentId}::uuid, ${row.competence}, ${row.accessKey},
        ${row.origin?.kind ?? null}, ${row.origin?.id ?? null}, ${row.objectKey}, ${row.contentType}, ${row.sizeBytes}, ${row.sha256},
        ${row.retentionClass}, ${row.retentionPolicyVersion}, ${row.createdBy})
      ON CONFLICT DO NOTHING RETURNING id::text AS id`);
    return inserted.length === 1;
  }

  async getFile(tx: DatabaseTransaction, scope: FiscalScope, fileId: string, owner?: string): Promise<FiscalFileRow | null> {
    if (!scoped(scope) || !UUID.test(fileId)) return null;
    const ownerWhere = owner === undefined ? sql`` : sql` AND d.origin_owner_id = ${owner}`;
    const [row] = await this.rows<FileDbRow>(tx, sql`${FILE_SELECT} WHERE ${fileScope(scope)} AND f.id = ${fileId}::uuid${ownerWhere}`);
    return row ? fileFrom(row) : null;
  }

  async listFiles(tx: DatabaseTransaction, scope: FiscalScope, documentId: string): Promise<FiscalFileRow[]> {
    if (!scoped(scope) || !UUID.test(documentId)) return [];
    const rows = await this.rows<FileDbRow>(tx, sql`${FILE_SELECT} WHERE ${fileScope(scope)} AND f.document_id = ${documentId}::uuid
      ORDER BY f.created_at, f.kind, f.id`);
    return rows.map(fileFrom);
  }

  async pending(tx: DatabaseTransaction, scope: FiscalScope, limit: number, now: string): Promise<FiscalPendingArchive[]> {
    if (!scoped(scope)) return [];
    const base = await this.pendingXml(tx, scope, limit);
    if (base.length >= limit) return base;
    // FIX-DS-B (B-01): PDF da nota autorizada que já tem o XML, respeitando o recuo e a desistência da tentativa anterior.
    const pdfs = await this.rows<DocumentDbRow & { attempts: number }>(tx, sql`SELECT ${DOCUMENT_COLUMNS}, COALESCE(a.attempts, 0) AS attempts
      FROM public.fiscal_documents AS d
      LEFT JOIN public.fiscal_archive_attempts AS a ON a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id AND a.file_kind = 'pdf'
      WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.model_version = 2 AND d.canonical_status = ANY (${AUTHORIZED_FAMILY})
        AND EXISTS (SELECT 1 FROM public.fiscal_document_files AS f WHERE f.tenant_id = d.tenant_id AND f.company_id = d.company_id AND f.document_id = d.id AND f.kind = 'xml_autorizado')
        AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_files AS f WHERE f.tenant_id = d.tenant_id AND f.company_id = d.company_id AND f.document_id = d.id AND f.kind = 'pdf')
        AND (a.id IS NULL OR (NOT a.unavailable AND a.next_attempt_at <= ${now}::timestamptz))
      ORDER BY d.authorized_at NULLS LAST, d.id LIMIT ${limit - base.length}`);
    const withPdf = [...base, ...pdfs.map((row) => ({ document: documentFrom(row), missing: 'pdf' as const, attempts: Number(row.attempts) }))];
    if (withPdf.length >= limit) return withPdf;
    // FIX-DS-B (item 3): XML da inutilização homologada.
    const voids = await this.rows<VoidDbRow & { attempts: number }>(tx, sql`SELECT ${VOID_COLUMNS}, COALESCE(a.attempts, 0) AS attempts
      FROM public.fiscal_number_voids AS v
      JOIN public.company_establishments AS e ON e.tenant_id = v.tenant_key AND e.company_id = v.company_key AND e.id = v.establishment_id
      LEFT JOIN public.fiscal_archive_attempts AS a ON a.tenant_id = v.tenant_id AND a.company_id = v.company_id AND a.number_void_id = v.id AND a.file_kind = 'xml_inutilizacao'
      WHERE v.tenant_id = ${scope.tenantId}::uuid AND v.company_id = ${scope.companyId}::uuid AND v.state = 'homologada'
        AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_files AS f WHERE f.tenant_id = v.tenant_id AND f.company_id = v.company_id AND f.number_void_id = v.id)
        AND (a.id IS NULL OR (NOT a.unavailable AND a.next_attempt_at <= ${now}::timestamptz))
      ORDER BY v.registered_at, v.id LIMIT ${limit - withPdf.length}`);
    return [...withPdf, ...voids.map((row) => ({ numberVoid: voidFrom(row), missing: 'xml_inutilizacao' as const, attempts: Number(row.attempts) }))];
  }

  async findNumberVoid(tx: DatabaseTransaction, scope: FiscalScope, numberVoidId: string): Promise<FiscalArchiveNumberVoid | null> {
    if (!scoped(scope) || !UUID.test(numberVoidId)) return null;
    const [row] = await this.rows<VoidDbRow>(tx, sql`SELECT ${VOID_COLUMNS} FROM public.fiscal_number_voids AS v
      JOIN public.company_establishments AS e ON e.tenant_id = v.tenant_key AND e.company_id = v.company_key AND e.id = v.establishment_id
      WHERE v.tenant_id = ${scope.tenantId}::uuid AND v.company_id = ${scope.companyId}::uuid AND v.id = ${numberVoidId}::uuid`);
    return row ? voidFrom(row) : null;
  }

  async findStoredVoid(tx: DatabaseTransaction, scope: FiscalScope, key: { numberVoidId: string; sha256: string }): Promise<FiscalFileRow | null> {
    if (!scoped(scope) || !UUID.test(key.numberVoidId)) return null;
    const [row] = await this.rows<FileDbRow>(tx, sql`${FILE_SELECT} WHERE ${fileScope(scope)} AND f.number_void_id = ${key.numberVoidId}::uuid AND f.sha256 = ${key.sha256}`);
    return row ? fileFrom(row) : null;
  }

  async recordAttempt(tx: DatabaseTransaction, scope: FiscalScope, attempt: FiscalArchiveAttempt): Promise<void> {
    if (!scoped(scope)) return;
    const values = sql`${attempt.fileKind}, ${attempt.attempts}, ${attempt.nextAttemptAt}::timestamptz, ${attempt.unavailable}, ${attempt.errorCode}, ${attempt.at}::timestamptz`;
    const update = sql`DO UPDATE SET attempts = EXCLUDED.attempts, next_attempt_at = EXCLUDED.next_attempt_at, unavailable = EXCLUDED.unavailable,
      last_error_code = EXCLUDED.last_error_code, updated_at = EXCLUDED.updated_at`;
    if ('documentId' in attempt.target) {
      await this.rows(tx, sql`INSERT INTO public.fiscal_archive_attempts (tenant_id, company_id, document_id, file_kind, attempts, next_attempt_at, unavailable, last_error_code, updated_at)
        VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${attempt.target.documentId}::uuid, ${values})
        ON CONFLICT (tenant_id, company_id, document_id, file_kind) WHERE (document_id IS NOT NULL) ${update}`);
      return;
    }
    await this.rows(tx, sql`INSERT INTO public.fiscal_archive_attempts (tenant_id, company_id, number_void_id, file_kind, attempts, next_attempt_at, unavailable, last_error_code, updated_at)
      VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${attempt.target.numberVoidId}::uuid, ${values})
      ON CONFLICT (tenant_id, company_id, number_void_id, file_kind) WHERE (number_void_id IS NOT NULL) ${update}`);
  }

  /** O XML autorizado e o XML dos eventos que faltam (o que a G1 já repescava). */
  private async pendingXml(tx: DatabaseTransaction, scope: FiscalScope, limit: number): Promise<FiscalPendingArchive[]> {
    const docScope = sql`d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.model_version = 2`;
    const authorized = await this.rows<DocumentDbRow>(tx, sql`SELECT ${DOCUMENT_COLUMNS} FROM public.fiscal_documents AS d
      WHERE ${docScope} AND d.canonical_status = ANY (${AUTHORIZED_FAMILY})
        AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_files AS f
                         WHERE f.tenant_id = d.tenant_id AND f.company_id = d.company_id AND f.document_id = d.id AND f.kind = 'xml_autorizado')
      ORDER BY d.authorized_at NULLS LAST, d.id LIMIT ${limit}`);
    // F4-E2 (junção O5): a carta de correção registrada (`cce` na linha do tempo) também é repescada; o provedor a chama de
    // `carta_correcao` e o número é o nSeqEvento que ele devolveu na prova (`provider_sequence`), senão o da linha do tempo.
    // F4-FIX-O7 (item 1): e os eventos do MDF-e e do CT-e registrados COM protocolo (ARCHIVED_EVENT_KINDS); o número é o
    // nSeqEvento gravado com o evento (`e.provider_sequence`), senão a ordem do evento registrado do mesmo tipo na nota.
    const newKinds = Object.keys(ARCHIVED_EVENT_KINDS).filter((kind) => !LEGACY_ARCHIVED_EVENT_KINDS.includes(kind));
    const events = await this.rows<DocumentDbRow & { event_id: string; event_kind: string; event_sequence: number }>(tx, sql`SELECT ${DOCUMENT_COLUMNS},
        e.id::text AS event_id, CASE WHEN e.kind = 'cce' THEN 'carta_correcao' ELSE e.kind END AS event_kind,
        COALESCE(e.provider_sequence, CASE WHEN e.kind = ANY (${sqlTextArray(LEGACY_ARCHIVED_EVENT_KINDS)}) THEN
          COALESCE((SELECT l.provider_sequence FROM public.fiscal_correction_letters AS l
                     WHERE l.tenant_id = e.tenant_id AND l.company_id = e.company_id AND l.document_id = e.document_id AND l.event_id = e.id
                     LIMIT 1), e.sequence)
          ELSE (SELECT pg_catalog.count(*)::integer FROM public.fiscal_document_events AS o
                 WHERE o.tenant_id = e.tenant_id AND o.company_id = e.company_id AND o.document_id = e.document_id AND o.kind = e.kind
                   AND o.result = 'registrado' AND o.protocol IS NOT NULL AND o.sequence <= e.sequence) END) AS event_sequence
      FROM public.fiscal_document_events AS e
      JOIN public.fiscal_documents AS d ON d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.id = e.document_id
      WHERE ${docScope}
        AND ((e.kind = ANY (${sqlTextArray(LEGACY_ARCHIVED_EVENT_KINDS)}) AND e.result = ANY (ARRAY['registrado', 'sucesso']))
          OR (e.kind = ANY (${sqlTextArray(newKinds)}) AND e.result = 'registrado' AND e.protocol IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_files AS f
                         WHERE f.tenant_id = e.tenant_id AND f.company_id = e.company_id AND f.document_id = e.document_id
                           AND f.kind = 'xml_evento' AND f.event_id = e.id)
      ORDER BY e.occurred_at, e.id LIMIT ${limit}`);
    return [
      ...authorized.map((row) => ({ document: documentFrom(row), missing: 'xml_autorizado' as const })),
      ...events.map((row) => ({ document: documentFrom(row), missing: 'xml_evento' as const, event: { id: row.event_id, kind: row.event_kind, sequence: Number(row.event_sequence) } })),
    ].slice(0, limit);
  }

  async retentionFacts(tx: DatabaseTransaction, scope: FiscalScope, target: { objectKey: string; sha256: string }): Promise<string[]> {
    if (!scoped(scope)) return [];
    const rows = await this.rows<{ fact_date: string }>(tx, sql`SELECT COALESCE(d.fact_date, (f.created_at AT TIME ZONE 'America/Sao_Paulo')::date)::text AS fact_date
      FROM public.fiscal_document_files AS f
      LEFT JOIN public.fiscal_documents AS d ON d.tenant_id = f.tenant_id AND d.company_id = f.company_id AND d.id = f.document_id
      WHERE ${fileScope(scope)} AND (f.object_key = ${target.objectKey} OR f.sha256 = ${target.sha256})`);
    return rows.map((row) => row.fact_date);
  }

  async currentPolicy(tx: DatabaseTransaction): Promise<FiscalRetentionPolicy> {
    const [row] = await this.rows<{ version: number; a_validar: boolean; rule: string; amount: number | null; after_period: string }>(tx, sql`SELECT p.version,
      p.a_validar, p.rule, p.amount, p.after_period FROM public.privacy_retention_policies AS p
      WHERE p.policy_class = 'nota_fiscal' ORDER BY p.version DESC LIMIT 1`);
    if (!row) return CONSERVATIVE_RETENTION_POLICY;
    return { version: Number(row.version), aValidar: row.a_validar, rule: row.rule as FiscalRetentionPolicy['rule'], amount: row.amount === null ? null : Number(row.amount), afterPeriod: row.after_period };
  }
}
