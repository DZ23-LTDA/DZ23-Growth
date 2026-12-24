import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/ledger/ledger.types.js';
import type { DeclaredDocumentKind } from '../safety/index.js';
import type { ExtractionErrorCode } from './extraction-errors.js';
import type { ExtractionField } from './field-validators.js';
import type { MediaType, ReadInstallment, ReadMessage } from './local-readers.js';
import type { ExternalReadingRefusal } from './media-reader.port.js';
import type { SQL } from 'drizzle-orm';

import { sql } from 'drizzle-orm';

export const EXTRACTION_STATUSES = ['lendo', 'aguardando_conferencia', 'confirmada', 'recusada', 'falhou'] as const;
export type ExtractionStatus = (typeof EXTRACTION_STATUSES)[number];
export type ExtractionReader = 'xml_nota' | 'pdf_texto' | 'simulador' | 'provedor';
/** Por que a pessoa precisa digitar, ou por que a leitura falhou. */
export type ExtractionMessageCode = ReadMessage | ExternalReadingRefusal | 'leitor_indisponivel' | ExtractionErrorCode;

export type ExtractionRecord = {
  id: string;
  status: ExtractionStatus;
  /** Tentativa de leitura: quem retoma uma leitura parada soma 1, e a tentativa antiga não grava mais. */
  attempt: number;
  documentKind: DeclaredDocumentKind | null;
  mediaType: MediaType;
  sha256: string;
  sizeBytes: number;
  storageKey: string;
  fileName: string;
  reader: ExtractionReader | null;
  fields: ExtractionField[];
  installments: ReadInstallment[];
  messageCode: ExtractionMessageCode | null;
  documentId: string | null;
  /** Resumos (sha256) da chave da nota e da linha digitável confirmadas, para avisar documento repetido. */
  documentRefs: string[];
  previewHash: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  concludedBy: string | null;
  concludedAt: string | null;
};
export type NewExtraction = Pick<ExtractionRecord, 'id' | 'documentKind' | 'mediaType' | 'sha256' | 'sizeBytes' | 'storageKey' | 'fileName' | 'createdBy'>;
export type ExtractionPatch = Partial<Pick<ExtractionRecord, 'status' | 'attempt' | 'reader' | 'fields' | 'installments' | 'messageCode' | 'documentId' | 'documentRefs' | 'previewHash' | 'concludedBy' | 'concludedAt'>>;

export interface ExtractionRepository<Tx = unknown> {
  /** Cria a linha `lendo`; se o mesmo arquivo já está vivo na empresa, devolve essa linha, travada. */
  start(tx: Tx, scope: FinanceScope, input: NewExtraction, at: string): Promise<{ created: boolean; record: ExtractionRecord }>;
  find(tx: Tx, scope: FinanceScope, id: string, options?: { lock?: boolean }): Promise<ExtractionRecord | null>;
  /** Grava só se a linha ainda estiver no estado e na tentativa esperados. */
  update(tx: Tx, scope: FinanceScope, expected: Pick<ExtractionRecord, 'id' | 'status' | 'attempt'>, patch: ExtractionPatch, at: string): Promise<ExtractionRecord | null>;
  /** Fila por documento: duas leituras do mesmo boleto não confirmam ao mesmo tempo sem uma ver a outra. */
  lockRefs(tx: Tx, scope: FinanceScope, refs: readonly string[]): Promise<void>;
  confirmedWithRefs(tx: Tx, scope: FinanceScope, refs: readonly string[], exceptId: string): Promise<boolean>;
  /** A nota recebida com esta chave já virou conta a pagar. */
  receivedNoteHasPayable(tx: Tx, scope: FinanceScope, accessKey: string): Promise<boolean>;
}

type Row = Record<string, unknown>;
const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
const COLUMNS = sql`id, status, attempt, document_kind, media_type, sha256, size_bytes, storage_key, file_name, reader, fields, installments, message_code,
  document_id, document_refs, preview_hash, created_by, created_at, updated_at, concluded_by, concluded_at`;

