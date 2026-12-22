import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ReceivedPayableService, postgresReceivedPayableBackend } from '../api/src/fiscal/received/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { PostgresOpenManualReceiptStore, ReceiptNoteLinkService, postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { PurchaseXmlEntryService, postgresXmlEntryBackend } from '../api/src/purchases/xml-entry/index.js';
import { PostgresXmlEntryRepository } from '../api/src/purchases/xml-entry/xml-entry.repository.js';
import { validEnv } from './helpers/env.js';
import { runDownAutocommitEachStatement, runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { BUYER_APPROVER, accessWith } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ, KEY_CX12, readFixture } from './helpers/purchase-xml-entry-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ReceivedPayableContext } from '../api/src/fiscal/received/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';

/*
 * FIX-O10B (M-03 da revisão independente F5-J3) no Postgres real (banco descartável dz23_o10b; todas as migrações), como
 * dz23_app (o migrador só prepara e confere):
 *   - recebimento manual SEM pedido e SEM nota e depois a MESMA nota pela entrada por XML → 409 PURCHASE_XML_OPEN_MANUAL_RECEIPT,
 *     estoque e contas iguais (antes: estoque em dobro e duas contas);
 *   - a conta da nota pela F4 com o recebimento em aberto COM conta → 409 FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT (antes: a
 *     segunda conta; o vínculo só detectava depois com 409 PURCHASE_PAYABLE_DUPLICATE);
 *   - o caminho certo continua: ligar a nota ao recebimento (uma entrada, uma conta), entrada por XML sem recebimento em aberto,
 *     "é outra compra" (purchases.approve) e então a entrada por XML;
 *   - o banco como rede: os gatilhos recusam a entrada por XML e a conta nova da nota mesmo por SQL direto do app; a decisão é
 *     só inserção; RLS por empresa; ciclo up → down → up.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = readSql(new URL('20261213001500_f5_nota_x_recebimento_manual.sql', scriptsDir));
const downSql = readSql(new URL('down/20261213001500_f5_nota_x_recebimento_manual.sql', scriptsDir));

const STOCKKEEPER = accessWith(['view', 'create', 'edit']);
const auditRequest = { id: 'req-o10b', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const keyFor = (n: number) => `352612${EMITTER_CNPJ}55001${String(8_000_000 + n).padStart(9, '0')}1${String(n).padStart(8, '0')}${n % 10}`;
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

describeWithDatabase('FIX-O10B: nota × recebimento manual sem nota no PostgreSQL (dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  let B: PurchaseScope;
  const ids = { establishmentA: '', supplierA: randomUUID(), supplierB: randomUUID(), paraf: randomUUID(), copo: randomUUID(), locationA: '' };
  const objects = new Map<string, Uint8Array>();
  const storage = { getObject: async (key: string) => ({ body: objects.get(key) ?? new Uint8Array() }) };
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-10' });
  // Recebimentos confirmados 2 dias depois da emissão das notas (08/12): dentro da janela de 90 dias.
  const now = () => new Date('2026-12-10T12:00:00.000Z');
  let noteSeq = 0;

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
  const effects = postgresPurchaseReceiptEffects({ now });
  const receipts = () => new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), now, payable: effects });
  const xml = () => new PurchaseXmlEntryService({ backend: postgresXmlEntryBackend(database, { storage, ledger, now, payable: effects }) });
  const link = () => new ReceiptNoteLinkService<DatabaseTransaction>({ backend: { receipts: receipts(), entries: new PostgresXmlEntryRepository(), payables: effects.payables,
    openReceipts: new PostgresOpenManualReceiptStore() } });
  const f4 = () => new ReceivedPayableService({ backend: postgresReceivedPayableBackend(database) });
  const ctx = (scope: PurchaseScope, actorId: string, access: EffectiveAccess = BUYER_APPROVER): PurchaseActorContext => ({
    scope, actorId, access, businessUnitIds: [],
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });
  const f4Ctx = (scope: PurchaseScope): ReceivedPayableContext => ({
    ...scope, actorId: 'financeiro-o10b', access: 'system', requestId: 'req-o10b-f4',
    audit: async (event, tx) => { await auditService.recordInTransaction(auditRequest, { ...event, actorId: 'financeiro-o10b' }, tx!); },
  });
  const key = (label: string) => `${label}-${randomUUID()}`;
  const categoryA = () => defaultCategoryId(A, 'fornecedores_insumos');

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

  /** Nota recebida SINTETICA da cx12 (autorizada, produção, emitida em 08/12/2026) com o XML guardado; total 120,00. */
  async function note(scope: PurchaseScope = A): Promise<string> {
    noteSeq += 1;
    const id = randomUUID();
    const accessKey = keyFor(noteSeq);
    const body = cx12With(accessKey);
    await asApp(scope, async () => {
      await app.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
          issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
        VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, $6, 'Fornecedor SINTETICO Ltda', 12000, '2026-12-08T12:00:00Z', 'autorizada', 'completo', 'ciencia', 'teste:o10b')`,
      [id, scope.tenantId, scope.companyId, ids.establishmentA, accessKey, EMITTER_CNPJ]);
      const objectKey = `fiscal/${scope.tenantId}/${scope.companyId}/2026-12/${accessKey}-xml_recebido-${sha(body).slice(0, 16)}.xml`;
      objects.set(objectKey, body);
      await app.query(`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type,
          size_bytes, sha256, retention_class, retention_policy_version, created_by)
        VALUES ($1, $2, $3, $4, 'xml_recebido', 'open_notas_br', 'producao', $5, '2026-12', $6, 'application/xml', $7, $8, 'nota_fiscal', 1, 'teste:o10b')`,
      [randomUUID(), scope.tenantId, scope.companyId, id, ids.establishmentA, objectKey, body.byteLength, sha(body)]);
    }, true);
    return id;
  }

  const choices = () => [{ xmlItem: 1, productId: ids.copo, conversionFactor4: 120_000 }];
  const who = () => ctx(A, 'estoquista-o10b', STOCKKEEPER);
  const xmlPreview = (doc: string) => xml().preview(who(), { receivedDocumentId: doc, locationId: ids.locationA, choices: choices() });
  async function xmlConfirm(doc: string) {
    const preview = await xmlPreview(doc);
    return xml().confirm(who(), { receivedDocumentId: doc, locationId: ids.locationA, choices: choices(), previewHash: preview.previewHash, idempotencyKey: key('xml') });
  }

  /** Recebimento manual SEM pedido e sem nota, confirmado: 10 copos a 12,00 (a mercadoria da nota chegou antes dela). */
  async function manual(unitPriceCents = 1200) {
    const service = receipts();
    const buyer = ctx(A, 'comprador-o10b');
    const { receipt } = await service.start(buyer, { purchaseOrderId: null, supplierPartyId: ids.supplierA, locationId: ids.locationA }, key('inicio'));
    await service.setLines(buyer, receipt.id, [{ orderLineId: null, productId: ids.copo, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents,
      discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
    const preview = await service.preview(buyer, receipt.id);
    return (await service.confirm(buyer, receipt.id, { previewHash: preview.previewHash, idempotencyKey: key('confirma'), acceptedDivergenceIds: preview.pendingDivergenceIds })).receipt;
  }

  const stockMovements = async () => (await sql<{ n: number }>(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2',
    [A.tenantId, A.companyId]))[0]!.n;
  const copoStock = async () => (await sql<{ stock: string }>(A, 'SELECT stock::text AS stock FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
    [A.tenantId, A.companyId, ids.copo]))[0]?.stock ?? '0';
  const payablesOfNote = (doc: string) => sql<{ id: string; origin: string }>(A,
    'SELECT id::text AS id, origin FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin_ref = $3 ORDER BY id', [A.tenantId, A.companyId, doc]);
  const notePayable = async (doc: string) => (await sql<{ p: string | null }>(A, 'SELECT payable_document_id::text AS p FROM public.fiscal_received_documents WHERE id = $1', [doc]))[0]!.p;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'o10b-nota-x-recebimento', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [PurchaseScope, PurchaseScope];
    const row = await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:o10b') RETURNING id::text AS id`, [A.tenantId, A.companyId]);
    ids.establishmentA = row.rows[0]!.id;
    for (const [id, scope, name] of [[ids.supplierA, A, 'Fornecedor A SINTETICO'], [ids.supplierB, B, 'Fornecedor da B SINTETICO']] as const) {
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], $4, 'cnpj', $5, 'o10b', 'o10b', 'o10b')`, [id, scope.tenantId, scope.companyId, name, EMITTER_CNPJ]);
    }
    for (const [id, name, sku] of [[ids.paraf, 'Parafuso', 'PARAF-O10B'], [ids.copo, 'Copo', 'COPO-UN']] as const) {
      await adminCompanyScope(admin, A);
      await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id)
        VALUES ($1, $2, $3, 'produto', $4, $5, 10.00, 'dono')`, [id, A.tenantId, A.companyId, `${name} SINTETICO`, sku]);
    }
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx: DatabaseTransaction) => provisionFinanceDefaults(tx, scope));
    ids.locationA = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = ['purchase_note_receipt_dismissals', 'purchase_cost_alerts', 'purchase_xml_entries', 'purchase_supplier_product_links', 'purchase_receipt_divergences',
          'purchase_receipt_lines', 'purchase_receipts'];
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('ALTER TABLE public.catalog_items DISABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('UPDATE public.catalog_items SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE tenant_id = $1', [tenantId]);
        await admin.query('ALTER TABLE public.catalog_items ENABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await admin.query('BEGIN');
      try {
        for (const table of ['fiscal_document_files', 'fiscal_received_documents']) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        await admin.query('DELETE FROM public.fiscal_document_files WHERE tenant_id::text = $1', [tenantId]);
        await admin.query('DELETE FROM public.fiscal_received_documents WHERE tenant_id::text = $1', [tenantId]);
        for (const table of ['fiscal_document_files', 'fiscal_received_documents']) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  it('o app roda como dz23_app e o migrador como dz23_migrator; a tabela nova tem RLS ENABLE + FORCE e o app só SELECT/INSERT', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
    expect((await admin.query(`SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class WHERE oid = 'public.purchase_note_receipt_dismissals'::regclass`)).rows)
      .toEqual([{ rls: true, force: true }]);
    expect((await admin.query(`SELECT privilege_type FROM information_schema.role_table_grants WHERE table_name = 'purchase_note_receipt_dismissals' AND grantee = 'dz23_app'
      ORDER BY privilege_type`)).rows.map((r: { privilege_type: string }) => r.privilege_type)).toEqual(['INSERT', 'SELECT']);
  });

  it('sem recebimento manual em aberto, a entrada por XML continua entrando (uma entrada, a conta da nota)', async () => {
    const doc = await note();
    const result = await xmlConfirm(doc);
    expect(result.replayed).toBe(false);
    expect(await payablesOfNote(doc)).toEqual([{ id: result.payableDocumentId, origin: 'nota_recebida' }]);
  });

  it('M-03 cenário 1: recebimento manual sem pedido e depois a MESMA nota por XML → 409 com o recebimento; estoque e contas não dobram', async () => {
    const receipt = await manual();
    expect(receipt.payableDocumentId).not.toBeNull();
    const doc = await note();
    const before = { movements: await stockMovements(), stock: await copoStock() };
    const refused = await xmlPreview(doc).then(() => null, (error: { code?: string; details?: { openReceipts?: Array<{ id: string }> } }) => error);
    expect(refused).toMatchObject({ code: 'PURCHASE_XML_OPEN_MANUAL_RECEIPT', details: { openReceipts: [expect.objectContaining({ id: receipt.id })], hiddenCount: 0 } });
    expect(await stockMovements()).toBe(before.movements);
    expect(await copoStock()).toBe(before.stock);
    expect(await payablesOfNote(doc)).toEqual([]);
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.purchase_xml_entries WHERE tenant_id = $1 AND company_id = $2 AND received_fiscal_document_id = $3',
      [A.tenantId, A.companyId, doc])).toEqual([{ n: 0 }]);
  });

  it('M-03 cenário 2: conta da nota pela F4 com o recebimento em aberto COM conta → 409 e nenhuma segunda conta; o vínculo depois liga a conta que já existe', async () => {
    const receipt = await manual(1300);
    const doc = await note();
    expect(await codeOf(f4().createPayable(f4Ctx(A), doc, { categoryId: categoryA(), idempotencyKey: key('conta-f4') }))).toBe('FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT');
    expect(await payablesOfNote(doc)).toEqual([]);
    expect(await notePayable(doc)).toBeNull();
    expect((await f4().suggestPayable(f4Ctx(A), doc)).warnings.join(' ')).toMatch(/recebimento lançado à mão/u);
    // O caminho certo: ligar a nota ao recebimento (sem nova entrada no estoque, a conta 'compra' que já existe).
    const before = await stockMovements();
    const linked = await link().link(ctx(A, 'comprador-o10b'), receipt.id, { receivedDocumentId: doc, idempotencyKey: key('vinculo') });
    expect(linked.payableDocumentId).toBe(receipt.payableDocumentId);
    expect(await notePayable(doc)).toBe(receipt.payableDocumentId);
    expect(await stockMovements()).toBe(before);
    expect(await codeOf(f4().createPayable(f4Ctx(A), doc, { categoryId: categoryA(), idempotencyKey: key('conta-f4') }))).toBe('PAYABLE_ALREADY_CREATED');
    expect(await codeOf(xmlConfirm(doc))).toBe('PURCHASE_XML_ALREADY_ENTERED');
  });

  it('"é outra compra" (purchases.approve, com motivo): grava a decisão e a trilha; a nota entra por XML; o estoque entra uma vez por nota', async () => {
    // Os recebimentos ainda em aberto do fornecedor (o do cenário 1) seguram a nota nova até alguém decidir.
    const doc = await note();
    const open = (await xmlPreview(doc).then(() => null, (error: { details?: { openReceipts?: Array<{ id: string }> } }) => error))?.details?.openReceipts ?? [];
    expect(open.length).toBeGreaterThan(0);
    expect(await codeOf(link().dismiss(ctx(A, 'estoquista-o10b', STOCKKEEPER), { receivedDocumentId: doc, receiptIds: open.map((r) => r.id), reason: 'Outra compra, sem relação.' })))
      .toBe('ACCESS_ACTION_DENIED');
    const done = await link().dismiss(ctx(A, 'aprovador-o10b'), { receivedDocumentId: doc, receiptIds: open.map((r) => r.id), reason: 'Nota da reposição de janeiro, outra compra.' });
    expect(done).toMatchObject({ dismissedReceiptIds: open.map((r) => r.id).sort(), remainingOpenReceiptIds: [] });
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.purchase_note_receipt_dismissals WHERE tenant_id = $1 AND company_id = $2 AND received_fiscal_document_id = $3',
      [A.tenantId, A.companyId, doc])).toEqual([{ n: open.length }]);
    expect(await sql(A, "SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND action = 'purchases.receipt_note.dismiss' AND record_id = $2", [tenantId, doc]))
      .toEqual([{ n: 1 }]);
    const before = await stockMovements();
    const result = await xmlConfirm(doc);
    expect(result.replayed).toBe(false);
    expect(await stockMovements()).toBe(before + 1);
    expect(await payablesOfNote(doc)).toEqual([{ id: result.payableDocumentId, origin: 'nota_recebida' }]);
  });

  it('banco: os gatilhos recusam por SQL direto do app a entrada por XML e a conta NOVA da nota com recebimento em aberto; a decisão é só inserção; RLS', async () => {
    const receipt = await manual(1400);
    const doc = await note();
    // Entrada por XML (kind entrada_xml) direto: recusada antes das outras regras.
    expect(await asApp(A, () => failure(app.query(`INSERT INTO public.purchase_xml_entries (tenant_id, company_id, kind, access_key, received_fiscal_document_id, receipt_id,
        supplier_party_id, idempotency_key, request_fingerprint, preview_hash, created_by)
      SELECT $1, $2, 'entrada_xml', d.access_key, d.id, $4, $5, $6, 'f', 'h', 'intruso' FROM public.fiscal_received_documents AS d WHERE d.id = $3`,
    [A.tenantId, A.companyId, doc, receipt.id, ids.supplierA, key('chave-direta')])))).toMatchObject({ code: '23514', message: 'PURCHASE_NOTE_OPEN_MANUAL_RECEIPT' });
    // Conta nova da nota (origem nota_recebida) direto: recusada. Usa a conta nota_recebida de outra nota já lançada (só o gatilho decide).
    const other = (await sql<{ id: string }>(A, "SELECT id::text AS id FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin = 'nota_recebida' LIMIT 1",
      [A.tenantId, A.companyId]))[0]!.id;
    expect(await asApp(A, () => failure(app.query('UPDATE public.fiscal_received_documents SET payable_document_id = $2 WHERE id = $1', [doc, other]))))
      .toMatchObject({ code: '23514', message: 'PURCHASE_NOTE_OPEN_MANUAL_RECEIPT' });
    // Ligar a conta 'compra' do recebimento à nota (o vínculo) passa pelo gatilho.
    expect(await asApp(A, () => failure(app.query('UPDATE public.fiscal_received_documents SET payable_document_id = $2 WHERE id = $1', [doc, receipt.payableDocumentId]))))
      .toBe('ok');
    // A decisão: só inserção; B não lê nem grava a da A.
    await link().dismiss(ctx(A, 'aprovador-o10b'), { receivedDocumentId: doc, receiptIds: [receipt.id], reason: 'Teste do banco: outra compra.' });
    expect(await asApp(A, () => failure(app.query("UPDATE public.purchase_note_receipt_dismissals SET reason = 'adulterado' WHERE tenant_id = $1", [A.tenantId]))))
      .toMatchObject({ code: '42501' });
    expect(await asApp(A, () => failure(app.query('DELETE FROM public.purchase_note_receipt_dismissals WHERE tenant_id = $1', [A.tenantId])))).toMatchObject({ code: '42501' });
    expect(await asApp(B, async () => (await app.query('SELECT count(*)::int AS n FROM public.purchase_note_receipt_dismissals WHERE company_id = $1', [A.companyId])).rows))
      .toEqual([{ n: 0 }]);
    expect(await asApp(B, () => failure(app.query(`INSERT INTO public.purchase_note_receipt_dismissals (tenant_id, company_id, received_fiscal_document_id, receipt_id, reason, created_by)
      VALUES ($1, $2, $3, $4, 'intruso tentando', 'intruso')`, [A.tenantId, A.companyId, doc, receipt.id])))).toMatchObject({ code: '42501' });
  });

  it('nenhuma transação parada no servidor', async () => {
    const rows = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND pid <> pg_backend_pid()");
    expect(rows.rows).toEqual([{ n: 0 }]);
  });

  it('ciclo up → down → up: recusa fora de transação e com dado; numa transação limpa desfaz e refaz (desfeita no fim)', async () => {
    const shape = async () => (await admin.query<{ t: string | null; triggers: number }>(`SELECT pg_catalog.to_regclass('public.purchase_note_receipt_dismissals')::text AS t,
      (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('trg_purchase_xml_entries_a_open_manual_receipt', 'trg_fiscal_received_documents_a_open_manual_receipt')) AS triggers`)).rows[0]!;
    const before = await shape();
    expect(before).toEqual({ t: 'purchase_note_receipt_dismissals', triggers: 2 });
    expect(await runDownStatementByStatement(admin, downSql)).toMatchObject({ code: 'P0001', message: 'DZ23_F5_NOTA_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION' });
    const errors = await runDownAutocommitEachStatement(admin, downSql);
    expect(errors.map((error) => error.message)).toContain('DZ23_F5_NOTA_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION');
    expect(await shape()).toEqual(before);
    await admin.query('BEGIN');
    try {
      expect(await failure(admin.query(downSql))).toMatchObject({ code: 'P0001', message: expect.stringMatching(/^DZ23_F5_NOTA_X_RECEBIMENTO_DOWN_HAS_ROWS:\d+$/u) });
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.purchase_note_receipt_dismissals DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.purchase_note_receipt_dismissals');
      await admin.query('ALTER TABLE public.purchase_note_receipt_dismissals ENABLE TRIGGER USER');
      await admin.query(downSql);
      expect(await shape()).toEqual({ t: null, triggers: 0 });
      expect((await admin.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('purchase_note_open_manual_receipt_guard', 'purchase_note_receipt_dismissal_append_only')")).rows)
        .toEqual([{ n: 0 }]);
      await admin.query(upSql);
      expect(await shape()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await shape()).toEqual(before);
  });
});
