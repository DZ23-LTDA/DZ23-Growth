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
import { PurchaseOrderService } from '../api/src/purchases/orders/order.service.js';
import { PostgresOpenManualReceiptStore, ReceiptNoteLinkService, postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { postgresPurchaseBackend } from '../api/src/purchases/purchases.backend.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { PurchaseXmlEntryService, postgresXmlEntryBackend } from '../api/src/purchases/xml-entry/index.js';
import { PostgresXmlEntryRepository } from '../api/src/purchases/xml-entry/xml-entry.repository.js';
import { validEnv } from './helpers/env.js';
import { runDownAutocommitEachStatement, runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { BUYER_APPROVER, accessWith } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ, KEY_CX12, readFixture } from './helpers/purchase-xml-entry-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ReceivedPayableContext } from '../api/src/fiscal/received/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseOrder, PurchaseScope } from '../api/src/purchases/purchases.types.js';

/*
 * F5-C4 no Postgres real (banco descartável dz23_f5_c4; migrações até a 20261213000800), como dz23_app, com DUAS conexões:
 *   - recebimento manual confirmado → UMA conta 'compra' (parcelas da condição do pedido, soma = custo do recebimento ao
 *     centavo), na MESMA transação do confirm; duas confirmações simultâneas → uma conta; o índice único recusa a segunda;
 *     recebimento parcial → conta do que entrou;
 *   - nota recebida × conta da F4 (`recebida-a-pagar`) nos dois sentidos e EM CORRIDA (duas conexões): a nota sempre fica com
 *     UMA conta e o recebimento aponta para ela; XML que chega depois de um recebimento manual só liga (uma conta);
 *   - último custo de compra: só por recebimento confirmado, com a data do recebimento, sem regredir; alerta de alta > 10 %;
 *     gatilhos de guarda; RLS (B não lê nem grava o alerta da A); 404 fora do alcance;
 *   - ciclo up → down → up (fora de transação, com dado, comando a comando com dado e numa transação limpa).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = readSql(new URL('20261213000800_f5_compra_a_pagar_e_custo.sql', scriptsDir));
const downSql = readSql(new URL('down/20261213000800_f5_compra_a_pagar_e_custo.sql', scriptsDir));

const STOCKKEEPER = accessWith(['view', 'create', 'edit']);
const auditRequest = { id: 'req-f5-c4', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const keyFor = (n: number) => `352612${EMITTER_CNPJ}55001${String(9_000_000 + n).padStart(9, '0')}1${String(n).padStart(8, '0')}${n % 10}`;
const cx12With = (accessKey: string) => new TextEncoder().encode(new TextDecoder().decode(readFixture('nfe-cx12.SINTETICO.xml')).replace(KEY_CX12, accessKey));
const PPM_HALF = 500_000;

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

describeWithDatabase('F5-C4: conta a pagar do recebimento e último custo no PostgreSQL (duas conexões de dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let second: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  let B: PurchaseScope;
  const ids = { establishmentA: '', unitA: '', supplierA: randomUUID(), supplierB: randomUUID(), paraf: randomUUID(), copo: randomUUID(), locationA: '', unitLocationA: '' };
  const objects = new Map<string, Uint8Array>();
  const storage = { getObject: async (key: string) => ({ body: objects.get(key) ?? new Uint8Array() }) };
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2027-03-10' });
  let clock = new Date('2027-03-10T12:00:00.000Z');
  const now = () => clock;
  let noteSeq = 0;

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
  const effects = postgresPurchaseReceiptEffects({ now });
  const receiptsOn = (db: DatabaseService) => new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(db, ledger), now, payable: effects });
  const xmlOn = (db: DatabaseService) => new PurchaseXmlEntryService({ backend: postgresXmlEntryBackend(db, { storage, ledger, now, payable: effects }) });
  const linkOn = (db: DatabaseService) => new ReceiptNoteLinkService<DatabaseTransaction>({ backend: { receipts: receiptsOn(db), entries: new PostgresXmlEntryRepository(), payables: effects.payables,
    openReceipts: new PostgresOpenManualReceiptStore() } });
  const f4On = (db: DatabaseService) => new ReceivedPayableService({ backend: postgresReceivedPayableBackend(db) });
  const ctx = (scope: PurchaseScope, actorId: string, access: EffectiveAccess = BUYER_APPROVER, businessUnitIds: string[] = []): PurchaseActorContext => ({
    scope, actorId, access, businessUnitIds,
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });
  const f4Ctx = (scope: PurchaseScope, actorId = 'financeiro-c4'): ReceivedPayableContext => ({
    ...scope, actorId, access: 'system', requestId: 'req-f5-c4-f4',
    audit: async (event, tx) => { await auditService.recordInTransaction(auditRequest, { ...event, actorId }, tx!); },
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

  /** Nota recebida SINTETICA da cx12 (autorizada, produção) com o XML guardado; total 120,00. */
  async function note(scope: PurchaseScope = A): Promise<string> {
    noteSeq += 1;
    const id = randomUUID();
    const accessKey = keyFor(noteSeq);
    const xml = cx12With(accessKey);
    await asApp(scope, async () => {
      await app.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
          issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
        VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, $6, 'Fornecedor SINTETICO Ltda', 12000, '2026-12-08T12:00:00Z', 'autorizada', 'completo', 'ciencia', 'teste:f5-c4')`,
      [id, scope.tenantId, scope.companyId, ids.establishmentA, accessKey, EMITTER_CNPJ]);
      const objectKey = `fiscal/${scope.tenantId}/${scope.companyId}/2026-12/${accessKey}-xml_recebido-${sha(xml).slice(0, 16)}.xml`;
      objects.set(objectKey, xml);
      await app.query(`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type,
          size_bytes, sha256, retention_class, retention_policy_version, created_by)
        VALUES ($1, $2, $3, $4, 'xml_recebido', 'open_notas_br', 'producao', $5, '2026-12', $6, 'application/xml', $7, $8, 'nota_fiscal', 1, 'teste:f5-c4')`,
      [randomUUID(), scope.tenantId, scope.companyId, id, ids.establishmentA, objectKey, xml.byteLength, sha(xml)]);
    }, true);
    return id;
  }

  const xmlChoices = () => [{ xmlItem: 1, productId: ids.copo, conversionFactor4: 120_000 }];
  async function xmlConfirm(db: DatabaseService, receivedDocumentId: string) {
    const service = xmlOn(db);
    const who = ctx(A, 'estoquista-c4', STOCKKEEPER);
    const preview = await service.preview(who, { receivedDocumentId, locationId: ids.locationA, choices: xmlChoices() });
    return service.confirm(who, { receivedDocumentId, locationId: ids.locationA, choices: xmlChoices(), previewHash: preview.previewHash, idempotencyKey: key('xml') });
  }

  async function approvedOrder(input: { qtyMilli: number; unitPriceCents: number; freightCents?: number; terms?: Array<{ days: number; percentPpm: number }> }): Promise<PurchaseOrder> {
    const orders = new PurchaseOrderService({ backend: postgresPurchaseBackend(database), now });
    const creator = ctx(A, 'comprador-c4');
    const { order } = await orders.create(creator, { supplierPartyId: ids.supplierA, locationId: ids.locationA, freightCents: input.freightCents ?? 0,
      ...(input.terms ? { paymentTerms: { installments: input.terms } } : {}),
      lines: [{ productId: ids.paraf, qtyMilli: input.qtyMilli, unitPriceCents: input.unitPriceCents }] }, key('pedido'));
    await orders.submit(creator, order.id);
    const approver = ctx(A, 'aprovador-c4');
    const { previewHash } = await orders.preview(approver, order.id);
    return (await orders.approve(approver, order.id, { previewHash, idempotencyKey: key('aprova') })).order;
  }

  /** Recebimento manual iniciado e conferido (sem confirmar). */
  async function conferred(input: { order?: PurchaseOrder | null; qtyMilli: number; unitPriceCents: number; supplierPartyId?: string; db?: DatabaseService; who?: PurchaseActorContext }) {
    const service = receiptsOn(input.db ?? database);
    const who = input.who ?? ctx(A, 'comprador-c4');
    const order = input.order ?? null;
    const { receipt } = await service.start(who, { purchaseOrderId: order?.id ?? null, supplierPartyId: input.supplierPartyId ?? ids.supplierA, locationId: ids.locationA }, key('inicio'));
    const orderLine = order?.lines[0];
    await service.setLines(who, receipt.id, [{ orderLineId: orderLine?.id ?? null, productId: ids.paraf, qtyMilli: input.qtyMilli, purchaseUnit: 'UN', conversionFactor4: 10_000,
      unitPriceCents: input.unitPriceCents, discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
    const preview = await service.preview(who, receipt.id);
    return { id: receipt.id, body: { previewHash: preview.previewHash, idempotencyKey: key('confirma'), acceptedDivergenceIds: preview.pendingDivergenceIds }, who };
  }

  async function manual(input: Parameters<typeof conferred>[0]) {
    const c = await conferred(input);
    return receiptsOn(input.db ?? database).confirm(c.who, c.id, c.body);
  }

  const payablesOfNote = (noteId: string) => sql<{ id: string; origin: string; total: string }>(A,
    "SELECT id::text AS id, origin, total_cents::text AS total FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin_ref = $3 ORDER BY id", [A.tenantId, A.companyId, noteId]);
  const notePayable = async (noteId: string) => (await sql<{ p: string | null }>(A, 'SELECT payable_document_id::text AS p FROM public.fiscal_received_documents WHERE id = $1', [noteId]))[0]!.p;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(config());
    second = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'c4-compra-a-pagar', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [PurchaseScope, PurchaseScope];
    const row = await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:f5-c4') RETURNING id::text AS id`, [A.tenantId, A.companyId]);
    ids.establishmentA = row.rows[0]!.id;
    ids.unitA = await createBusinessUnit(admin, A, 'LOJA1');
    for (const [id, scope, name] of [[ids.supplierA, A, 'Fornecedor A SINTETICO'], [ids.supplierB, B, 'Fornecedor da B SINTETICO']] as const) {
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], $4, 'cnpj', $5, 'f5-c4', 'f5-c4', 'f5-c4')`, [id, scope.tenantId, scope.companyId, name, EMITTER_CNPJ]);
    }
    for (const [id, name, sku] of [[ids.paraf, 'Parafuso', 'PARAF-C4'], [ids.copo, 'Copo', 'COPO-UN']] as const) {
      await adminCompanyScope(admin, A);
      await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id)
        VALUES ($1, $2, $3, 'produto', $4, $5, 10.00, 'dono')`, [id, A.tenantId, A.companyId, `${name} SINTETICO`, sku]);
    }
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx: DatabaseTransaction) => provisionFinanceDefaults(tx, scope));
    ids.locationA = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
    ids.unitLocationA = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', ids.unitA))).id;
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = ['purchase_cost_alerts', 'purchase_xml_entries', 'purchase_supplier_product_links', 'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts',
          'purchase_order_events', 'purchase_order_lines', 'purchase_orders'];
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of [...tables, 'purchase_approval_rules', 'purchase_sequences']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        // O último custo aponta o recebimento (sem FK): sai antes do catálogo, com o gatilho de guarda desligado só aqui.
        await admin.query('ALTER TABLE public.catalog_items DISABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('UPDATE public.catalog_items SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE tenant_id = $1', [tenantId]);
        await admin.query('ALTER TABLE public.catalog_items ENABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      // As notas recebidas apontam a conta (FK) e os arquivos têm guarda: saem antes dos títulos, com os gatilhos desligados só aqui.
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
    await second?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  it('o app roda como dz23_app e o migrador como dz23_migrator', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
  });

  it('recebimento sem nota → UMA conta compra, na transação do confirm: parcelas do pedido somam o custo ao centavo; evento e trilha; último custo', async () => {
    const order = await approvedOrder({ qtyMilli: 10_000, unitPriceCents: 1001, freightCents: 1, terms: [{ days: 30, percentPpm: PPM_HALF }, { days: 60, percentPpm: PPM_HALF }] });
    const result = await manual({ order, qtyMilli: 10_000, unitPriceCents: 1001 });
    expect(result.receipt).toMatchObject({ status: 'confirmado', totalCostCents: 10_011 });
    const docs = await sql<{ id: string; origin: string; total: string; competence: string; party: string }>(A, `SELECT id::text AS id, origin, total_cents::text AS total,
      competence_date::text AS competence, party_id::text AS party FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin = 'compra' AND origin_ref = $3`,
    [A.tenantId, A.companyId, result.receipt.id]);
    expect(docs).toEqual([{ id: result.receipt.payableDocumentId, origin: 'compra', total: '10011', competence: '2027-03-10', party: ids.supplierA }]);
    const installments = await sql<{ due: string; amount: string }>(A, `SELECT due_date::text AS due, amount_cents::text AS amount FROM public.fin_installments
      WHERE tenant_id = $1 AND company_id = $2 AND document_id = $3 ORDER BY number`, [A.tenantId, A.companyId, docs[0]!.id]);
    // 10011 em 50 % + 50 %: 5005,5 + 5005,5 → maior resto: 5006 + 5005 (soma exata).
    expect(installments).toEqual([{ due: '2027-04-09', amount: '5006' }, { due: '2027-05-09', amount: '5005' }]);
    expect(await sql(A, 'SELECT payable_document_id::text AS p FROM public.purchase_receipts WHERE id = $1', [result.receipt.id])).toEqual([{ p: docs[0]!.id }]);
    // Pedido → recebimento → estoque (valor) → conta a pagar: o mesmo total, ao centavo.
    expect(await sql(A, 'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, ids.paraf])).toEqual([{ stock: '10.000', value: '10011' }]);
    expect(await sql(A, "SELECT count(*)::int AS n FROM public.accounting_events WHERE tenant_id = $1 AND company_id = $2 AND event_type = 'finance.document.created' AND source_entity_id = $3",
      [A.tenantId, A.companyId, docs[0]!.id])).toEqual([{ n: 1 }]);
    const actions = (await sql<{ action: string }>(A, 'SELECT action FROM public.audit_trail WHERE tenant_id = $1 AND record_id = $2 ORDER BY occurred_at, id', [tenantId, result.receipt.id]))
      .map((row) => row.action);
    expect(actions).toEqual(expect.arrayContaining(['purchases.receipt.confirm', 'purchases.payable.create', 'purchases.cost.update']));
    expect(await sql(A, 'SELECT last_purchase_cost_cents::text AS cost, last_purchase_receipt_id::text AS receipt FROM public.catalog_items WHERE id = $1', [ids.paraf]))
      .toEqual([{ cost: '1001', receipt: result.receipt.id }]);
  });

  it('confirmação simultânea do mesmo recebimento (duas conexões, mesma chave) → uma conta; o índice único recusa a segunda conta compra', async () => {
    const c = await conferred({ qtyMilli: 2_000, unitPriceCents: 700 });
    const race = await Promise.allSettled([database, second].map((db) => receiptsOn(db).confirm(c.who, c.id, c.body)));
    expect(race.every((outcome) => outcome.status === 'fulfilled')).toBe(true);
    expect(race.map((outcome) => (outcome as PromiseFulfilledResult<{ replayed: boolean }>).value.replayed).sort()).toEqual([false, true]);
    const docs = await sql<{ id: string }>(A, "SELECT id::text AS id FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin = 'compra' AND origin_ref = $3",
      [A.tenantId, A.companyId, c.id]);
    expect(docs).toHaveLength(1);
    const duplicate = await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, description, competence_date, origin, origin_ref, total_cents,
        installments_count, owner_id, created_by)
      SELECT gen_random_uuid(), tenant_id, company_id, direction, description, competence_date, origin, origin_ref, total_cents, installments_count, owner_id, 'teste'
        FROM public.fin_documents WHERE id = $1`, [docs[0]!.id]).then(() => 'ok', (error: { code?: string; constraint?: string }) => `${error.code}:${error.constraint}`);
    expect(duplicate).toBe('23505:fin_documents_purchase_receipt_payable_key');
    const noRef = await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, description, competence_date, origin, origin_ref, total_cents,
        installments_count, owner_id, created_by) VALUES (gen_random_uuid(), $1, $2, 'pagar', 'x', '2027-03-10', 'compra', 'nao-e-uuid', 100, 1, 'x', 'teste')`,
    [A.tenantId, A.companyId]).then(() => 'ok', (error: { code?: string; constraint?: string }) => `${error.code}:${error.constraint}`);
    expect(noRef).toBe('23514:fin_documents_purchase_ref_check');
  });

  it('recebimento parcial: cada recebimento com a conta do que entrou; os dois somam o pedido', async () => {
    const order = await approvedOrder({ qtyMilli: 10_000, unitPriceCents: 300, freightCents: 500 });
    const first = await manual({ order, qtyMilli: 4_000, unitPriceCents: 300 });
    const second_ = await manual({ order, qtyMilli: 6_000, unitPriceCents: 300 });
    const totals = await sql<{ ref: string; total: string }>(A, `SELECT origin_ref AS ref, total_cents::text AS total FROM public.fin_documents
      WHERE tenant_id = $1 AND company_id = $2 AND origin = 'compra' AND origin_ref = ANY($3::text[]) ORDER BY total_cents`, [A.tenantId, A.companyId, [first.receipt.id, second_.receipt.id]]);
    expect(totals).toEqual([{ ref: first.receipt.id, total: '1700' }, { ref: second_.receipt.id, total: '1800' }]);
    expect(1700 + 1800).toBe(order.totalCents);
  });

  it('F4 primeiro, depois a entrada por XML: o recebimento liga a conta que a nota já tem (uma conta)', async () => {
    const doc = await note();
    const f4 = await f4On(database).createPayable(f4Ctx(A), doc, { categoryId: defaultCategoryId(A, 'fornecedores_insumos'), idempotencyKey: key('conta-f4') });
    const result = await xmlConfirm(database, doc);
    expect(result.payableDocumentId).toBe(f4.payable.documentId);
    expect(await payablesOfNote(doc)).toEqual([{ id: f4.payable.documentId, origin: 'nota_recebida', total: '12000' }]);
    expect(await sql(A, "SELECT count(*)::int AS n FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin = 'compra' AND origin_ref = $3",
      [A.tenantId, A.companyId, result.receiptId])).toEqual([{ n: 0 }]);
  });

  it('entrada por XML primeiro, depois a F4: a conta nota_recebida nasce na entrada (total da nota) e a F4 recusa a segunda (409)', async () => {
    const doc = await note();
    const result = await xmlConfirm(database, doc);
    const docs = await payablesOfNote(doc);
    expect(docs).toEqual([{ id: result.payableDocumentId, origin: 'nota_recebida', total: '12000' }]);
    expect(await notePayable(doc)).toBe(result.payableDocumentId);
    expect(await codeOf(f4On(database).createPayable(f4Ctx(A), doc, { categoryId: defaultCategoryId(A, 'fornecedores_insumos'), idempotencyKey: key('conta-f4') })))
      .toBe('PAYABLE_ALREADY_CREATED');
    expect(await payablesOfNote(doc)).toHaveLength(1);
  });

  it('corrida F4 × entrada por XML na mesma nota (duas conexões, 4 rodadas): sempre UMA conta e o recebimento aponta para ela', async () => {
    for (let round = 0; round < 4; round += 1) {
      const doc = await note();
      const xmlService = xmlOn(database);
      const who = ctx(A, 'estoquista-c4', STOCKKEEPER);
      const preview = await xmlService.preview(who, { receivedDocumentId: doc, locationId: ids.locationA, choices: xmlChoices() });
      const race = await Promise.allSettled([
        xmlService.confirm(who, { receivedDocumentId: doc, locationId: ids.locationA, choices: xmlChoices(), previewHash: preview.previewHash, idempotencyKey: key('xml') }),
        f4On(second).createPayable(f4Ctx(A), doc, { categoryId: defaultCategoryId(A, 'fornecedores_insumos'), idempotencyKey: key('conta-f4') }),
      ]);
      expect(race[0].status, `rodada ${round}: a entrada por XML sempre entra`).toBe('fulfilled');
      const docs = await payablesOfNote(doc);
      expect(docs, `rodada ${round}`).toHaveLength(1);
      const receiptId = (race[0] as PromiseFulfilledResult<{ receiptId: string }>).value.receiptId;
      expect(await sql(A, 'SELECT payable_document_id::text AS p FROM public.purchase_receipts WHERE id = $1', [receiptId])).toEqual([{ p: docs[0]!.id }]);
      expect(await notePayable(doc)).toBe(docs[0]!.id);
      if (race[1].status === 'rejected') expect((race[1].reason as { code?: string }).code).toBe('PAYABLE_ALREADY_CREATED');
    }
  });

  it('recebimento à mão e depois o XML: o vínculo liga a nota à conta compra (uma conta); a F4 depois recusa; a nota não entra de novo', async () => {
    const result = await manual({ qtyMilli: 1_000, unitPriceCents: 12_000 });
    const doc = await note();
    const before = await sql(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]);
    const linked = await linkOn(database).link(ctx(A, 'comprador-c4'), result.receipt.id, { receivedDocumentId: doc, idempotencyKey: key('vinculo') });
    expect(linked).toMatchObject({ replayed: false, payableDocumentId: result.receipt.payableDocumentId });
    expect(await notePayable(doc)).toBe(result.receipt.payableDocumentId);
    expect(await payablesOfNote(doc)).toEqual([]);
    expect(await sql(A, 'SELECT received_fiscal_document_id::text AS d, payable_document_id::text AS p FROM public.purchase_receipts WHERE id = $1', [result.receipt.id]))
      .toEqual([{ d: doc, p: result.receipt.payableDocumentId }]);
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId])).toEqual(before);
    expect(await codeOf(f4On(database).createPayable(f4Ctx(A), doc, { categoryId: defaultCategoryId(A, 'fornecedores_insumos'), idempotencyKey: key('conta-f4') })))
      .toBe('PAYABLE_ALREADY_CREATED');
    expect(await codeOf(xmlConfirm(database, doc))).toBe('PURCHASE_XML_ALREADY_ENTERED');
    expect(await sql(A, "SELECT kind FROM public.purchase_xml_entries WHERE tenant_id = $1 AND company_id = $2 AND receipt_id = $3", [A.tenantId, A.companyId, result.receipt.id]))
      .toEqual([{ kind: 'vinculo_recebimento' }]);
  });

  it('corrida vínculo × F4 numa nota sem conta e recebimento sem conta (total zero): sempre UMA conta (a da nota) e os dois apontam para ela', async () => {
    for (let round = 0; round < 3; round += 1) {
      const free = await manual({ qtyMilli: 1_000, unitPriceCents: 0 });
      expect(free.receipt.payableDocumentId).toBeNull();
      const doc = await note();
      const race = await Promise.allSettled([
        linkOn(database).link(ctx(A, 'comprador-c4'), free.receipt.id, { receivedDocumentId: doc, idempotencyKey: key('vinculo') }),
        f4On(second).createPayable(f4Ctx(A), doc, { categoryId: defaultCategoryId(A, 'fornecedores_insumos'), idempotencyKey: key('conta-f4') }),
      ]);
      expect(race[0].status, `rodada ${round}: o vínculo sempre liga`).toBe('fulfilled');
      const docs = await payablesOfNote(doc);
      expect(docs, `rodada ${round}`).toHaveLength(1);
      expect(await notePayable(doc)).toBe(docs[0]!.id);
      expect(await sql(A, 'SELECT payable_document_id::text AS p FROM public.purchase_receipts WHERE id = $1', [free.receipt.id])).toEqual([{ p: docs[0]!.id }]);
    }
  });

  it('nota com conta da F4 e recebimento com outra conta: o vínculo recusa (409 PURCHASE_PAYABLE_DUPLICATE) e nada muda', async () => {
    const result = await manual({ qtyMilli: 1_000, unitPriceCents: 12_000 });
    const doc = await note();
    const f4 = await f4On(database).createPayable(f4Ctx(A), doc, { categoryId: defaultCategoryId(A, 'fornecedores_insumos'), idempotencyKey: key('conta-f4') });
    expect(await codeOf(linkOn(database).link(ctx(A, 'comprador-c4'), result.receipt.id, { receivedDocumentId: doc, idempotencyKey: key('vinculo') }))).toBe('PURCHASE_PAYABLE_DUPLICATE');
    expect(await notePayable(doc)).toBe(f4.payable.documentId);
    expect(await sql(A, 'SELECT received_fiscal_document_id::text AS d FROM public.purchase_receipts WHERE id = $1', [result.receipt.id])).toEqual([{ d: null }]);
  });

  it('fora do alcance → 404 igual ao inexistente: outra empresa; recebimento de unidade para quem não tem a unidade (o dono vê)', async () => {
    const result = await manual({ qtyMilli: 1_000, unitPriceCents: 100 });
    const doc = await note();
    expect(await codeOf(linkOn(database).link(ctx(B, 'comprador-b'), result.receipt.id, { receivedDocumentId: doc, idempotencyKey: key('vinculo') })))
      .toBe('PURCHASE_PAYABLE_NOTE_NOT_FOUND');
    // Recebimento no depósito da unidade: membro SEM unidade → 404; o dono liga.
    const service = receiptsOn(database);
    const unitWho = ctx(A, 'comprador-unidade', BUYER_APPROVER, [ids.unitA]);
    const { receipt } = await service.start(unitWho, { purchaseOrderId: null, supplierPartyId: ids.supplierA, locationId: ids.unitLocationA }, key('inicio'));
    await service.setLines(unitWho, receipt.id, [{ orderLineId: null, productId: ids.paraf, qtyMilli: 1_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 100,
      discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
    const preview = await service.preview(unitWho, receipt.id);
    await service.confirm(unitWho, receipt.id, { previewHash: preview.previewHash, idempotencyKey: key('confirma'), acceptedDivergenceIds: preview.pendingDivergenceIds });
    expect(await codeOf(linkOn(database).link(ctx(A, 'comprador-sem-unidade', BUYER_APPROVER, []), receipt.id, { receivedDocumentId: doc, idempotencyKey: key('vinculo') })))
      .toBe('PURCHASE_RECEIPT_NOT_FOUND');
    expect(await linkOn(database).link(ctx(A, 'dono', { ...BUYER_APPROVER, isOwner: true }), receipt.id, { receivedDocumentId: doc, idempotencyKey: key('vinculo') }))
      .toMatchObject({ replayed: false });
  });

  it('último custo: só por recebimento confirmado, com a data do recebimento, sem regredir; alerta de alta > 10 % com a unidade do recebimento', async () => {
    const service = receiptsOn(database);
    const who = ctx(A, 'comprador-c4');
    const start = async (at: string) => {
      clock = new Date(at);
      const { receipt } = await service.start(who, { purchaseOrderId: null, supplierPartyId: ids.supplierA, locationId: ids.locationA }, key('inicio'));
      return receipt;
    };
    const older = await start('2027-04-01T10:00:00.000Z');
    const newer = await start('2027-04-02T10:00:00.000Z');
    const confirmWith = async (id: string, version: number, unitPriceCents: number) => {
      await service.setLines(who, id, [{ orderLineId: null, productId: ids.copo, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents, discountCents: 0,
        ipiCents: 0, icmsStCents: 0 }], version);
      const preview = await service.preview(who, id);
      return service.confirm(who, id, { previewHash: preview.previewHash, idempotencyKey: key('confirma'), acceptedDivergenceIds: preview.pendingDivergenceIds });
    };
    clock = new Date('2027-04-03T10:00:00.000Z');
    // Referência: o copo veio a 5,00 pelos XML de antes (data de 10/03). O mais NOVO confirma primeiro a 6,00 (+20 %).
    await confirmWith(newer.id, newer.version, 600);
    // O mais ANTIGO confirma depois a 9,00: não regride.
    await confirmWith(older.id, older.version, 900);
    expect(await sql(A, 'SELECT last_purchase_cost_cents::text AS cost, last_purchase_at, last_purchase_receipt_id::text AS receipt FROM public.catalog_items WHERE id = $1', [ids.copo]))
      .toEqual([{ cost: '600', last_purchase_at: new Date('2027-04-02T10:00:00.000Z'), receipt: newer.id }]);
    expect(await sql(A, `SELECT receipt_id::text AS receipt, previous_cost_cents::text AS previous, new_cost_cents::text AS new, increase_bp, business_unit_id
      FROM public.purchase_cost_alerts WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3`, [A.tenantId, A.companyId, ids.copo]))
      .toEqual([{ receipt: newer.id, previous: '500', new: '600', increase_bp: 2000, business_unit_id: null }]);
    clock = new Date('2027-03-10T12:00:00.000Z');
  });

  it('banco: gatilho do último custo (sem recebimento confirmado, regressão, variação), alerta só-inserção e de recebimento confirmado; RLS do alerta', async () => {
    const current = (await sql<{ receipt: string }>(A, 'SELECT last_purchase_receipt_id::text AS receipt FROM public.catalog_items WHERE id = $1', [ids.copo]))[0]!.receipt;
    const draft = await receiptsOn(database).start(ctx(A, 'comprador-c4'), { purchaseOrderId: null, supplierPartyId: ids.supplierA, locationId: ids.locationA }, key('inicio'));
    expect(await asApp(A, () => failure(app.query(`UPDATE public.catalog_items SET last_purchase_cost_cents = 1, last_purchase_at = '2030-01-01T00:00:00Z', last_purchase_receipt_id = $2
      WHERE id = $1`, [ids.copo, draft.receipt.id])))).toMatchObject({ code: '23514', message: 'CATALOG_LAST_PURCHASE_RECEIPT_INVALID' });
    expect(await asApp(A, () => failure(app.query(`UPDATE public.catalog_items SET last_purchase_cost_cents = 1, last_purchase_at = last_purchase_at - interval '1 day' WHERE id = $1`,
      [ids.copo])))).toMatchObject({ code: '23514', message: 'CATALOG_LAST_PURCHASE_REGRESSION' });
    expect(await asApp(A, () => failure(app.query('UPDATE public.catalog_items SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE id = $1',
      [ids.copo])))).toMatchObject({ code: '23514', message: 'CATALOG_LAST_PURCHASE_INVALID' });
    expect(await asApp(A, () => failure((async () => {
      const variant = randomUUID();
      await app.query(`INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4, '{"cor":"azul"}', $5)`,
        [variant, A.tenantId, A.companyId, ids.copo, `COPO-AZ-${variant.slice(0, 8)}`]);
      await app.query("UPDATE public.catalog_item_variants SET last_purchase_cost_cents = 1, last_purchase_at = now(), last_purchase_receipt_id = $2 WHERE id = $1", [variant, current]);
    })()))).toMatchObject({ code: '23514', message: 'CATALOG_LAST_PURCHASE_VARIANT' });
    // A-04 (triagem O5): o gatilho vale no INSERT. A variação nunca nasce com custo de compra; o item também não (o último custo
    // nasce só do recebimento confirmado, por UPDATE), nem apontando um recebimento confirmado de verdade. Sem custo, nasce normal.
    expect(await asApp(A, () => failure(app.query(`INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku, last_purchase_cost_cents,
        last_purchase_at, last_purchase_receipt_id)
      SELECT $1, $2, $3, $4, '{"cor":"verde"}', $5, 1, receipt.created_at, receipt.id FROM public.purchase_receipts AS receipt WHERE receipt.id = $6`,
    [randomUUID(), A.tenantId, A.companyId, ids.copo, `COPO-VD-${randomUUID().slice(0, 8)}`, current])))).toMatchObject({ code: '23514', message: 'CATALOG_LAST_PURCHASE_VARIANT' });
    expect(await asApp(A, () => failure(app.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, last_purchase_cost_cents,
        last_purchase_at, last_purchase_receipt_id)
      SELECT $1, $2, $3, 'produto', 'Novo SINTETICO', $4, 10.00, 'dono', 1, receipt.created_at, receipt.id FROM public.purchase_receipts AS receipt WHERE receipt.id = $5`,
    [randomUUID(), A.tenantId, A.companyId, `NOVO-${randomUUID().slice(0, 8)}`, current])))).toMatchObject({ code: '23514', message: 'CATALOG_LAST_PURCHASE_INVALID' });
    expect(await asApp(A, () => failure((async () => {
      await app.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'produto', 'Novo SINTETICO', $4, 10.00, 'dono')`,
        [randomUUID(), A.tenantId, A.companyId, `NOVO-${randomUUID().slice(0, 8)}`]);
      await app.query(`INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4, '{"cor":"preto"}', $5)`,
        [randomUUID(), A.tenantId, A.companyId, ids.copo, `COPO-PT-${randomUUID().slice(0, 8)}`]);
    })()))).toBe('ok');
    expect(await asApp(A, () => failure(app.query(`INSERT INTO public.purchase_cost_alerts (tenant_id, company_id, product_id, receipt_id, previous_cost_cents, new_cost_cents, increase_bp, created_by)
      VALUES ($1, $2, $3, $4, 100, 200, 10000, 'intruso')`, [A.tenantId, A.companyId, ids.copo, draft.receipt.id])))).toMatchObject({ code: '23514', message: 'PURCHASE_COST_ALERT_RECEIPT_INVALID' });
    expect(await asApp(A, () => failure(app.query("UPDATE public.purchase_cost_alerts SET created_by = 'x' WHERE tenant_id = $1", [A.tenantId])))).toMatchObject({ code: '42501' });
    expect(await asApp(A, () => failure(app.query('DELETE FROM public.purchase_cost_alerts WHERE tenant_id = $1', [A.tenantId])))).toMatchObject({ code: '42501' });
    // B não lê o alerta da A nem grava um em nome da A.
    expect(await asApp(B, async () => (await app.query('SELECT count(*)::int AS n FROM public.purchase_cost_alerts WHERE company_id = $1', [A.companyId])).rows)).toEqual([{ n: 0 }]);
    expect(await asApp(B, () => failure(app.query(`INSERT INTO public.purchase_cost_alerts (tenant_id, company_id, product_id, receipt_id, previous_cost_cents, new_cost_cents, increase_bp, created_by)
      VALUES ($1, $2, $3, $4, 100, 200, 10000, 'intruso')`, [A.tenantId, A.companyId, ids.copo, current]))))
      // O gatilho (SECURITY INVOKER) roda antes da política de inserção e, com a RLS, B não enxerga o recebimento da A: a recusa
      // é a mesma do recebimento inexistente.
      .toMatchObject({ code: '23514', message: 'PURCHASE_COST_ALERT_RECEIPT_INVALID' });
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.purchase_cost_alerts WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId])).toEqual([{ n: 1 }]);
  });

  it('nenhuma transação parada no servidor depois das corridas', async () => {
    const rows = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND pid <> pg_backend_pid()");
    expect(rows.rows).toEqual([{ n: 0 }]);
  });

  it('ciclo up → down → up: recusa fora de transação, com dado e comando a comando com dado; numa transação limpa desfaz e refaz (desfeita no fim)', async () => {
    const shape = async () => (await admin.query<{ alerts: string | null; column: number; origin: string }>(`SELECT pg_catalog.to_regclass('public.purchase_cost_alerts')::text AS alerts,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'catalog_items' AND column_name = 'last_purchase_cost_cents') AS "column",
      (SELECT pg_catalog.pg_get_constraintdef(c.oid) FROM pg_catalog.pg_constraint AS c WHERE c.conrelid = 'public.fin_documents'::regclass AND c.conname = 'fin_documents_origin_check') AS origin`)).rows[0]!;
    const before = await shape();
    expect(before).toMatchObject({ alerts: 'purchase_cost_alerts', column: 1 });
    expect(before.origin).toContain("'compra'::text");
    expect(await runDownStatementByStatement(admin, downSql)).toMatchObject({ code: 'P0001', message: 'DZ23_F5_COMPRA_A_PAGAR_DOWN_NOT_IN_TRANSACTION' });
    // psql -f sem ON_ERROR_STOP e sem BEGIN: cada comando falha sozinho e nada muda.
    const errors = await runDownAutocommitEachStatement(admin, downSql);
    expect(errors.map((error) => error.message)).toContain('DZ23_F5_COMPRA_A_PAGAR_DOWN_NOT_IN_TRANSACTION');
    expect(await shape()).toEqual(before);
    await admin.query('BEGIN');
    try {
      expect(await failure(admin.query(downSql))).toMatchObject({ code: 'P0001', message: expect.stringMatching(/^DZ23_F5_COMPRA_A_PAGAR_DOWN_HAS_ROWS:\d+$/u) });
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await shape()).toEqual(before);
    await admin.query('BEGIN');
    try {
      // Esvazia, só nesta transação, o que o down recusaria (contas compra, alertas, último custo); os recebimentos ficam.
      for (const table of ['fin_ledger_entries', 'fin_settlements', 'fin_installments', 'fin_allocations', 'fin_documents', 'purchase_receipts', 'purchase_cost_alerts', 'catalog_items',
        'fiscal_received_documents']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      }
      await admin.query("UPDATE public.purchase_receipts SET payable_document_id = NULL WHERE payable_document_id IN (SELECT id FROM public.fin_documents WHERE origin = 'compra')");
      await admin.query("UPDATE public.fiscal_received_documents SET payable_document_id = NULL WHERE payable_document_id IN (SELECT id FROM public.fin_documents WHERE origin = 'compra')");
      for (const table of ['fin_ledger_entries', 'fin_installments', 'fin_allocations']) {
        await admin.query(`DELETE FROM public.${table} AS t USING public.fin_documents AS d WHERE t.document_id = d.id AND d.origin = 'compra'`);
      }
      await admin.query("DELETE FROM public.fin_documents WHERE origin = 'compra'");
      await admin.query('DELETE FROM public.purchase_cost_alerts');
      await admin.query('UPDATE public.catalog_items SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE last_purchase_receipt_id IS NOT NULL');
      await admin.query('UPDATE public.catalog_item_variants SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE last_purchase_receipt_id IS NOT NULL');
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of ['fin_ledger_entries', 'fin_settlements', 'fin_installments', 'fin_allocations', 'fin_documents', 'purchase_receipts', 'catalog_items', 'fiscal_received_documents']) {
        await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      }
      await admin.query(downSql);
      const down = await shape();
      expect(down).toMatchObject({ alerts: null, column: 0 });
      expect(down.origin).not.toContain("'compra'::text");
      expect(down.origin).toContain("'nota_recebida'::text");
      expect((await admin.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('catalog_last_purchase_guard', 'purchase_cost_alert_append_only', 'purchase_cost_alert_guard')")).rows)
        .toEqual([{ n: 0 }]);
      expect((await admin.query("SELECT pg_catalog.to_regclass('public.fin_documents_purchase_receipt_payable_key') AS i")).rows).toEqual([{ i: null }]);
      await admin.query(upSql);
      expect(await shape()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await shape()).toEqual(before);
  });
});
