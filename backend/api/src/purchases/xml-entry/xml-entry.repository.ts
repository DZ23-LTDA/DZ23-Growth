import { sql } from 'drizzle-orm';

import { factor4Of, factor4Text, iso, queryRows, textOrNull } from '../purchase-db.js';
import { databaseErrorCode } from '../purchases.errors.js';
import { linkKey, skuKey } from './item-matching.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { PurchaseScope } from '../purchases.types.js';
import type { SavedLink } from './item-matching.js';

/**
 * F5-C3: armazenamento da entrada por XML. `Tx` é a transação da operação (escopo da empresa, RLS); nenhum método abre
 * conexão (teste `f5-sem-segunda-conexao.test.ts`).
 *   public.purchase_xml_entries            — a entrada de estoque de cada nota (UMA por chave de acesso e empresa, entre a
 *                                            entrada por XML e a importação F2-I2); só inserção.
 *   public.purchase_supplier_product_links — vínculo salvo fornecedor × cProd × uCom → produto e fator, em versões.
 *   public.catalog_items / public.parties  — só leitura: produtos ativos pelo GTIN e pelo SKU; fornecedor pelo CNPJ.
 */
export const XML_ENTRY_KINDS = ['entrada_xml', 'importacao_produtos', 'vinculo_recebimento'] as const;
export type XmlEntryKind = (typeof XML_ENTRY_KINDS)[number];

export interface XmlEntryRecord {
  id: string;
  kind: XmlEntryKind;
  accessKey: string;
  receivedFiscalDocumentId: string | null;
  receiptId: string | null;
  fiscalProductImportId: string | null;
  supplierPartyId: string | null;
  purchaseOrderId: string | null;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  previewHash: string | null;
  createdBy: string;
  createdAt: string;
}

export type XmlEntryInsert = Omit<XmlEntryRecord, 'createdAt'>;

/** Chave de acesso, nota ou recebimento já com entrada (corrida que escapou da conferência): o índice único recusou. */
export class XmlEntryConflict extends Error {
  constructor(readonly constraint: 'access_key' | 'received_document' | 'receipt' | 'product_import' | 'idempotency' | 'link_version') {
    super(`XML_ENTRY_CONFLICT:${constraint}`);
    this.name = 'XmlEntryConflict';
  }
}

export interface SupplierByDocument {
  id: string;
  name: string;
  isSupplier: boolean;
  active: boolean;
}

export interface CatalogMatchRows {
  byGtin: Map<string, string[]>;
  bySku: Map<string, string>;
}