function recordOf(row: Row): ExtractionRecord {
  return {
    id: String(row.id), status: row.status as ExtractionStatus, attempt: Number(row.attempt), documentKind: row.document_kind as DeclaredDocumentKind | null, mediaType: row.media_type as MediaType,
    sha256: String(row.sha256), sizeBytes: Number(row.size_bytes), storageKey: String(row.storage_key), fileName: String(row.file_name), reader: row.reader as ExtractionReader | null,
    fields: row.fields as ExtractionField[], installments: row.installments as ReadInstallment[], messageCode: row.message_code as ExtractionMessageCode | null,
    documentId: row.document_id as string | null, documentRefs: row.document_refs as string[], previewHash: row.preview_hash as string | null,
    createdBy: String(row.created_by), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    concludedBy: row.concluded_by as string | null, concludedAt: row.concluded_at === null ? null : iso(row.concluded_at),
  };
}
const textArray = (values: readonly string[]): SQL => (values.length === 0 ? sql`ARRAY[]::text[]` : sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`);

export class PostgresExtractionRepository implements ExtractionRepository<DatabaseTransaction> {
  async start(tx: DatabaseTransaction, scope: FinanceScope, input: NewExtraction, at: string): Promise<{ created: boolean; record: ExtractionRecord }> {
    // Duas voltas: entre o conflito e a busca, a outra leitura pode ter falhado e soltado o arquivo.
    for (let round = 0; round < 3; round += 1) {
      const inserted = await tx.execute(sql`
        INSERT INTO public.sofia_extractions (tenant_id, company_id, id, document_kind, media_type, sha256, size_bytes, storage_key, file_name, created_by, created_at, updated_at)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${input.id}::uuid, ${input.documentKind}, ${input.mediaType}, ${input.sha256}, ${input.sizeBytes}, ${input.storageKey}, ${input.fileName},
          ${input.createdBy}, ${at}::timestamptz, ${at}::timestamptz)
        ON CONFLICT (tenant_id, company_id, sha256) WHERE status IN ('lendo', 'aguardando_conferencia', 'confirmada') DO NOTHING
        RETURNING ${COLUMNS}`);
      if (inserted.rows[0]) return { created: true, record: recordOf(inserted.rows[0] as Row) };
      const live = await tx.execute(sql`
        SELECT ${COLUMNS} FROM public.sofia_extractions
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND sha256 = ${input.sha256} AND status IN ('lendo', 'aguardando_conferencia', 'confirmada')
         FOR UPDATE`);
      if (live.rows[0]) return { created: false, record: recordOf(live.rows[0] as Row) };
    }
    throw new Error('SOFIA_EXTRACTION_START_RACE');
  }

  async find(tx: DatabaseTransaction, scope: FinanceScope, id: string, options: { lock?: boolean } = {}): Promise<ExtractionRecord | null> {
    const result = await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.sofia_extractions
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid ${options.lock ? sql`FOR UPDATE` : sql``}`);
    return result.rows[0] ? recordOf(result.rows[0] as Row) : null;
  }

  async update(tx: DatabaseTransaction, scope: FinanceScope, expected: Pick<ExtractionRecord, 'id' | 'status' | 'attempt'>, patch: ExtractionPatch, at: string): Promise<ExtractionRecord | null> {
    const sets: SQL[] = [sql`updated_at = ${at}::timestamptz`];
    if (patch.status !== undefined) sets.push(sql`status = ${patch.status}`);
    if (patch.attempt !== undefined) sets.push(sql`attempt = ${patch.attempt}`);
    if (patch.reader !== undefined) sets.push(sql`reader = ${patch.reader}`);
    if (patch.fields !== undefined) sets.push(sql`fields = ${JSON.stringify(patch.fields)}::jsonb`);
    if (patch.installments !== undefined) sets.push(sql`installments = ${JSON.stringify(patch.installments)}::jsonb`);
    if (patch.messageCode !== undefined) sets.push(sql`message_code = ${patch.messageCode}`);
    if (patch.documentId !== undefined) sets.push(sql`document_id = ${patch.documentId}::uuid`);
    if (patch.documentRefs !== undefined) sets.push(sql`document_refs = ${textArray(patch.documentRefs)}`);
    if (patch.previewHash !== undefined) sets.push(sql`preview_hash = ${patch.previewHash}`);
    if (patch.concludedBy !== undefined) sets.push(sql`concluded_by = ${patch.concludedBy}`);
    if (patch.concludedAt !== undefined) sets.push(sql`concluded_at = ${patch.concludedAt}::timestamptz`);
    const result = await tx.execute(sql`
      UPDATE public.sofia_extractions SET ${sql.join(sets, sql`, `)}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${expected.id}::uuid AND status = ${expected.status} AND attempt = ${expected.attempt}
      RETURNING ${COLUMNS}`);
    return result.rows[0] ? recordOf(result.rows[0] as Row) : null;
  }

  async lockRefs(tx: DatabaseTransaction, scope: FinanceScope, refs: readonly string[]): Promise<void> {
    for (const ref of [...refs].sort()) {
      await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`sofia-extraction:${scope.tenantId}:${scope.companyId}:${ref}`}, 0))`);
    }
  }

  async confirmedWithRefs(tx: DatabaseTransaction, scope: FinanceScope, refs: readonly string[], exceptId: string): Promise<boolean> {
    if (refs.length === 0) return false;
    const result = await tx.execute(sql`
      SELECT 1 FROM public.sofia_extractions
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND status = 'confirmada' AND id <> ${exceptId}::uuid AND document_refs && ${textArray(refs)}
       LIMIT 1`);
    return result.rows.length > 0;
  }

  async receivedNoteHasPayable(tx: DatabaseTransaction, scope: FinanceScope, accessKey: string): Promise<boolean> {
    const result = await tx.execute(sql`
      SELECT 1 FROM public.fiscal_received_documents
       WHERE tenant_key = ${scope.tenantId} AND company_key = ${scope.companyId} AND access_key = ${accessKey} AND payable_document_id IS NOT NULL
       LIMIT 1`);
    return result.rows.length > 0;
  }
}
