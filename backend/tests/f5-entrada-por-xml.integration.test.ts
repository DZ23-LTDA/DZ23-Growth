import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFiscalProductImportRepository, parseReceivedInvoiceProducts } from '../api/src/fiscal-focus/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences } from '../api/src/inventory/ledger/index.js';
import { PurchaseOrderService } from '../api/src/purchases/orders/order.service.js';
import { postgresPurchaseBackend } from '../api/src/purchases/purchases.backend.js';
import { PurchaseXmlEntryService, PurchaseXmlError, postgresXmlEntryBackend } from '../api/src/purchases/xml-entry/index.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { BUYER_APPROVER, accessWith } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ, KEY_3_ITENS, KEY_CX12, NOTA_3_ITENS_JSON, lotXml, readFixture } from './helpers/purchase-xml-entry-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseOrder, PurchaseScope } from '../api/src/purchases/purchases.types.js';
import type { XmlEntryChoiceInput } from '../api/src/purchases/xml-entry/index.js';

/*
 * F5-C3 no Postgres real (banco descartável dz23_f5_c3; migrações até a 20261213000700), como dz23_app, com DUAS conexões:
 *   - entrada por XML: a nota recebida (F4) com o XML guardado (G1, servido do armazenamento em memória) → recebimento de
 *     origem xml (C2) com as linhas e o custo do XML (vProd, rateio exato) → razão (três saldos, movimento com depósito) →
 *     entrada da nota em purchase_xml_entries; lote do rastro; conta da nota reaproveitada;
 *   - uma nota = uma entrada: duas confirmações simultâneas (conexões diferentes) → uma; mesma chave de acesso em outra
 *     empresa → independente; desde a F5-L1 a importação F2-I2 só cadastra no catálogo (sem movimento, saldo nem custo de
 *     estoque, sem ocupar a chave): a nota importada entra por XML uma vez só; conferência do estoque sem divergência;
 *   - RLS, só inserção, gatilhos (recebimento xml sem entrada não fecha; item do XML em recebimento manual), semeio das
 *     importações F2-I2 já feitas e o ciclo up → down → up (com e sem transação, com dado).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = readSql(new URL('20261213000700_f5_entrada_por_xml.sql', scriptsDir));
const downSql = readSql(new URL('down/20261213000700_f5_entrada_por_xml.sql', scriptsDir));

const STOCKKEEPER = accessWith(['view', 'create', 'edit']);
const auditRequest = { id: 'req-f5-c3', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const keyFor = (n: number) => `352612${EMITTER_CNPJ}55001${String(8_000_000 + n).padStart(9, '0')}1${String(n).padStart(8, '0')}${n % 10}`;
/** O XML SINTETICO da cx12 com outra chave de acesso (o leitor confere a chave do XML com a da nota recebida). */
const cx12With = (accessKey: string) => new TextEncoder().encode(new TextDecoder().decode(readFixture('nfe-cx12.SINTETICO.xml')).replace(KEY_CX12, accessKey));

type PgFailure = { code?: string; message?: string; cause?: PgFailure };
async function failure(promise: Promise<unknown>): Promise<{ code?: string; message?: string } | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    let current = error as PgFailure | undefined;
    for (let depth = 0; current && depth < 5; depth += 1) {
      if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return { code: current.code, ...(current.message ? { message: current.message } : {}) };
      current = current.cause;
    }
    throw error;
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    return typeof code === 'string' ? code : `inesperado:${String(error)}`;
  }
}

