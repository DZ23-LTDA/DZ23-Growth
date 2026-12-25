import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { isoOrNull, queryRows, textOrNull } from '../purchase-db.js';
import { PurchaseXmlError } from './xml-entry.errors.js';

import type { AcquisitionCreditPolicy } from '../../../../shared/src/acquisition-credits.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PurchaseScope } from '../purchases.types.js';

/**
 * F5-C3: porta de LEITURA da nota recebida (F4-F1, `public.fiscal_received_documents`) e do XML guardado (G1,
 * `public.fiscal_document_files` de tipo `xml_recebido`). O módulo `fiscal/received/*` não é alterado: a entrada por XML lê
 * as tabelas pela própria transação (RLS da empresa: nota de outra empresa = inexistente).
 *
 * "Preparar fora, conferir dentro" (ADR-0007 §2.9): `read` devolve a nota e a FICHA do XML (objeto, sha256, tamanho) —
 * na prévia numa transação curta de leitura; no confirm com `lock` (`FOR UPDATE` da nota, o portão da entrada: duas
 * entradas da mesma nota se enfileiram e a segunda já vê a primeira). Os BYTES do XML vêm do armazenamento FORA de
 * qualquer transação (`ReceivedXmlStore.fetch`), conferidos pelo sha256 gravado e pelo teto de 1 MiB antes de interpretar.
 */
export type ReceivedEnvironment = 'simulacao' | 'homologacao' | 'producao';

export interface ReceivedXmlFile {
  objectKey: string;
  sha256: string;
  sizeBytes: number;
}

export interface ReceivedDocumentSnapshot {
  id: string;
  accessKey: string;
  model: string;
  environment: ReceivedEnvironment;
  emitterCnpj: string;
  emitterName: string | null;
  /** Situação no emissor: autorizada, cancelada, denegada, desconhecida. */
  status: string;
  manifestationStatus: string;
  /** O destinatário recusou (desconhecimento da operação ou operação não realizada). */
  recipientRefused: boolean;
  /** Conta a pagar já lançada a partir da nota (tela da F4). */
  payableDocumentId: string | null;
  /** FIX-O10B: emissão da nota (ISO), para a janela do recebimento manual em aberto; ausente/null = sem data. */
  issuedAt?: string | null;
  /** O XML completo guardado (o mais recente), ou null se ainda não foi baixado. */
  xmlFile: ReceivedXmlFile | null;
  /**
   * FIX-PEND-78 (CPC 16): o regime do perfil fiscal (F4-C2, `fiscal_profile_versions`, versão em vigor no conhecimento atual) do
   * ESTABELECIMENTO que recebeu a nota, na data de emissão no fuso do estabelecimento (sem emissão: hoje). Ausente ou com
   * `regime: null` = sem perfil na data → nada é abatido do custo.
   */
  acquisitionCredit?: AcquisitionCreditPolicy;
  /** FIX-CUSTO-2027: data civil da emissão gravada (AAAA-MM-DD) no fuso do estabelecimento; só vale quando o XML não traz `dhEmi`. */
  issuedOn?: string | null;
}

export interface ReceivedDocumentReader<Tx> {
  /**
   * `at`: instante de "hoje" do relógio injetado do serviço (ISO), usado no lugar da emissão quando a nota não tem a data
   * gravada (vigência do perfil fiscal, FIX-PEND-78). Sem ele, o relógio do banco (FIX-F6-W3: o serviço sempre passa).
   */
  read(tx: Tx, scope: PurchaseScope, receivedDocumentId: string, options?: { lock?: boolean; at?: string }): Promise<ReceivedDocumentSnapshot | null>;
}

/** Bytes do XML guardado, lidos FORA da transação e conferidos (tamanho e sha256). */
export interface ReceivedXmlStore {
  fetch(file: ReceivedXmlFile): Promise<Uint8Array>;
}

