import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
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
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';

/*
 * FIX-O13A (R2-M-01 da revisão independente 2 da F5-J3) no Postgres real (banco descartável dz23_o13a; todas as migrações),
 * como dz23_app (o migrador só prepara e confere). O caminho que sobrou do M-03: a mercadoria chega sem nota, o almoxarife abre
 * o recebimento manual SEM pedido e registra a conferência (em_conferencia), a NF-e chega e o comprador dá entrada por XML
 * (estoque + conta nota_recebida) e DEPOIS o recebimento manual é confirmado → antes: estoque e conta a pagar em dobro.
 * Agora:
 *   - o confirm do recebimento manual recusa (409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED) apontando a nota que entrou por XML;
 *     nada entra de novo no estoque e nenhuma conta nasce;
 *   - a saída "é outra compra" (purchases.approve, com motivo — a mesma rota do FIX-O10B/O11A) e então o confirm passa;
 *   - corrida entrada por XML × confirm do recebimento: a mercadoria entra UMA vez (um dos dois recusa);
 *   - o banco como rede (migração 20261213001900): o confirm sem a conferência do app e o UPDATE direto do app recusam;
 *     ciclo up → down → up.
 * Cada cenário roda numa EMPRESA própria: o XML SINTETICO tem um emitente só, e a regra olha o fornecedor e 90 dias.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const MIGRATION = '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql';
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};

const STOCKKEEPER = accessWith(['view', 'create', 'edit']);
const auditRequest = { id: 'req-o13a', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const keyFor = (n: number) => `352612${EMITTER_CNPJ}55001${String(7_000_000 + n).padStart(9, '0')}1${String(n).padStart(8, '0')}${n % 10}`;
const cx12With = (accessKey: string) => new TextEncoder().encode(new TextDecoder().decode(readFixture('nfe-cx12.SINTETICO.xml')).replace(KEY_CX12, accessKey));
const COMPANIES = 9;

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

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown> } | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error as { code?: string; statusCode?: number; details?: Record<string, unknown> };
  }
}

/** Uma empresa do cenário, já pronta: estabelecimento, fornecedor (o emitente do XML), copo, plano financeiro e depósito. */
type Company = { scope: PurchaseScope; establishment: string; supplier: string; copo: string; location: string };