export interface XmlEntryRepository<Tx> {
  findByAccessKey(tx: Tx, scope: PurchaseScope, accessKey: string): Promise<XmlEntryRecord | null>;
  /** Chave, nota, recebimento ou importação repetidos → `XmlEntryConflict`. */
  insert(tx: Tx, scope: PurchaseScope, record: XmlEntryInsert): Promise<void>;
  /** Vínculos vigentes (maior versão) do fornecedor para os pares cProd × uCom pedidos. */
  links(tx: Tx, scope: PurchaseScope, supplierPartyId: string, pairs: ReadonlyArray<{ supplierCode: string; purchaseUnit: string }>): Promise<Map<string, SavedLink>>;
  /** Grava a versão seguinte do vínculo se mudou (produto ou fator); igual à vigente → nada. Versão repetida (corrida) → `XmlEntryConflict`. */
  saveLink(tx: Tx, scope: PurchaseScope, link: { supplierPartyId: string; supplierCode: string; purchaseUnit: string; productId: string; conversionFactor4: number;
    createdBy: string }): Promise<{ saved: boolean; version: number }>;
  /** Produtos ativos (tipo produto) pelo GTIN e pelo SKU (sem caixa). */
  catalogMatches(tx: Tx, scope: PurchaseScope, gtins: readonly string[], skus: readonly string[]): Promise<CatalogMatchRows>;
  /** Fornecedor pelo CNPJ (documento do cadastro único, F2). */
  supplierByDocument(tx: Tx, scope: PurchaseScope, cnpj: string): Promise<SupplierByDocument | null>;
  /** CNPJ/CPF (só dígitos e letras) da pessoa. */
  partyDocument(tx: Tx, scope: PurchaseScope, partyId: string): Promise<string | null>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const ENTRY_COLUMNS = sql`
  e.id::text AS id, e.kind, e.access_key, e.received_fiscal_document_id::text AS received_fiscal_document_id, e.receipt_id::text AS receipt_id,
  e.fiscal_product_import_id::text AS fiscal_product_import_id, e.supplier_party_id::text AS supplier_party_id, e.purchase_order_id::text AS purchase_order_id,
  e.idempotency_key, e.request_fingerprint, e.preview_hash, e.created_by, e.created_at`;

function textArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

const CONSTRAINTS: Readonly<Record<string, XmlEntryConflict['constraint']>> = {
  purchase_xml_entries_access_key_key: 'access_key',
  purchase_xml_entries_received_document_key: 'received_document',
  purchase_xml_entries_receipt_key: 'receipt',
  purchase_xml_entries_product_import_key: 'product_import',
  purchase_xml_entries_idempotency_key: 'idempotency',
  purchase_supplier_product_links_version_key: 'link_version',
};

/** 23505 de um dos índices únicos desta tarefa → `XmlEntryConflict`; o resto sobe como veio. */
export function asXmlEntryConflict(error: unknown): XmlEntryConflict | null {
  const { code, constraint } = databaseErrorCode(error);
  if (code !== '23505' || !constraint) return null;
  const kind = CONSTRAINTS[constraint];
  return kind ? new XmlEntryConflict(kind) : null;
}

function entryOf(row: Record<string, unknown>): XmlEntryRecord {
  return {
    id: String(row.id), kind: String(row.kind) as XmlEntryKind, accessKey: String(row.access_key),
    receivedFiscalDocumentId: textOrNull(row.received_fiscal_document_id), receiptId: textOrNull(row.receipt_id), fiscalProductImportId: textOrNull(row.fiscal_product_import_id),
    supplierPartyId: textOrNull(row.supplier_party_id), purchaseOrderId: textOrNull(row.purchase_order_id), idempotencyKey: textOrNull(row.idempotency_key),
    requestFingerprint: textOrNull(row.request_fingerprint), previewHash: textOrNull(row.preview_hash), createdBy: String(row.created_by), createdAt: iso(row.created_at),
  };
}

export class PostgresXmlEntryRepository implements XmlEntryRepository<DatabaseTransaction> {
  async findByAccessKey(tx: DatabaseTransaction, scope: PurchaseScope, accessKey: string): Promise<XmlEntryRecord | null> {
    const rows = await queryRows(tx, sql`SELECT ${ENTRY_COLUMNS} FROM public.purchase_xml_entries AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.access_key = ${accessKey}`);
    return rows[0] ? entryOf(rows[0]) : null;
  }

  async insert(tx: DatabaseTransaction, scope: PurchaseScope, record: XmlEntryInsert): Promise<void> {
    try {
      await tx.execute(sql`
        INSERT INTO public.purchase_xml_entries (id, tenant_id, company_id, kind, access_key, received_fiscal_document_id, receipt_id, fiscal_product_import_id,
          supplier_party_id, purchase_order_id, idempotency_key, request_fingerprint, preview_hash, created_by)
        VALUES (${record.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${record.kind}, ${record.accessKey}, ${record.receivedFiscalDocumentId}::uuid,
          ${record.receiptId}::uuid, ${record.fiscalProductImportId}::uuid, ${record.supplierPartyId}::uuid, ${record.purchaseOrderId}::uuid,
          ${record.idempotencyKey}, ${record.requestFingerprint}, ${record.previewHash}, ${record.createdBy})`);
    } catch (error) {
      throw asXmlEntryConflict(error) ?? error;
    }
  }