/** Teto do XML lido (o mesmo do parser seguro do projeto): acima disso, nem baixa nem interpreta. */
export const MAX_RECEIVED_XML_BYTES = 1024 * 1024;
const REFUSED = new Set(['desconhecimento', 'nao_realizada']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Confere os bytes contra a ficha gravada (tamanho, teto e sha256). */
export function verifiedXml(file: ReceivedXmlFile, body: Uint8Array): Uint8Array {
  if (!(body instanceof Uint8Array) || body.byteLength === 0 || body.byteLength > MAX_RECEIVED_XML_BYTES || body.byteLength !== file.sizeBytes) {
    throw new PurchaseXmlError('PURCHASE_XML_UNAVAILABLE', undefined, { reason: 'tamanho' });
  }
  if (sha256Hex(body) !== file.sha256) throw new PurchaseXmlError('PURCHASE_XML_UNAVAILABLE', undefined, { reason: 'sha256' });
  return body;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

export class PostgresReceivedDocumentReader implements ReceivedDocumentReader<DatabaseTransaction> {
  async read(tx: DatabaseTransaction, scope: PurchaseScope, receivedDocumentId: string, options: { lock?: boolean; at?: string } = {}): Promise<ReceivedDocumentSnapshot | null> {
    // A nota recebida tem empresa em uuid: escopo fora desse formato não tem nota (e o cast não chega a falhar).
    if (!UUID.test(receivedDocumentId) || !UUID.test(scope.tenantId) || !UUID.test(scope.companyId)) return null;
    // FIX-F6-W3: "hoje" da vigência (nota sem emissão) vem do relógio injetado do serviço (ADR-0002), não do banco.
    const today = options.at === undefined ? sql`pg_catalog.now()` : sql`${new Date(options.at).toISOString()}::timestamptz`;
    const rows = await queryRows(tx, sql`
      SELECT r.id::text AS id, r.access_key, r.model, r.environment, r.issuer_cnpj, r.issuer_name, r.provider_status, r.manifestation_status,
             r.payable_document_id::text AS payable_document_id, r.issued_at, f.object_key, f.sha256, f.size_bytes,
             profile.regime AS tax_regime, profile.pis_cofins_regime, profile.ibs_cbs_regime,
             ((r.issued_at AT TIME ZONE COALESCE(establishment.time_zone, 'America/Sao_Paulo'))::date)::text AS issued_on
        FROM public.fiscal_received_documents AS r
        LEFT JOIN LATERAL (
          SELECT file.object_key, file.sha256, file.size_bytes FROM public.fiscal_document_files AS file
           WHERE file.tenant_id = r.tenant_id AND file.company_id = r.company_id AND file.received_id = r.id AND file.kind = 'xml_recebido'
           ORDER BY file.created_at DESC, file.id DESC LIMIT 1) AS f ON true
        LEFT JOIN public.company_establishments AS establishment
          ON establishment.tenant_id = r.tenant_key AND establishment.company_id = r.company_key AND establishment.id = r.establishment_id
        LEFT JOIN LATERAL (
          -- FIX-PEND-78: o perfil fiscal do estabelecimento em vigor na data de emissão (fuso do estabelecimento), conhecimento atual.
          SELECT version.regime, version.pis_cofins_regime, version.ibs_cbs_regime FROM public.fiscal_profile_versions AS version
           WHERE version.tenant_id = r.tenant_key AND version.company_id = r.company_key AND version.establishment_id = r.establishment_id
             AND version.superseded_at IS NULL
             AND version.valid_from <= (COALESCE(r.issued_at, ${today}) AT TIME ZONE establishment.time_zone)::date
             AND (version.valid_to IS NULL OR version.valid_to > (COALESCE(r.issued_at, ${today}) AT TIME ZONE establishment.time_zone)::date)
           ORDER BY version.valid_from DESC, version.id DESC LIMIT 1) AS profile ON true
       WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.id = ${receivedDocumentId}::uuid
       ${options.lock ? sql`FOR UPDATE OF r` : sql``}`);
    const row = rows[0];
    if (!row) return null;
    const objectKey = textOrNull(row.object_key);
    return {
      id: String(row.id), accessKey: String(row.access_key), model: String(row.model), environment: String(row.environment) as ReceivedEnvironment,
      emitterCnpj: String(row.issuer_cnpj), emitterName: textOrNull(row.issuer_name), status: String(row.provider_status),
      manifestationStatus: String(row.manifestation_status), recipientRefused: REFUSED.has(String(row.manifestation_status)),
      payableDocumentId: textOrNull(row.payable_document_id), issuedAt: isoOrNull(row.issued_at),
      xmlFile: objectKey === null ? null : { objectKey, sha256: String(row.sha256), sizeBytes: Number(row.size_bytes) },
      acquisitionCredit: { regime: textOrNull(row.tax_regime), pisCofinsRegime: textOrNull(row.pis_cofins_regime), ibsCbsRegime: textOrNull(row.ibs_cbs_regime) },
      issuedOn: textOrNull(row.issued_on),
    };
  }
}

/** O armazenamento de arquivos do DZ23 (`app.storage`): baixa o objeto e confere. */
export function storageXmlStore(storage: { getObject(key: string): Promise<{ body: Uint8Array }> } | undefined): ReceivedXmlStore {
  return {
    async fetch(file) {
      if (!storage) throw new PurchaseXmlError('PURCHASE_XML_UNAVAILABLE', undefined, { reason: 'armazenamento' });
      if (file.sizeBytes <= 0 || file.sizeBytes > MAX_RECEIVED_XML_BYTES) throw new PurchaseXmlError('PURCHASE_XML_UNAVAILABLE', undefined, { reason: 'tamanho' });
      let body: Uint8Array;
      try {
        body = (await storage.getObject(file.objectKey)).body;
      } catch {
        throw new PurchaseXmlError('PURCHASE_XML_UNAVAILABLE', undefined, { reason: 'armazenamento' });
      }
      return verifiedXml(file, body);
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes sem banco)
 * ---------------------------------------------------------------------------------------------- */

const scopeKey = (scope: PurchaseScope) => `${scope.tenantId}\u0000${scope.companyId}`;

export class InMemoryReceivedDocuments implements ReceivedDocumentReader<unknown>, ReceivedXmlStore {
  private readonly documents = new Map<string, ReceivedDocumentSnapshot & { scope: string }>();
  private readonly objects = new Map<string, Uint8Array>();
  /** Leituras do armazenamento (o teste confere que nenhuma acontece com transação aberta). */
  readonly fetches: string[] = [];

  /** Nota recebida SINTETICA com o XML guardado (ou sem XML: `xml: null`). */
  add(scope: PurchaseScope, document: Omit<ReceivedDocumentSnapshot, 'xmlFile' | 'recipientRefused'> & { xml: Uint8Array | null }): this {
    const { xml, ...rest } = document;
    let xmlFile: ReceivedXmlFile | null = null;
    if (xml) {
      const objectKey = `memoria/${scopeKey(scope)}/${document.id}.xml`;
      this.objects.set(objectKey, xml);
      xmlFile = { objectKey, sha256: sha256Hex(xml), sizeBytes: xml.byteLength };
    }
    this.documents.set(document.id, { ...rest, recipientRefused: REFUSED.has(rest.manifestationStatus), xmlFile, scope: scopeKey(scope) });
    return this;
  }

  /** Muda a nota (cancelada depois, conta lançada, XML trocado) — o confirm confere de novo dentro da transação. */
  update(id: string, change: Partial<Omit<ReceivedDocumentSnapshot, 'id'>>): void {
    const current = this.documents.get(id);
    if (!current) throw new Error(`nota em memória ausente: ${id}`);
    const next = { ...current, ...change };
    this.documents.set(id, { ...next, recipientRefused: REFUSED.has(next.manifestationStatus) });
  }

  async read(_tx: unknown, scope: PurchaseScope, receivedDocumentId: string): Promise<ReceivedDocumentSnapshot | null> {
    const row = this.documents.get(receivedDocumentId);
    if (!row || row.scope !== scopeKey(scope)) return null;
    const { scope: _scope, ...rest } = row;
    return structuredClone(rest);
  }

  /** FIX-O11A: todas as notas da empresa (caminho inverso do recebimento manual × conta da F4). */
  allOf(scope: PurchaseScope): ReceivedDocumentSnapshot[] {
    return [...this.documents.values()].filter((row) => row.scope === scopeKey(scope)).map(({ scope: _scope, ...rest }) => structuredClone(rest));
  }

  async fetch(file: ReceivedXmlFile): Promise<Uint8Array> {
    this.fetches.push(file.objectKey);
    const body = this.objects.get(file.objectKey);
    if (!body) throw new PurchaseXmlError('PURCHASE_XML_UNAVAILABLE', undefined, { reason: 'armazenamento' });
    return verifiedXml(file, body);
  }
}