describeWithDatabase('FIX-O13A: nota que entrou por XML ANTES do confirm do recebimento manual em conferência (PostgreSQL, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let scopes: PurchaseScope[] = [];
  let used = 0;
  const objects = new Map<string, Uint8Array>();
  const storage = { getObject: async (key: string) => ({ body: objects.get(key) ?? new Uint8Array() }) };
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-10' });
  // Notas emitidas em 08/12; tudo acontece em 10/12: dentro da janela de 90 dias.
  const now = () => new Date('2026-12-10T12:00:00.000Z');
  let noteSeq = 0;

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
  const effects = postgresPurchaseReceiptEffects({ now });
  const receipts = () => new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), now, payable: effects });
  const xml = () => new PurchaseXmlEntryService({ backend: postgresXmlEntryBackend(database, { storage, ledger, now, payable: effects }) });
  const link = () => new ReceiptNoteLinkService<DatabaseTransaction>({ backend: { receipts: receipts(), entries: new PostgresXmlEntryRepository(), payables: effects.payables,
    openReceipts: new PostgresOpenManualReceiptStore() }, now });
  const ctx = (scope: PurchaseScope, actorId: string, access: EffectiveAccess = BUYER_APPROVER): PurchaseActorContext => ({
    scope, actorId, access, businessUnitIds: [],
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

  /** A próxima empresa SINTETICA do inquilino, preparada do zero (um cenário por empresa). */
  async function company(): Promise<Company> {
    const scope = scopes[used];
    used += 1;
    if (!scope) throw new Error('faltam empresas no cenário');
    const establishment = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:o13a') RETURNING id::text AS id`, [scope.tenantId, scope.companyId])).rows[0]!.id;
    const supplier = randomUUID();
    const copo = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor SINTETICO', 'cnpj', $4, 'o13a', 'o13a', 'o13a')`, [supplier, scope.tenantId, scope.companyId, EMITTER_CNPJ]);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id)
      VALUES ($1, $2, $3, 'produto', 'Copo SINTETICO', 'COPO-UN', 10.00, 'dono')`, [copo, scope.tenantId, scope.companyId]);
    await database.withTenantScope(scope, (tx: DatabaseTransaction) => provisionFinanceDefaults(tx, scope));
    const location = (await database.withTenantScope(scope, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, scope, 'teste', null))).id;
    return { scope, establishment, supplier, copo, location };
  }

  /** Nota recebida SINTETICA da cx12 (NF-e autorizada, produção, emitida em 08/12/2026, total 120,00) com o XML guardado. */
  async function note(c: Company): Promise<string> {
    noteSeq += 1;
    const id = randomUUID();
    const accessKey = keyFor(noteSeq);
    const body = cx12With(accessKey);
    await asApp(c.scope, async () => {
      await app.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
          issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
        VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, $6, 'Fornecedor SINTETICO Ltda', 12000, '2026-12-08T12:00:00Z', 'autorizada', 'completo', 'ciencia', 'teste:o13a')`,
      [id, c.scope.tenantId, c.scope.companyId, c.establishment, accessKey, EMITTER_CNPJ]);
      const objectKey = `fiscal/${c.scope.tenantId}/${c.scope.companyId}/2026-12/${accessKey}-xml_recebido-${sha(body).slice(0, 16)}.xml`;
      objects.set(objectKey, body);
      await app.query(`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type,
          size_bytes, sha256, retention_class, retention_policy_version, created_by)
        VALUES ($1, $2, $3, $4, 'xml_recebido', 'open_notas_br', 'producao', $5, '2026-12', $6, 'application/xml', $7, $8, 'nota_fiscal', 1, 'teste:o13a')`,
      [randomUUID(), c.scope.tenantId, c.scope.companyId, id, c.establishment, objectKey, body.byteLength, sha(body)]);
    }, true);
    return id;
  }

  /** "Compras → Notas para dar entrada": a entrada por XML da nota (o comprador), com a prévia de antes. */
  async function xmlPrepared(c: Company, doc: string) {
    const who = ctx(c.scope, 'comprador-o13a');
    const choices = [{ xmlItem: 1, productId: c.copo, conversionFactor4: 120_000 }];
    const preview = await xml().preview(who, { receivedDocumentId: doc, locationId: c.location, choices });
    return () => xml().confirm(who, { receivedDocumentId: doc, locationId: c.location, choices, previewHash: preview.previewHash, idempotencyKey: key('xml') });
  }
  const xmlEntry = async (c: Company, doc: string) => (await xmlPrepared(c, doc))();

  /**
   * Recebimento manual SEM pedido e sem nota, em conferência (o almoxarife): 24 copos a 5,00 — a mercadoria da nota cx12 (2 CX de 12).
   * Aberto em 09/12 (a mercadoria chegou antes da nota); a entrada por XML acontece em 10/12. `openedAt`: outro momento de abertura.
   */
  async function inReview(c: Company, openedAt = '2026-12-09T12:00:00.000Z') {
    const service = new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), now: () => new Date(openedAt), payable: effects });
    const keeper = ctx(c.scope, 'almoxarife-o13a', STOCKKEEPER);
    const { receipt } = await service.start(keeper, { purchaseOrderId: null, supplierPartyId: c.supplier, locationId: c.location }, key('inicio'));
    await service.setLines(keeper, receipt.id, [{ orderLineId: null, productId: c.copo, qtyMilli: 24_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 500,
      discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
    return { id: receipt.id, preview: await service.preview(keeper, receipt.id) };
  }
  /** Quem aprova confirma (aceita as divergências "item não pedido" de todo recebimento manual sem pedido). */
  const confirm = (c: Company, draft: Awaited<ReturnType<typeof inReview>>, service = receipts()) => service.confirm(ctx(c.scope, 'aprovador-o13a'), draft.id, {
    previewHash: draft.preview.previewHash, idempotencyKey: key('confirma'), acceptedDivergenceIds: draft.preview.pendingDivergenceIds });

  const stockOf = async (c: Company) => (await sql<{ moves: number; stock: string }>(c.scope, `SELECT
      (SELECT count(*)::int FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2) AS moves,
      COALESCE((SELECT stock::text FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3), '0') AS stock`,
  [c.scope.tenantId, c.scope.companyId, c.copo]))[0]!;
  const payablesOf = async (c: Company) => (await sql<{ origin: string; total: string }>(c.scope, `SELECT d.origin, d.total_cents::text AS total FROM public.fin_documents AS d
      WHERE d.tenant_id = $1 AND d.company_id = $2 AND d.direction = 'pagar' ORDER BY d.origin, d.id`, [c.scope.tenantId, c.scope.companyId]));
  const receiptStatus = async (c: Company, id: string) => (await sql<{ status: string; p: string | null }>(c.scope,
    'SELECT status, payable_document_id::text AS p FROM public.purchase_receipts WHERE id = $1', [id]))[0]!;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'o13a-nota-xml-antes', COMPANIES);
    tenantId = created.tenantId;
    scopes = created.scopes as PurchaseScope[];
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
      await cleanupEstoqueTenant(admin, tenantId, scopes.map((scope) => scope.companyId));
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  it('o app roda como dz23_app e o migrador como dz23_migrator; o gatilho novo está no recebimento e a função é segura', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
    expect((await admin.query(`SELECT t.tgname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner FROM pg_trigger AS t JOIN pg_proc AS p ON p.oid = t.tgfoid
      WHERE t.tgrelid = 'public.purchase_receipts'::regclass AND t.tgname = 'trg_purchase_receipts_a_note_entered_by_xml'`)).rows)
      .toEqual([{ tgname: 'trg_purchase_receipts_a_note_entered_by_xml', prosecdef: false, proconfig: ['search_path=pg_catalog'], owner: 'dz23_migrator' }]);
    expect((await admin.query("SELECT has_function_privilege('public', 'dz23_private.purchase_receipt_note_entered_by_xml_guard()', 'EXECUTE') AS pub")).rows).toEqual([{ pub: false }]);
  });

  it('R2-M-01: manual em conferência → entrada por XML da nota → confirm do manual recusa (409) com a nota; o estoque e a conta ficam UMA vez', async () => {
    const c = await company();
    const draft = await inReview(c);
    const doc = await note(c);
    await xmlEntry(c, doc);
    const afterXml = await stockOf(c);
    expect(afterXml).toEqual({ moves: 1, stock: '24.000' });
    expect(await payablesOf(c)).toEqual([{ origin: 'nota_recebida', total: '12000' }]);
    const refused = await errorOf(confirm(c, draft));
    expect(refused).toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', statusCode: 409,
      details: { receiptId: draft.id, enteredNotes: [expect.objectContaining({ id: doc, enteredBy: 'entrada_xml' })], dismissPath: '/api/purchases/receipt-note-dismissals' } });
    expect(await stockOf(c)).toEqual(afterXml);
    expect(await payablesOf(c)).toEqual([{ origin: 'nota_recebida', total: '12000' }]);
    expect(await receiptStatus(c, draft.id)).toEqual({ status: 'em_conferencia', p: null });
  });

  it('JUNCAO-O13 (sugestão (b)): a prévia da entrada por XML avisa o recebimento manual em conferência do mesmo fornecedor (fora do hash)', async () => {
    const c = await company();
    const doc = await note(c);
    const who = ctx(c.scope, 'comprador-o13a');
    const body = { receivedDocumentId: doc, locationId: c.location, choices: [{ xmlItem: 1, productId: c.copo, conversionFactor4: 120_000 }] };
    const before = await xml().preview(who, body);
    expect(before).toMatchObject({ manualReceiptsInReview: [], hiddenManualReceiptsInReview: 0 });
    const draft = await inReview(c);
    const after = await xml().preview(who, body);
    expect(after.manualReceiptsInReview).toEqual([{ id: draft.id, status: 'em_conferencia', openedAt: expect.any(String), purchaseOrderId: null }]);
    expect(after.hiddenManualReceiptsInReview).toBe(0);
    expect(after.previewHash).toBe(before.previewHash);
    // Só aviso: a entrada segue possível (e então o confirm do manual recusa, como no caso acima).
    await xml().confirm(who, { ...body, previewHash: after.previewHash, idempotencyKey: key('xml') });
    expect(await errorOf(confirm(c, draft))).toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', statusCode: 409 });
  });

  it('recebimento manual aberto DEPOIS da entrada por XML é outra compra: a nota já tinha entrado e não segura (app e banco)', async () => {
    const c = await company();
    const doc = await note(c);
    await xmlEntry(c, doc);
    const later = await inReview(c, '2026-12-10T15:00:00.000Z');
    expect((await confirm(c, later)).receipt.status).toBe('confirmado');
    expect(await stockOf(c)).toEqual({ moves: 2, stock: '48.000' });
    expect(await payablesOf(c)).toEqual([{ origin: 'compra', total: '12000' }, { origin: 'nota_recebida', total: '12000' }]);
  });

  it('"é outra compra": o estoquista não pode (403); quem aprova grava, com motivo e trilha; então o confirm passa com a conta DELE', async () => {
    const c = await company();
    const draft = await inReview(c);
    const doc = await note(c);
    await xmlEntry(c, doc);
    const input = { receivedDocumentId: doc, receiptIds: [draft.id], reason: 'A nota é da compra da semana passada; este recebimento é outra compra.' };
    expect(await errorOf(link().dismiss(ctx(c.scope, 'almoxarife-o13a', STOCKKEEPER), input))).toMatchObject({ code: 'ACCESS_ACTION_DENIED' });
    expect(await link().dismiss(ctx(c.scope, 'aprovador-o13a'), input)).toMatchObject({ receivedDocumentId: doc, dismissedReceiptIds: [draft.id] });
    expect(await sql(c.scope, "SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND action = 'purchases.receipt_note.dismiss' AND record_id = $2",
      [tenantId, doc])).toEqual([{ n: 1 }]);
    const confirmed = await confirm(c, draft);
    expect(confirmed.receipt.status).toBe('confirmado');
    expect(await stockOf(c)).toEqual({ moves: 2, stock: '48.000' });
    expect(await payablesOf(c)).toEqual([{ origin: 'compra', total: '12000' }, { origin: 'nota_recebida', total: '12000' }]);
  });

  it('corrida: entrada por XML e confirm do recebimento manual ao mesmo tempo, 3 vezes → a mercadoria entra UMA vez (um dos dois recusa)', async () => {
    const RULE = ['PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', 'PURCHASE_XML_OPEN_MANUAL_RECEIPT'];
    for (let round = 1; round <= 3; round += 1) {
      const c = await company();
      const draft = await inReview(c);
      const doc = await note(c);
      const enter = await xmlPrepared(c, doc);
      const race = await Promise.allSettled([enter(), confirm(c, draft)]);
      const codes = race.filter((result) => result.status === 'rejected').map((result) => ((result as PromiseRejectedResult).reason as { code?: string }).code ?? 'sem código');
      expect(codes, `rodada ${round}`).toHaveLength(1);
      expect(RULE, `rodada ${round}: ${codes[0]}`).toContain(codes[0]);
      expect(await stockOf(c), `rodada ${round}`).toEqual({ moves: 1, stock: '24.000' });
      expect(await payablesOf(c), `rodada ${round}`).toHaveLength(1);
    }
  });

  it('banco como rede: o confirm sem a conferência do app recusa (gatilho → 409 do domínio) e o UPDATE direto do app recusa (23514)', async () => {
    const c = await company();
    const draft = await inReview(c);
    const doc = await note(c);
    await xmlEntry(c, doc);
    const before = await stockOf(c);
    // O serviço SEM a porta da conta a pagar (sem a conferência do app): o gatilho do banco recusa e o erro vira o 409 do domínio.
    const bare = new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), now });
    expect(await errorOf(confirm(c, draft, bare))).toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', statusCode: 409 });
    expect(await stockOf(c)).toEqual(before);
    expect(await asApp(c.scope, () => failure(app.query(`UPDATE public.purchase_receipts SET status = 'confirmado', version = version + 1, confirmed_at = now(),
      confirmed_by = 'sql-direto', confirm_idempotency_key = $2, confirm_fingerprint = $3 WHERE id = $1`, [draft.id, key('sql-direto'), 'a'.repeat(64)]))))
      .toMatchObject({ code: '23514', message: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED' });
    // Com "outra compra" gravada para o par, o gatilho deixa passar (o confirm de verdade é o do teste anterior).
    await link().dismiss(ctx(c.scope, 'aprovador-o13a'), { receivedDocumentId: doc, receiptIds: [draft.id], reason: 'Teste do banco: outra compra.' });
    expect(await errorOf(confirm(c, draft, bare))).toBeNull();
    expect(await stockOf(c)).toEqual({ moves: 2, stock: '48.000' });
  });

  it('nenhuma transação parada no servidor', async () => {
    const rows = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND pid <> pg_backend_pid()");
    expect(rows.rows).toEqual([{ n: 0 }]);
  });

  it('ciclo up → down → up: recusa fora de transação; numa transação desfaz e refaz (desfeita no fim)', async () => {
    const upSql = readSql(new URL(MIGRATION, scriptsDir));
    const downSql = readSql(new URL(`down/${MIGRATION}`, scriptsDir));
    const shape = async () => (await admin.query<{ triggers: number; functions: number }>(`SELECT
      (SELECT count(*)::int FROM pg_trigger WHERE tgname = 'trg_purchase_receipts_a_note_entered_by_xml') AS triggers,
      (SELECT count(*)::int FROM pg_proc WHERE proname = 'purchase_receipt_note_entered_by_xml_guard') AS functions`)).rows[0]!;
    const before = await shape();
    expect(before).toEqual({ triggers: 1, functions: 1 });
    expect(await runDownStatementByStatement(admin, downSql)).toMatchObject({ code: 'P0001', message: 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION' });
    const errors = await runDownAutocommitEachStatement(admin, downSql);
    expect(errors.map((error) => error.message)).toContain('DZ23_F5_NOTA_XML_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION');
    expect(await shape()).toEqual(before);
    await admin.query('BEGIN');
    try {
      await admin.query(downSql);
      expect(await shape()).toEqual({ triggers: 0, functions: 0 });
      await admin.query(upSql);
      expect(await shape()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await shape()).toEqual(before);
  });
});