  async links(tx: DatabaseTransaction, scope: PurchaseScope, supplierPartyId: string, pairs: ReadonlyArray<{ supplierCode: string; purchaseUnit: string }>): Promise<Map<string, SavedLink>> {
    const map = new Map<string, SavedLink>();
    if (pairs.length === 0) return map;
    const wanted = new Set(pairs.map((pair) => linkKey(pair.supplierCode, pair.purchaseUnit)));
    const rows = await queryRows(tx, sql`
      SELECT DISTINCT ON (l.supplier_code, l.purchase_unit) l.supplier_code, l.purchase_unit, l.product_id::text AS product_id,
             l.conversion_factor::text AS conversion_factor, l.version
        FROM public.purchase_supplier_product_links AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.supplier_party_id = ${supplierPartyId}::uuid
         AND l.supplier_code = ANY(${textArray([...new Set(pairs.map((pair) => pair.supplierCode))])})
       ORDER BY l.supplier_code, l.purchase_unit, l.version DESC, l.id`);
    for (const row of rows) {
      const key = linkKey(String(row.supplier_code), String(row.purchase_unit));
      if (wanted.has(key)) map.set(key, { productId: String(row.product_id), conversionFactor4: factor4Of(row.conversion_factor), version: Number(row.version) });
    }
    return map;
  }

  async saveLink(tx: DatabaseTransaction, scope: PurchaseScope, link: { supplierPartyId: string; supplierCode: string; purchaseUnit: string; productId: string;
    conversionFactor4: number; createdBy: string }): Promise<{ saved: boolean; version: number }> {
    const current = (await this.links(tx, scope, link.supplierPartyId, [link])).get(linkKey(link.supplierCode, link.purchaseUnit));
    if (current && current.productId === link.productId && current.conversionFactor4 === link.conversionFactor4) return { saved: false, version: current.version };
    const version = (current?.version ?? 0) + 1;
    try {
      await tx.execute(sql`
        INSERT INTO public.purchase_supplier_product_links (tenant_id, company_id, supplier_party_id, supplier_code, purchase_unit, product_id, conversion_factor, version, created_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${link.supplierPartyId}::uuid, ${link.supplierCode}, ${link.purchaseUnit}, ${link.productId}::uuid,
          ${factor4Text(link.conversionFactor4)}::numeric, ${version}, ${link.createdBy})`);
    } catch (error) {
      throw asXmlEntryConflict(error) ?? error;
    }
    return { saved: true, version };
  }

  async catalogMatches(tx: DatabaseTransaction, scope: PurchaseScope, gtins: readonly string[], skus: readonly string[]): Promise<CatalogMatchRows> {
    const result: CatalogMatchRows = { byGtin: new Map(), bySku: new Map() };
    if (gtins.length === 0 && skus.length === 0) return result;
    const rows = await queryRows(tx, sql`
      SELECT c.id::text AS id, c.gtin, pg_catalog.lower(c.sku) AS sku_key
        FROM public.catalog_items AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.type = 'produto' AND c.active AND c.deleted_at IS NULL
         AND (c.gtin = ANY(${textArray(gtins)}) OR pg_catalog.lower(c.sku) = ANY(${textArray(skus.map(skuKey))}))
       ORDER BY c.id`);
    for (const row of rows) {
      const gtin = textOrNull(row.gtin);
      if (gtin && gtins.includes(gtin)) result.byGtin.set(gtin, [...(result.byGtin.get(gtin) ?? []), String(row.id)]);
      const sku = textOrNull(row.sku_key);
      if (sku && !result.bySku.has(sku)) result.bySku.set(sku, String(row.id));
    }
    return result;
  }