describeWithDatabase('F5-C3: entrada por XML no PostgreSQL (duas conexões de dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let second: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  let B: PurchaseScope;
  const ids = { establishmentA: '', establishmentB: '', unitA: '', supplierA: randomUUID(), supplierB: randomUUID(), paraf: randomUUID(), porca: randomUUID(),
    arruela: randomUUID(), copo: randomUUID(), leite: randomUUID(), produtoB: randomUUID(), locationA: '', locationB: '' };
  const objects = new Map<string, Uint8Array>();
  const storage = { getObject: async (key: string) => ({ body: objects.get(key) ?? new Uint8Array() }) };
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2027-03-10' });
  const now = () => new Date('2027-03-10T12:00:00.000Z');

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
  const entriesOn = (db: DatabaseService) => new PurchaseXmlEntryService({ backend: postgresXmlEntryBackend(db, { storage, ledger, now }) });
  const ctx = (scope: PurchaseScope, actorId: string, access: EffectiveAccess = STOCKKEEPER, businessUnitIds: string[] = []): PurchaseActorContext => ({
    scope, actorId, access, businessUnitIds,
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });
  const key = (label: string) => `${label}-${randomUUID()}`;

  async function sql<T extends Record<string, unknown>>(scope: PurchaseScope, text: string, values: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<T>(text, values)).rows;
  }

  async function asApp<T>(scope: PurchaseScope, work: () => Promise<T>, commit = false): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  /** Nota recebida SINTETICA (autorizada, produção, com ciência) e o XML guardado (arquivo G1 + objeto no armazenamento). */
  async function received(scope: PurchaseScope, establishmentId: string, accessKey: string, xml: Uint8Array | null, over: { status?: string; environment?: string } = {}): Promise<string> {
    const id = randomUUID();
    await asApp(scope, async () => {
      await app.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
          issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
        VALUES ($1, $2, $3, $4, 'open_notas_br', $5, 'nfe', $6, $7, 'Fornecedor SINTETICO Ltda', 4570, '2026-12-08T12:00:00Z', $8, 'completo', 'ciencia', 'teste:f5-c3')`,
      [id, scope.tenantId, scope.companyId, establishmentId, over.environment ?? 'producao', accessKey, EMITTER_CNPJ, over.status ?? 'autorizada']);
      if (xml) {
        const objectKey = `fiscal/${scope.tenantId}/${scope.companyId}/2026-12/${accessKey}-xml_recebido-${sha(xml).slice(0, 16)}.xml`;
        objects.set(objectKey, xml);
        await app.query(`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type,
            size_bytes, sha256, retention_class, retention_policy_version, created_by)
          VALUES ($1, $2, $3, $4, 'xml_recebido', 'open_notas_br', $5, $6, '2026-12', $7, 'application/xml', $8, $9, 'nota_fiscal', 1, 'teste:f5-c3')`,
        [randomUUID(), scope.tenantId, scope.companyId, id, over.environment ?? 'producao', establishmentId, objectKey, xml.byteLength, sha(xml)]);
      }
    }, true);
    return id;
  }

  async function confirmFromPreview(service: PurchaseXmlEntryService<DatabaseTransaction>, who: PurchaseActorContext, input: { receivedDocumentId: string; locationId: string;
    purchaseOrderId?: string; choices?: XmlEntryChoiceInput[] }, idempotencyKey = key('xml')) {
    const preview = await service.preview(who, input);
    return { preview, result: await service.confirm(who, { ...input, previewHash: preview.previewHash, idempotencyKey }) };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(config());
    second = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'c3-entrada-xml', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [PurchaseScope, PurchaseScope];
    for (const [scope, field, cnpj] of [[A, 'establishmentA', '11222333000181'], [B, 'establishmentB', '11444777000161']] as const) {
      const row = await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
        VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f5-c3') RETURNING id::text AS id`, [scope.tenantId, scope.companyId, cnpj]);
      ids[field] = row.rows[0]!.id;
    }
    ids.unitA = await createBusinessUnit(admin, A, 'LOJA1');
    const party = (id: string, scope: PurchaseScope, name: string) => admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], $4, 'cnpj', $5, 'f5-c3', 'f5-c3', 'f5-c3')`, [id, scope.tenantId, scope.companyId, name, EMITTER_CNPJ]);
    await party(ids.supplierA, A, 'Fornecedor A SINTETICO');
    await party(ids.supplierB, B, 'Fornecedor da B SINTETICO');
    const product = async (id: string, scope: PurchaseScope, name: string, sku: string, gtin: string | null, lots = false) => {
      await adminCompanyScope(admin, scope);
      await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, gtin, sale_price, cost_price, owner_id, tracks_lots, tracks_expiry)
        VALUES ($1, $2, $3, 'produto', $4, $5, $6, 10.00, NULL, 'dono', $7, $7)`, [id, scope.tenantId, scope.companyId, `${name} SINTETICO`, sku, gtin, lots]);
    };
    await product(ids.paraf, A, 'Parafuso', 'PARAF-SINT-01', '7891234567895');
    await product(ids.porca, A, 'Porca', 'PORCA-SINT-02', null);
    await product(ids.arruela, A, 'Arruela', 'ARRUELA-SINT-03', null);
    await product(ids.copo, A, 'Copo', 'COPO-UN', null);
    await product(ids.leite, A, 'Leite', 'LEITE-SINT', null, true);
    await product(ids.produtoB, B, 'Parafuso da B', 'PARAF-SINT-01', null);
    ids.locationA = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
    ids.locationB = (await database.withTenantScope(B, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, B, 'teste', null))).id;
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = ['purchase_xml_entries', 'purchase_supplier_product_links', 'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts',
          'purchase_order_events', 'purchase_order_lines', 'purchase_orders'];
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of [...tables, 'purchase_approval_rules', 'purchase_sequences']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      // O registro da importação F2-I2 tem RLS forçado para todo papel, com filtro de unidade: apaga no escopo de cada empresa.
      for (const scope of [A, B]) {
        await adminCompanyScope(admin, scope);
        await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [ids.unitA]);
        await admin.query('DELETE FROM public.fiscal_received_product_imports WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
      }
      await admin.query("SELECT set_config('dz23.business_unit_ids', '', false)");
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await second?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  it('o app roda como dz23_app e o migrador como dz23_migrator', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
  });

  it('entrada por XML: recebimento de origem xml com o vProd e o custo rateado; três saldos e o movimento com depósito; a entrada da nota gravada', async () => {
    const doc = await received(A, ids.establishmentA, KEY_3_ITENS, readFixture('nfe-3-itens-frete-ipi-st.SINTETICO.xml'));
    const service = entriesOn(database);
    const { preview, result } = await confirmFromPreview(service, ctx(A, 'estoquista-c3'), { receivedDocumentId: doc, locationId: ids.locationA });
    expect(preview.lines.map((line) => [line.suggestion.reason, line.suggestion.productId, line.costCents])).toEqual([
      ['gtin', ids.paraf, 2750], ['codigo_fornecedor', ids.porca, 1498], ['codigo_fornecedor', ids.arruela, 322]]);
    expect(result).toMatchObject({ replayed: false, receipt: { status: 'confirmado', source: 'xml', receivedFiscalDocumentId: doc, totalCostCents: 4570 } });
    expect(await sql(A, `SELECT r.source, r.received_fiscal_document_id::text AS doc, r.goods_cents::text AS goods, r.total_cost_cents::text AS cost
      FROM public.purchase_receipts AS r WHERE r.id = $1`, [result.receiptId])).toEqual([{ source: 'xml', doc, goods: '4133', cost: '4570' }]);
    expect(await sql(A, `SELECT l.xml_item_number AS item, l.qty::text AS qty, l.product_cents::text AS product, l.unit_price_cents::text AS unit, l.cost_cents::text AS cost
      FROM public.purchase_receipt_lines AS l WHERE l.receipt_id = $1 ORDER BY l.line_no`, [result.receiptId])).toEqual([
      { item: 1, qty: '10.000', product: '2500', unit: '250', cost: '2750' },
      // 13,33 ÷ 4,000 = 3,3325 → 333 (meio-par só na referência); o produto da linha continua o vProd (1333), nunca 4 × 333.
      { item: 2, qty: '4.000', product: '1333', unit: '333', cost: '1498' },
      { item: 3, qty: '3.000', product: '300', unit: '100', cost: '322' }]);
    expect(await sql(A, `SELECT m.movement_type AS kind, m.quantity::text AS qty, m.value_cents::text AS value, (m.location_id = $2::uuid) AS here, m.origin_kind AS origin
      FROM public.inventory_stock_movements AS m WHERE m.tenant_id = $3 AND m.company_id = $4 AND m.product_id = $1`, [ids.paraf, ids.locationA, A.tenantId, A.companyId]))
      .toEqual([{ kind: 'purchase_receipt', qty: '10.000', value: '2750', here: true, origin: 'purchase_receipt' }]);
    expect(await sql(A, `SELECT s.stock::text AS stock, s.stock_value_cents::text AS value FROM public.inventory_item_stock AS s
      WHERE s.tenant_id = $1 AND s.company_id = $2 AND s.product_id = $3`, [A.tenantId, A.companyId, ids.porca])).toEqual([{ stock: '4.000', value: '1498' }]);
    expect(await sql(A, `SELECT e.kind, e.access_key, e.receipt_id::text AS receipt, e.received_tenant_id::text AS rt FROM public.purchase_xml_entries AS e
      WHERE e.tenant_id = $1 AND e.company_id = $2 AND e.access_key = $3`, [A.tenantId, A.companyId, KEY_3_ITENS]))
      .toEqual([{ kind: 'entrada_xml', access_key: KEY_3_ITENS, receipt: result.receiptId, rt: A.tenantId }]);
    expect((await sql(A, "SELECT action FROM public.audit_trail WHERE tenant_id = $1 AND action = 'purchases.xml_entry.confirm'", [tenantId])).length).toBe(1);
  });

  it('duas entradas simultâneas da mesma nota (duas conexões, chaves diferentes) → uma; a outra recebe 409 PURCHASE_XML_ALREADY_ENTERED', async () => {
    const doc = await received(A, ids.establishmentA, KEY_CX12, readFixture('nfe-cx12.SINTETICO.xml'));
    const choices: XmlEntryChoiceInput[] = [{ xmlItem: 1, productId: ids.copo, conversionFactor4: 120_000, saveLink: true }];
    const preview = await entriesOn(database).preview(ctx(A, 'estoquista-c3'), { receivedDocumentId: doc, locationId: ids.locationA, choices });
    const race = await Promise.allSettled([database, second].map((db) => entriesOn(db).confirm(ctx(A, 'estoquista-c3'), {
      receivedDocumentId: doc, locationId: ids.locationA, choices, previewHash: preview.previewHash, idempotencyKey: key('corrida') })));
    expect(race.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = race.find((outcome) => outcome.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(PurchaseXmlError);
    expect(rejected.reason).toMatchObject({ code: 'PURCHASE_XML_ALREADY_ENTERED' });
    expect(await sql(A, `SELECT m.quantity::text AS qty, m.value_cents::text AS value FROM public.inventory_stock_movements AS m
      WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.product_id = $3`, [A.tenantId, A.companyId, ids.copo])).toEqual([{ qty: '24.000', value: '12000' }]);
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.purchase_xml_entries WHERE tenant_id = $1 AND company_id = $2 AND access_key = $3', [A.tenantId, A.companyId, KEY_CX12]))
      .toEqual([{ n: 1 }]);
    // Vínculo salvo uma vez (versão 1); a próxima nota do fornecedor já sugere pelo vínculo.
    expect(await sql(A, "SELECT supplier_code, purchase_unit, conversion_factor::text AS factor, version FROM public.purchase_supplier_product_links WHERE tenant_id = $1 AND company_id = $2",
      [A.tenantId, A.companyId])).toEqual([{ supplier_code: 'COPO-CX12-SINT', purchase_unit: 'CX', factor: '12.0000', version: 1 }]);
  });

  it('mesma chave de acesso em empresas diferentes entra em cada uma; a empresa B não lê a nota da A (404) nem a entrada (RLS)', async () => {
    const docB = await received(B, ids.establishmentB, KEY_3_ITENS, readFixture('nfe-3-itens-frete-ipi-st.SINTETICO.xml'));
    const docA = (await sql<{ id: string }>(A, 'SELECT id::text AS id FROM public.fiscal_received_documents WHERE tenant_id = $1::uuid AND company_id = $2::uuid AND access_key = $3',
      [A.tenantId, A.companyId, KEY_3_ITENS]))[0]!.id;
    const service = entriesOn(database);
    expect(await codeOf(service.preview(ctx(B, 'estoquista-b'), { receivedDocumentId: docA, locationId: ids.locationB }))).toBe('PURCHASE_XML_DOCUMENT_NOT_FOUND');
    const choices = [1, 2, 3].map((xmlItem) => ({ xmlItem, productId: ids.produtoB, conversionFactor4: 10_000 }));
    const { result } = await confirmFromPreview(service, ctx(B, 'estoquista-b'), { receivedDocumentId: docB, locationId: ids.locationB, choices });
    expect(result.replayed).toBe(false);
    expect(await asApp(B, async () => (await app.query('SELECT count(*)::int AS n FROM public.purchase_xml_entries WHERE company_id = $1', [A.companyId])).rows)).toEqual([{ n: 0 }]);
    expect(await asApp(B, () => failure(app.query(`INSERT INTO public.purchase_xml_entries (tenant_id, company_id, kind, access_key, fiscal_product_import_id, created_by)
      VALUES ($1, $2, 'importacao_produtos', $3, gen_random_uuid(), 'intruso')`, [A.tenantId, A.companyId, keyFor(1)])))).toMatchObject({ code: '42501' });
    expect(await asApp(B, async () => (await app.query('SELECT count(*)::int AS n FROM public.purchase_supplier_product_links WHERE company_id = $1', [A.companyId])).rows))
      .toEqual([{ n: 0 }]);
  });

  it('lote e validade do rastro: dois lotes viram duas entradas com o lote criado pelo razão (newLot, T2)', async () => {
    const doc = await received(A, ids.establishmentA, keyFor(10), lotXml(keyFor(10)));
    const { result } = await confirmFromPreview(entriesOn(database), ctx(A, 'estoquista-c3'), { receivedDocumentId: doc, locationId: ids.locationA });
    expect(result.movements.map((movement) => [movement.qtyMilli, movement.valueCents])).toEqual([[6_000, 2999], [4_000, 2000]]);
    expect(await sql(A, `SELECT l.code, l.expires_on::text AS expires FROM public.inventory_lots AS l WHERE l.tenant_id = $1 AND l.company_id = $2 AND l.product_id = $3 ORDER BY l.code`,
      [A.tenantId, A.companyId, ids.leite])).toEqual([{ code: 'L-A', expires: '2027-12-31' }, { code: 'L-B', expires: '2028-01-31' }]);
  });

  it('nota cancelada, de homologação ou sem XML não entra; nada é gravado', async () => {
    const service = entriesOn(database);
    const cancelled = await received(A, ids.establishmentA, keyFor(20), readFixture('nfe-cx12.SINTETICO.xml'), { status: 'cancelada' });
    expect(await codeOf(service.preview(ctx(A, 'estoquista-c3'), { receivedDocumentId: cancelled, locationId: ids.locationA }))).toBe('PURCHASE_XML_NOT_ENTERABLE');
    const homolog = await received(A, ids.establishmentA, keyFor(21), readFixture('nfe-homologacao.SINTETICO.xml'), { environment: 'homologacao' });
    expect(await codeOf(service.preview(ctx(A, 'estoquista-c3'), { receivedDocumentId: homolog, locationId: ids.locationA }))).toBe('PURCHASE_XML_HOMOLOGATION');
    const noXml = await received(A, ids.establishmentA, keyFor(22), null);
    expect(await codeOf(service.preview(ctx(A, 'estoquista-c3'), { receivedDocumentId: noXml, locationId: ids.locationA }))).toBe('PURCHASE_XML_UNAVAILABLE');
  });

  it('pedido de compra vinculado: emitente diferente do fornecedor → 422; quantidade a mais pede aceite (C2) e o pedido fica recebido', async () => {
    const orders = new PurchaseOrderService({ backend: postgresPurchaseBackend(database), now });
    const approvedOrder = async (supplierPartyId: string): Promise<PurchaseOrder> => {
      const creator = ctx(A, 'comprador-c3', BUYER_APPROVER);
      const { order: created } = await orders.create(creator, { supplierPartyId, locationId: ids.locationA,
        lines: [{ productId: ids.copo, qtyMilli: 1_000, purchaseUnit: 'CX', conversionFactor4: 120_000, unitPriceCents: 6000 }] }, key('pedido'));
      await orders.submit(creator, created.id);
      const approver = ctx(A, 'aprovador-c3', BUYER_APPROVER);
      const { previewHash } = await orders.preview(approver, created.id);
      return (await orders.approve(approver, created.id, { previewHash, idempotencyKey: key('aprova') })).order;
    };
    const otherSupplier = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Outro fornecedor SINTETICO', 'cnpj', '11444777000161', 'f5-c3', 'f5-c3', 'f5-c3')`, [otherSupplier, A.tenantId, A.companyId]);
    const order = await approvedOrder(ids.supplierA);
    const wrongOrder = await approvedOrder(otherSupplier);
    // O XML da cx12 com a chave desta nota (o leitor confere a chave do XML com a da nota).
    const doc = await received(A, ids.establishmentA, keyFor(30), cx12With(keyFor(30)));
    const service = entriesOn(database);
    expect(await codeOf(service.preview(ctx(A, 'estoquista-c3'), { receivedDocumentId: doc, locationId: ids.locationA, purchaseOrderId: wrongOrder.id })))
      .toBe('PURCHASE_XML_SUPPLIER_MISMATCH');
    const keeper = ctx(A, 'estoquista-c3');
    const preview = await service.preview(keeper, { receivedDocumentId: doc, locationId: ids.locationA, purchaseOrderId: order.id });
    expect(preview.divergences).toEqual([expect.objectContaining({ kind: 'quantidade_a_mais', expected: '1.000', received: '2.000' })]);
    expect(await codeOf(service.confirm(keeper, { receivedDocumentId: doc, locationId: ids.locationA, purchaseOrderId: order.id, previewHash: preview.previewHash,
      idempotencyKey: key('xml') }))).toBe('PURCHASE_DIVERGENCE_NOT_ACCEPTED');
    const result = await service.confirm(ctx(A, 'aprovador-c3', BUYER_APPROVER), { receivedDocumentId: doc, locationId: ids.locationA, purchaseOrderId: order.id,
      previewHash: preview.previewHash, idempotencyKey: key('xml'), acceptedDivergenceIds: preview.pendingDivergenceIds });
    expect(result.orderStatus).toBe('recebido');
    expect(await sql(A, 'SELECT received_qty::text AS received FROM public.purchase_order_lines WHERE order_id = $1', [order.id])).toEqual([{ received: '2.000' }]);
  });

  it('banco: recebimento de origem xml sem a entrada da nota não fecha a transação; item do XML não entra em recebimento manual; só inserção', async () => {
    const doc = await received(A, ids.establishmentA, keyFor(40), readFixture('nfe-cx12.SINTETICO.xml'));
    const orphan = await asApp(A, () => failure((async () => {
      await app.query(`INSERT INTO public.purchase_receipts (id, tenant_id, company_id, supplier_party_id, location_id, status, source, received_fiscal_document_id, idempotency_key,
          request_fingerprint, created_by) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'rascunho', 'xml', $5, 'chave-sintetica-0001-xml', repeat('a', 64), 'intruso')`,
      [A.tenantId, A.companyId, ids.supplierA, ids.locationA, doc]);
      await app.query('SET CONSTRAINTS ALL IMMEDIATE');
    })()));
    expect(orphan).toMatchObject({ code: '23514', message: 'PURCHASE_XML_ENTRY_REQUIRED' });
    const mismatch = await asApp(A, () => failure((async () => {
      const receipt = randomUUID();
      await app.query(`INSERT INTO public.purchase_receipts (id, tenant_id, company_id, supplier_party_id, location_id, status, source, idempotency_key, request_fingerprint, created_by)
        VALUES ($1, $2, $3, $4, $5, 'rascunho', 'manual', 'chave-sintetica-0002-man', repeat('a', 64), 'intruso')`, [receipt, A.tenantId, A.companyId, ids.supplierA, ids.locationA]);
      await app.query(`INSERT INTO public.purchase_receipt_lines (tenant_id, company_id, receipt_id, line_no, product_id, qty, purchase_unit, conversion_factor, stock_qty,
          unit_price_cents, product_cents, cost_cents, xml_item_number, created_by)
        VALUES ($1, $2, $3, 1, $4, 1, 'UN', 1, 1, 100, 999, 999, 1, 'intruso')`, [A.tenantId, A.companyId, receipt, ids.copo]);
    })()));
    expect(mismatch).toMatchObject({ code: '23514', message: 'PURCHASE_RECEIPT_XML_LINE_MISMATCH' });
    expect(await asApp(A, () => failure(app.query("UPDATE public.purchase_xml_entries SET created_by = 'x' WHERE tenant_id = $1", [A.tenantId])))).toMatchObject({ code: '42501' });
    expect(await asApp(A, () => failure(app.query('DELETE FROM public.purchase_supplier_product_links WHERE tenant_id = $1', [A.tenantId])))).toMatchObject({ code: '42501' });
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      expect(await failure(admin.query("UPDATE public.purchase_xml_entries SET created_by = 'x' WHERE tenant_id = $1", [A.tenantId]))).toMatchObject({ code: '42501', message: 'PURCHASE_XML_APPEND_ONLY' });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  /*
   * F5-L1 (R-F5-01, ADR-0007 P-06), antigo → novo: até a L1 a importação F2-I2 da nota recebida passava pelo razão (movimento
   * 'nota_importada' com depósito, custo do item, entrada 'importacao_produtos' que ocupava a "uma entrada por nota"). Desde o
   * corte ela SÓ cadastra ou vincula os produtos no catálogo: nenhum movimento, saldo, lote ou custo de estoque, e a nota fica
   * livre para a entrada por XML — a ÚNICA porta de estoque vinda de nota. Os quatro testes abaixo provam isso no lugar das
   * provas antigas (razão pela importação; zero divergência; mesmo custo pelos dois caminhos; uma entrada entre os dois).
   */
  const movementsOfImport = (scope: PurchaseScope, importKey: string) => sql<{ n: number }>(scope, `SELECT count(*)::int AS n FROM public.inventory_stock_movements AS m
    WHERE m.tenant_id = $1 AND m.company_id = $2 AND (m.effect_key LIKE $3 OR m.origin_kind = 'nota_importada')`, [scope.tenantId, scope.companyId, `fiscal-import:${importKey}:%`]);

  it('F5-L1: importação F2-I2 só cadastra no catálogo — nenhum movimento, saldo ou custo de estoque; repetida devolve o gravado; a nota não ocupa a entrada', async () => {
    const importer = new DrizzleFiscalProductImportRepository(database, async (events, tx) => {
      for (const event of events) await auditService.recordInTransaction(auditRequest, { ...event, scope: A, actorId: 'importador-c3' }, tx);
    });
    const payload = { items: [{ codigo_produto: 'PARAF-SINT-01', descricao: 'Parafuso SINTETICO', quantidade_comercial: '5.0000', valor_unitario_comercial: '2.50', valor_bruto: '12.50' }] };
    const products = parseReceivedInvoiceProducts(payload);
    const context = { tenantId: A.tenantId, companyId: A.companyId, actorId: 'importador-c3', requestId: 'req-f5-c3-f2i2' };
    const importKey = keyFor(50);
    const stockBefore = await sql(A, 'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, ids.paraf]);
    // Antes: 10,000 da entrada por XML (2750); a importação somava 5,000 (1250). Agora o saldo não muda.
    expect(stockBefore).toEqual([{ stock: '10.000', value: '2750' }]);
    const first = await importer.import(context, importKey, products, ids.unitA);
    expect(first).toMatchObject({ replayed: false, updated: 1, products: [{ id: ids.paraf, sku: 'PARAF-SINT-01' }] });
    const replay = await importer.import(context, importKey, products, ids.unitA);
    expect(replay).toMatchObject({ replayed: true, updated: 1 });
    expect(await movementsOfImport(A, importKey)).toEqual([{ n: 0 }]);
    expect(await sql(A, 'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, ids.paraf])).toEqual(stockBefore);
    // Nem a unidade da importação ganha saldo (antes: 5,000 na unidade e no depósito da unidade).
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_balances WHERE tenant_id = $1 AND company_id = $2 AND business_unit_id = $3::uuid AND product_id = $4::uuid',
      [A.tenantId, A.companyId, ids.unitA, ids.paraf])).toEqual([{ n: 0 }]);
    // A importação fica registrada (idempotência pela chave), mas não ocupa a "uma entrada por nota".
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.purchase_xml_entries WHERE tenant_id = $1 AND company_id = $2 AND access_key = $3',
      [A.tenantId, A.companyId, importKey])).toEqual([{ n: 0 }]);
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [ids.unitA]);
    try {
      // Junção O9: a importação pós-corte grava o marcador próprio 'focus_nfe_catalogo' (só catálogo): o semeio da 000700, que conta
      // as importações antigas 'focus_nfe' (que gravavam estoque), não a trata como entrada se a 000700 for desfeita e refeita.
      expect((await admin.query('SELECT business_unit_id::text AS unit, provider_id FROM public.fiscal_received_product_imports WHERE tenant_id = $1 AND company_id = $2 AND access_key = $3',
        [A.tenantId, A.companyId, importKey])).rows).toEqual([{ unit: ids.unitA, provider_id: 'focus_nfe_catalogo' }]);
    } finally {
      await admin.query("SELECT set_config('dz23.business_unit_ids', '', false)");
    }
  });

  it('F5-L1: importação F2-I2 sem unidade (empresa B) não grava estoque; a conferência do estoque continua sem divergência', async () => {
    const importer = new DrizzleFiscalProductImportRepository(database, async (events, tx) => {
      for (const event of events) await auditService.recordInTransaction(auditRequest, { ...event, scope: B, actorId: 'importador-c3' }, tx);
    });
    const movementsBefore = await sql(B, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [B.tenantId, B.companyId]);
    const result = await importer.import({ tenantId: B.tenantId, companyId: B.companyId, actorId: 'importador-c3', requestId: 'req-f5-c3-f2i2-b' }, keyFor(70),
      parseReceivedInvoiceProducts({ items: [{ codigo_produto: 'PARAF-SINT-01', descricao: 'Parafuso SINTETICO', quantidade_comercial: '2.0000', valor_unitario_comercial: '3.00',
        valor_bruto: '6.00' }] }));
    expect(result).toMatchObject({ replayed: false, updated: 1 });
    // Antes: um movimento 'entry' de 600 no depósito principal. Agora: nenhum movimento novo na empresa.
    expect(await movementsOfImport(B, keyFor(70))).toEqual([{ n: 0 }]);
    expect(await sql(B, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [B.tenantId, B.companyId])).toEqual(movementsBefore);
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(B))).toEqual([]);
  });

  it('F5-L1 (FIX-F5-O4 M3): a mesma nota (desconto, frete, seguro, IPI, ST) dá o MESMO custo no razão nas duas empresas — pela entrada por XML; a importação F2-I2 não grava custo', async () => {
    const importer = new DrizzleFiscalProductImportRepository(database, async (events, tx) => {
      for (const event of events) await auditService.recordInTransaction(auditRequest, { ...event, scope: B, actorId: 'importador-fixo4' }, tx);
    });
    const importKey = keyFor(80);
    await importer.import({ tenantId: B.tenantId, companyId: B.companyId, actorId: 'importador-fixo4', requestId: 'req-fixo4-m3' }, importKey,
      parseReceivedInvoiceProducts(NOTA_3_ITENS_JSON));
    const viaXml = (scope: PurchaseScope) => sql<{ item: number; cost: string }>(scope, `SELECT l.xml_item_number AS item, l.cost_cents::text AS cost FROM public.purchase_receipt_lines AS l
      JOIN public.purchase_receipts AS r ON r.tenant_id = l.tenant_id AND r.company_id = l.company_id AND r.id = l.receipt_id
      JOIN public.fiscal_received_documents AS d ON d.id = r.received_fiscal_document_id
      WHERE r.tenant_id = $1 AND r.company_id = $2 AND d.access_key = $3 ORDER BY l.xml_item_number`, [scope.tenantId, scope.companyId, KEY_3_ITENS]);
    const ledgerCost = (scope: PurchaseScope) => sql<{ cost: string }>(scope, `SELECT COALESCE(sum(m.value_cents), 0)::text AS cost FROM public.inventory_stock_movements AS m
      JOIN public.purchase_receipts AS r ON r.tenant_id = m.tenant_id AND r.company_id = m.company_id AND r.id::text = m.origin_id::text
      JOIN public.fiscal_received_documents AS d ON d.id = r.received_fiscal_document_id
      WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.origin_kind = 'purchase_receipt' AND d.access_key = $3`, [scope.tenantId, scope.companyId, KEY_3_ITENS]);
    // Antes: A pela entrada por XML e B pela importação. Agora as duas pela entrada por XML (B entrou no teste das duas empresas).
    expect(await viaXml(A)).toEqual([{ item: 1, cost: '2750' }, { item: 2, cost: '1498' }, { item: 3, cost: '322' }]);
    expect(await viaXml(B)).toEqual(await viaXml(A));
    expect(await ledgerCost(A)).toEqual([{ cost: '4570' }]);
    expect(await ledgerCost(B)).toEqual(await ledgerCost(A));
    expect(await movementsOfImport(B, importKey)).toEqual([{ n: 0 }]);
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(B))).toEqual([]);
  });

  it('F5-L1: nota importada pela F2-I2 entra por XML (uma vez só); nota que entrou por XML ainda pode ser importada no catálogo, sem estoque', async () => {
    const service = entriesOn(database);
    // Antes: a nota da importação F2-I2 (chave do primeiro teste da F2-I2) era recusada aqui com enteredBy 'importacao_produtos'.
    const viaImport = await received(A, ids.establishmentA, keyFor(50), cx12With(keyFor(50)));
    const { result } = await confirmFromPreview(service, ctx(A, 'estoquista-c3'), { receivedDocumentId: viaImport, locationId: ids.locationA });
    expect(result).toMatchObject({ replayed: false, receipt: { source: 'xml', receivedFiscalDocumentId: viaImport } });
    // A "uma entrada por nota" continua: a segunda entrada por XML da mesma nota é recusada.
    const again = await service.preview(ctx(A, 'estoquista-c3'), { receivedDocumentId: viaImport, locationId: ids.locationA }).then(() => null, (error: unknown) => error);
    expect(again).toMatchObject({ code: 'PURCHASE_XML_ALREADY_ENTERED', details: { enteredBy: 'entrada_xml' } });
    expect(await sql(A, 'SELECT kind FROM public.purchase_xml_entries WHERE tenant_id = $1 AND company_id = $2 AND access_key = $3', [A.tenantId, A.companyId, keyFor(50)]))
      .toEqual([{ kind: 'entrada_xml' }]);
    // Antes: a importação F2-I2 de uma nota que entrou por XML era recusada (409 FISCAL_IMPORT_STOCK_ALREADY_ENTERED). Agora ela só
    // mexe no catálogo, então importa — e nenhum movimento de estoque nasce dela.
    const importer = new DrizzleFiscalProductImportRepository(database, async (events, tx) => {
      for (const event of events) await auditService.recordInTransaction(auditRequest, { ...event, scope: A, actorId: 'importador-c3' }, tx);
    });
    const before = await sql(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]);
    const imported = await importer.import({ tenantId: A.tenantId, companyId: A.companyId, actorId: 'importador-c3', requestId: 'req' }, KEY_CX12,
      parseReceivedInvoiceProducts({ items: [{ codigo_produto: 'COPO-UN', descricao: 'Copo SINTETICO', quantidade_comercial: '1', valor_unitario_comercial: '1.00' }] }));
    expect(imported).toMatchObject({ replayed: false, updated: 1, products: [{ id: ids.copo }] });
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId])).toEqual(before);
    expect(await sql(A, 'SELECT kind FROM public.purchase_xml_entries WHERE tenant_id = $1 AND company_id = $2 AND access_key = $3', [A.tenantId, A.companyId, KEY_CX12]))
      .toEqual([{ kind: 'entrada_xml' }]);
  });

  it('depois de tudo (entradas por XML e importação F2-I2), a conferência do estoque acha zero divergência', async () => {
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(B))).toEqual([]);
  });

  it('ciclo up → down → up: recusa fora de transação e com dado; o up de novo semeia a importação F2-I2 antiga (numa transação desfeita no fim)', async () => {
    const tables = async () => (await admin.query<{ name: string }>(
      "SELECT c.relname AS name FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname IN ('purchase_xml_entries', 'purchase_supplier_product_links') ORDER BY 1",
    )).rows.map((row) => row.name);
    const column = async () => (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'purchase_receipt_lines' AND column_name = 'xml_item_number'")).rows[0]!.n;
    expect(await tables()).toEqual(['purchase_supplier_product_links', 'purchase_xml_entries']);
    expect(await runDownStatementByStatement(admin, downSql)).toMatchObject({ code: 'P0001', message: 'DZ23_F5_ENTRADA_XML_DOWN_NOT_IN_TRANSACTION' });
    expect(await tables()).toHaveLength(2);
    await admin.query('BEGIN');
    try {
      expect(await failure(admin.query(downSql))).toMatchObject({ code: 'P0001', message: expect.stringMatching(/^DZ23_F5_ENTRADA_XML_DOWN_HAS_ROWS:\d+$/u) });
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      // Esvazia, só nesta transação, o que o down recusaria (entradas por XML, vínculos e os recebimentos de origem xml).
      for (const table of ['purchase_xml_entries', 'purchase_supplier_product_links', 'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      }
      await admin.query("DELETE FROM public.purchase_xml_entries WHERE kind <> 'importacao_produtos'");
      await admin.query('DELETE FROM public.purchase_supplier_product_links');
      // FIX-CUSTO-2027: os impostos da linha apontam para a linha do recebimento.
      await admin.query('DELETE FROM public.purchase_receipt_line_reform_taxes');
      await admin.query("DELETE FROM public.purchase_receipt_divergences AS d USING public.purchase_receipts AS r WHERE d.receipt_id = r.id AND r.source = 'xml'");
      await admin.query("DELETE FROM public.purchase_receipt_lines AS l USING public.purchase_receipts AS r WHERE l.receipt_id = r.id AND r.source = 'xml'");
      await admin.query("DELETE FROM public.purchase_receipts WHERE source = 'xml'");
      for (const table of ['purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts']) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query(downSql);
      expect(await tables()).toEqual([]);
      expect(await column()).toBe(0);
      const functions = await admin.query("SELECT count(*)::int AS total FROM pg_proc WHERE proname IN ('purchase_xml_append_only', 'purchase_receipt_line_xml_guard', 'purchase_receipt_xml_entry_required', 'purchase_xml_entry_guard')");
      expect(functions.rows[0].total).toBe(0);
      // Uma importação F2-I2 feita ANTES desta migração (o caminho antigo gravava estoque de cada produto): o up de novo a semeia.
      const oldKey = keyFor(60);
      // FIX-F5-O4 (B7): importação F2-I2 antiga SEM produto (created 0, updated 0): o caminho antigo não gravou estoque nenhum
      // (a entrada era por produto) — não ocupa a chave nem bloqueia a entrada por XML.
      const emptyKey = keyFor(62);
      await adminCompanyScope(admin, A, true);
      await admin.query(`INSERT INTO public.fiscal_received_product_imports (id, tenant_id, company_id, access_key, provider_id, result, created_by, created_at)
        VALUES (gen_random_uuid(), $1, $2, $3, 'focus_nfe', $4::jsonb, 'legado', now())`,
      [A.tenantId, A.companyId, oldKey, JSON.stringify({ created: 1, updated: 0, products: [{ id: ids.copo, sku: 'COPO-UN', name: 'Copo SINTETICO' }] })]);
      await admin.query(`INSERT INTO public.fiscal_received_product_imports (id, tenant_id, company_id, access_key, provider_id, result, created_by, created_at)
        VALUES (gen_random_uuid(), $1, $2, $3, 'focus_nfe', '{"created":0,"updated":0,"products":[]}'::jsonb, 'legado', now())`, [A.tenantId, A.companyId, emptyKey]);
      await admin.query(`INSERT INTO public.fiscal_received_product_imports (id, tenant_id, company_id, access_key, provider_id, result, created_by, created_at)
        VALUES (gen_random_uuid(), $1, $2, $3, 'xml_recebido', '{"created":0,"updated":0,"products":[]}'::jsonb, 'f4-f3', now())`, [A.tenantId, A.companyId, keyFor(61)]);
      await admin.query("SELECT set_config('dz23.tenant_id', '', true), set_config('dz23.company_id', '', true)");
      await admin.query(upSql);
      expect(await tables()).toEqual(['purchase_supplier_product_links', 'purchase_xml_entries']);
      expect(await column()).toBe(1);
      await adminCompanyScope(admin, A, true);
      const seeded = await admin.query('SELECT kind, access_key FROM public.purchase_xml_entries WHERE tenant_id = $1 AND company_id = $2 AND access_key = ANY($3::text[]) ORDER BY access_key',
        [A.tenantId, A.companyId, [oldKey, keyFor(61), keyFor(50), emptyKey]]);
      // A importação da F4-F3 (só catálogo, sem estoque) e a F2-I2 antiga sem produto não ocupam a chave; a F2-I2 antiga com
      // produto ocupa. Junção O9 (defeito achado pela F5-RW9, corrigido): a importação feita neste teste (keyFor(50)) já é da
      // F5-L1 — só catálogo, sem estoque, com o marcador 'focus_nfe_catalogo' — e NÃO ocupa a chave quando a 000700 é refeita.
      expect(seeded.rows).toEqual([{ kind: 'importacao_produtos', access_key: oldKey }]);
      const rls = await admin.query("SELECT relforcerowsecurity AS forced FROM pg_class WHERE oid = 'public.fiscal_received_product_imports'::regclass");
      expect(rls.rows).toEqual([{ forced: true }]);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await tables()).toEqual(['purchase_supplier_product_links', 'purchase_xml_entries']);
  });
});