  async supplierByDocument(tx: DatabaseTransaction, scope: PurchaseScope, cnpj: string): Promise<SupplierByDocument | null> {
    const rows = await queryRows(tx, sql`
      SELECT p.id::text AS id, p.name, (p.roles @> ARRAY['supplier'::text]) AS is_supplier, (p.active AND p.deleted_at IS NULL AND p.anonymized_at IS NULL) AS active
        FROM public.parties AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.document_kind = 'cnpj' AND p.document_value = ${cnpj}
         AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
       ORDER BY (p.roles @> ARRAY['supplier'::text]) DESC, p.active DESC, p.created_at, p.id LIMIT 1`);
    const row = rows[0];
    return row ? { id: String(row.id), name: String(row.name), isSupplier: row.is_supplier === true, active: row.active === true } : null;
  }

  async partyDocument(tx: DatabaseTransaction, scope: PurchaseScope, partyId: string): Promise<string | null> {
    const rows = await queryRows(tx, sql`SELECT p.document_value FROM public.parties AS p
      WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${partyId}::uuid`);
    return rows[0] ? textOrNull(rows[0].document_value) : null;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes sem banco; a prova dos índices únicos, da RLS e dos gatilhos está na integração)
 * ---------------------------------------------------------------------------------------------- */

const scopeKey = (scope: PurchaseScope) => `${scope.tenantId}\u0000${scope.companyId}`;
type StoredLink = { scope: string; supplierPartyId: string; supplierCode: string; purchaseUnit: string; productId: string; conversionFactor4: number; version: number };
type CatalogRow = { scope: string; id: string; gtin: string | null; sku: string; active: boolean };
type PartyRow = { scope: string; id: string; name: string; document: string | null; isSupplier: boolean; active: boolean };

export class InMemoryXmlEntryRepository implements XmlEntryRepository<unknown> {
  private entries: Array<XmlEntryRecord & { scope: string }> = [];
  private linkRows: StoredLink[] = [];
  private readonly catalog: CatalogRow[] = [];
  private readonly parties: PartyRow[] = [];

  snapshot(): { entries: Array<XmlEntryRecord & { scope: string }>; links: StoredLink[] } {
    return structuredClone({ entries: this.entries, links: this.linkRows });
  }

  restore(snapshot: { entries: Array<XmlEntryRecord & { scope: string }>; links: StoredLink[] }): void {
    this.entries = structuredClone(snapshot.entries);
    this.linkRows = structuredClone(snapshot.links);
  }

  addCatalogItem(scope: PurchaseScope, item: { id: string; sku: string; gtin?: string | null; active?: boolean }): this {
    this.catalog.push({ scope: scopeKey(scope), id: item.id, sku: item.sku, gtin: item.gtin ?? null, active: item.active ?? true });
    return this;
  }

  addParty(scope: PurchaseScope, party: { id: string; name: string; document: string | null; isSupplier?: boolean; active?: boolean }): this {
    this.parties.push({ scope: scopeKey(scope), id: party.id, name: party.name, document: party.document, isSupplier: party.isSupplier ?? true, active: party.active ?? true });
    return this;
  }

  entriesOf(scope: PurchaseScope): XmlEntryRecord[] {
    return this.entries.filter((row) => row.scope === scopeKey(scope)).map(({ scope: _scope, ...rest }) => structuredClone(rest));
  }

  linksOf(scope: PurchaseScope): Array<Omit<StoredLink, 'scope'>> {
    return this.linkRows.filter((row) => row.scope === scopeKey(scope)).map(({ scope: _scope, ...rest }) => ({ ...rest }));
  }

  async findByAccessKey(_tx: unknown, scope: PurchaseScope, accessKey: string): Promise<XmlEntryRecord | null> {
    const row = this.entries.find((entry) => entry.scope === scopeKey(scope) && entry.accessKey === accessKey);
    if (!row) return null;
    const { scope: _scope, ...rest } = row;
    return structuredClone(rest);
  }

  async insert(_tx: unknown, scope: PurchaseScope, record: XmlEntryInsert): Promise<void> {
    const own = this.entries.filter((entry) => entry.scope === scopeKey(scope));
    if (own.some((entry) => entry.accessKey === record.accessKey)) throw new XmlEntryConflict('access_key');
    if (record.receivedFiscalDocumentId && own.some((entry) => entry.receivedFiscalDocumentId === record.receivedFiscalDocumentId)) throw new XmlEntryConflict('received_document');
    if (record.receiptId && own.some((entry) => entry.receiptId === record.receiptId)) throw new XmlEntryConflict('receipt');
    this.entries.push({ ...structuredClone(record), createdAt: new Date(0).toISOString(), scope: scopeKey(scope) });
  }

  async links(_tx: unknown, scope: PurchaseScope, supplierPartyId: string, pairs: ReadonlyArray<{ supplierCode: string; purchaseUnit: string }>): Promise<Map<string, SavedLink>> {
    const map = new Map<string, SavedLink>();
    for (const pair of pairs) {
      const latest = this.linkRows
        .filter((row) => row.scope === scopeKey(scope) && row.supplierPartyId === supplierPartyId && row.supplierCode === pair.supplierCode && row.purchaseUnit === pair.purchaseUnit)
        .sort((left, right) => right.version - left.version)[0];
      if (latest) map.set(linkKey(pair.supplierCode, pair.purchaseUnit), { productId: latest.productId, conversionFactor4: latest.conversionFactor4, version: latest.version });
    }
    return map;
  }

  async saveLink(tx: unknown, scope: PurchaseScope, link: { supplierPartyId: string; supplierCode: string; purchaseUnit: string; productId: string; conversionFactor4: number;
    createdBy: string }): Promise<{ saved: boolean; version: number }> {
    const current = (await this.links(tx, scope, link.supplierPartyId, [link])).get(linkKey(link.supplierCode, link.purchaseUnit));
    if (current && current.productId === link.productId && current.conversionFactor4 === link.conversionFactor4) return { saved: false, version: current.version };
    const version = (current?.version ?? 0) + 1;
    this.linkRows.push({ scope: scopeKey(scope), supplierPartyId: link.supplierPartyId, supplierCode: link.supplierCode, purchaseUnit: link.purchaseUnit,
      productId: link.productId, conversionFactor4: link.conversionFactor4, version });
    return { saved: true, version };
  }

  async catalogMatches(_tx: unknown, scope: PurchaseScope, gtins: readonly string[], skus: readonly string[]): Promise<CatalogMatchRows> {
    const result: CatalogMatchRows = { byGtin: new Map(), bySku: new Map() };
    const wantedSkus = new Set(skus.map(skuKey));
    for (const row of [...this.catalog].filter((item) => item.scope === scopeKey(scope) && item.active).sort((left, right) => (left.id < right.id ? -1 : 1))) {
      if (row.gtin && gtins.includes(row.gtin)) result.byGtin.set(row.gtin, [...(result.byGtin.get(row.gtin) ?? []), row.id]);
      const sku = skuKey(row.sku);
      if (wantedSkus.has(sku) && !result.bySku.has(sku)) result.bySku.set(sku, row.id);
    }
    return result;
  }

  async supplierByDocument(_tx: unknown, scope: PurchaseScope, cnpj: string): Promise<SupplierByDocument | null> {
    const row = this.parties.filter((party) => party.scope === scopeKey(scope) && party.document === cnpj)
      .sort((left, right) => Number(right.isSupplier) - Number(left.isSupplier) || Number(right.active) - Number(left.active))[0];
    return row ? { id: row.id, name: row.name, isSupplier: row.isSupplier, active: row.active } : null;
  }

  async partyDocument(_tx: unknown, scope: PurchaseScope, partyId: string): Promise<string | null> {
    return this.parties.find((party) => party.scope === scopeKey(scope) && party.id === partyId)?.document ?? null;
  }
}
