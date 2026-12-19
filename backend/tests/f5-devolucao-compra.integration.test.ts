import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences } from '../api/src/inventory/ledger/index.js';
import { postgresPayablesBackend, postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { postgresPurchaseReturnBackend } from '../api/src/purchases/returns/return.backend.js';
import { postgresPurchaseReturnFinance } from '../api/src/purchases/returns/return.finance.js';
import { PurchaseReturnService } from '../api/src/purchases/returns/return.service.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { BUYER_APPROVER } from './helpers/purchase-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';
import type { PurchaseReturnLineInput } from '../api/src/purchases/returns/return.types.js';

/*
 * F5-C5 no Postgres real (banco descartável dz23_f5_c5; migrações até a 20261213000900), como dz23_app, com DUAS conexões:
 *   - devolução pelo custo da entrada NA MESMA transação: movimento purchase_return com sinal (−5,000 / −6000), linha com o
 *     movimento e o valor efetivo, cabeçalho confirmado com o abatimento na parcela da conta 'compra' do recebimento (baixa sem
 *     caixa, fonte 'devolucao', referência = a devolução); conta já paga → crédito do fornecedor (título a receber);
 *   - diferença de custo com sinal gravada (bigint ↔ centavos, numeric(15,3) ↔ milésimos);
 *   - idempotência: mesma chave em duas conexões → um movimento; duas devoluções diferentes que juntas passam do recebido,
 *     ao mesmo tempo → uma vence;
 *   - gatilhos e privilégios: confirmada não muda nem some; linha só inserção; devolução de recebimento não confirmado recusada;
 *     a empresa B não lê nem grava devolução da A;
 *   - conferência do estoque sem divergência; ciclo up → down → up numa transação desfeita.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = readSql(new URL('20261213000900_f5_devolucao_compra.sql', scriptsDir));
const downSql = readSql(new URL('down/20261213000900_f5_devolucao_compra.sql', scriptsDir));

const RETURN_TABLES = ['purchase_return_lines', 'purchase_returns'] as const;
const auditRequest = { id: 'req-f5-c5', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

type PgFailure = { code?: string; hint?: string; message?: string; cause?: PgFailure };
async function refusal(promise: Promise<unknown>): Promise<{ code?: string; hint?: string; message?: string } | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    let current = error as PgFailure | undefined;
    for (let depth = 0; current && depth < 5; depth += 1) {
      if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) {
        return { code: current.code, ...(current.hint ? { hint: current.hint } : {}), ...(current.message ? { message: current.message } : {}) };
      }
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

describeWithDatabase('F5-C5: devolução de compra no PostgreSQL (duas conexões de dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let second: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  let B: PurchaseScope;
  const ids = { supplierA: randomUUID(), supplierB: randomUUID(), productP: '', productQ: '', productR: '', locationA: '' };
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2027-03-10' });
  const now = () => new Date('2027-03-10T12:00:00.000Z');
  const effects = postgresPurchaseReceiptEffects({ now });
  const finance = postgresPurchaseReturnFinance({ now });

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
  const receiptsOn = (db: DatabaseService) => new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(db, ledger), now, payable: effects });
  const returnsOn = (db: DatabaseService) => new PurchaseReturnService<DatabaseTransaction>({ backend: postgresPurchaseReturnBackend(db, ledger), finance, now });
  const ctx = (scope: PurchaseScope, actorId: string): PurchaseActorContext => ({
    scope, actorId, access: BUYER_APPROVER, businessUnitIds: [],
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });
  const key = (label: string) => `${label}-${randomUUID()}`;
  const who = () => ctx(A, 'aprovador-c5');

  /** Recebimento manual (sem pedido) confirmado, com a conta 'compra' da C4. */
  async function receipt(productId: string, qtyMilli: number, unitPriceCents: number) {
    const service = receiptsOn(database);
    const buyer = ctx(A, 'comprador-c5');
    const { receipt: started } = await service.start(buyer, { purchaseOrderId: null, supplierPartyId: ids.supplierA, locationId: ids.locationA }, key('inicio'));
    await service.setLines(buyer, started.id, [{ orderLineId: null, productId, qtyMilli, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents, discountCents: 0,
      ipiCents: 0, icmsStCents: 0 }], started.version);
    const preview = await service.preview(buyer, started.id);
    return (await service.confirm(buyer, started.id, { previewHash: preview.previewHash, idempotencyKey: key('confirma'), acceptedDivergenceIds: preview.pendingDivergenceIds })).receipt;
  }

  async function returnBody(receiptId: string, lines: PurchaseReturnLineInput[], db = database) {
    const preview = await returnsOn(db).preview(who(), { receiptId, lines });
    return { receiptId, lines, previewHash: preview.previewHash, idempotencyKey: key('devolucao') };
  }

  async function sale(productId: string, qtyMilli: number) {
    const request: StockMovementRequest = { kind: 'sale_output', productId, locationId: ids.locationA, lotId: null, qtyMilli, origin: { kind: 'venda', id: key('venda') },
      effectKey: key('venda'), reason: 'Venda SINTETICO' };
    await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.post(tx, A, 'teste', [request]));
  }

  async function sql<T extends Record<string, unknown>>(scope: PurchaseScope, text: string, values: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<T>(text, values)).rows;
  }

  /** Transação do app com o escopo dado, desfeita no fim. */
  async function asApp<T>(scope: PurchaseScope, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(config());
    second = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'c5-devolucao', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [PurchaseScope, PurchaseScope];
    for (const [id, scope, name] of [[ids.supplierA, A, 'Fornecedor A SINTETICO'], [ids.supplierB, B, 'Fornecedor da B SINTETICO']] as const) {
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], $4, 'f5-c5', 'f5-c5', 'f5-c5')`, [id, scope.tenantId, scope.companyId, name]);
    }
    ids.productP = await createCatalogProduct(admin, A, { name: 'Parafuso' });
    ids.productQ = await createCatalogProduct(admin, A, { name: 'Porca' });
    ids.productR = await createCatalogProduct(admin, A, { name: 'Arruela' });
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx: DatabaseTransaction) => provisionFinanceDefaults(tx, scope));
    ids.locationA = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = [...RETURN_TABLES, 'purchase_cost_alerts', 'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts'];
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
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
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

  it('devolução de 5,000 da entrada de R$ 120,00 sai por 6000 e abate a parcela da conta compra na MESMA transação', async () => {
    const received = await receipt(ids.productP, 10_000, 1200);
    expect(received.payableDocumentId).toEqual(expect.any(String));
    const body = await returnBody(received.id, [{ receiptLineId: received.lines[0]!.id, qtyMilli: 5_000 }]);
    const result = await returnsOn(database).confirm(who(), body);
    expect(result.purchaseReturn).toMatchObject({ status: 'confirmada', valueCents: 6000, costDifferenceCents: 0, financeOutcome: 'abatimento', abatedCents: 6000,
      payableDocumentId: received.payableDocumentId });
    const id = result.purchaseReturn.id;
    const movement = await sql<{ id: string; kind: string; qty: string; value: string; returned: string; effect: string }>(A,
      `SELECT id::text AS id, movement_type AS kind, quantity::text AS qty, value_cents::text AS value, returned_movement_id::text AS returned, effect_key AS effect
         FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_kind = 'purchase_return' AND origin_id = $3`, [A.tenantId, A.companyId, id]);
    expect(movement).toEqual([{ id: expect.any(String), kind: 'purchase_return', qty: '-5.000', value: '-6000', returned: received.lines[0]!.stockMovementId,
      effect: `purchase-return:${id}:${result.purchaseReturn.lines[0]!.id}` }]);
    expect(await sql(A, 'SELECT qty::text AS qty, value_cents::text AS value, cost_difference_cents::text AS diff, stock_movement_id::text AS movement FROM public.purchase_return_lines WHERE return_id = $1',
      [id])).toEqual([{ qty: '5.000', value: '6000', diff: '0', movement: movement[0]!.id }]);
    expect(await sql(A, "SELECT status, value_cents::text AS value, finance_outcome AS outcome, abated_cents::text AS abated, fiscal_note_status AS fiscal FROM public.purchase_returns WHERE id = $1",
      [id])).toEqual([{ status: 'confirmada', value: '6000', outcome: 'abatimento', abated: '6000', fiscal: 'pendente_fase_futura' }]);
    expect(await sql(A, "SELECT principal_cents::text AS principal, bank_account_id, kind FROM public.fin_settlements WHERE tenant_id = $1 AND company_id = $2 AND source = 'devolucao' AND source_ref = $3",
      [A.tenantId, A.companyId, id])).toEqual([{ principal: '6000', bank_account_id: null, kind: 'baixa' }]);
    expect(await sql(A, 'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, ids.productP])).toEqual([{ stock: '5.000', value: '6000' }]);
    expect(await sql(A, "SELECT action FROM public.audit_trail WHERE tenant_id = $1 AND record_id = $2 AND action = 'purchases.return.confirm'", [tenantId, id])).toHaveLength(1);
  });

  it('valor da posição menor que o desejado: grava cost_difference_cents com sinal; conta paga → crédito do fornecedor (título a receber)', async () => {
    const received = await receipt(ids.productQ, 10_000, 1200);
    // Paga a conta inteira (com dinheiro numa conta bancária SINTETICA).
    const financeActor: FinanceActor = { actorId: 'financeiro-c5', access: 'system', via: 'api' };
    const payables = postgresPayablesBackend();
    await database.withTenantScope(A, async (tx: DatabaseTransaction) => {
      const account = await new DrizzleFinanceSetupRepository().saveBankAccount(tx, A, { name: 'Conta C5 SINTETICO', kind: 'corrente', openingDate: '2027-01-01', openingBalanceCents: 1_000_000 },
        'financeiro-c5');
      const service = new FinanceLedgerService<DatabaseTransaction>({ ...payables.ledger, audit: async () => undefined });
      const document = (await payables.ledger.ledger.findDocument(tx, A, received.payableDocumentId!))!;
      await service.settle(tx, financeActor, A, { installmentId: document.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: account.id, method: 'pix',
        source: 'manual', idempotencyKey: key('pagamento') });
    });
    await sale(ids.productQ, 2_000); // posição 8,000 por 9600
    const body = await returnBody(received.id, [{ receiptLineId: received.lines[0]!.id, qtyMilli: 8_000 }]);
    const result = await returnsOn(database).confirm(who(), body);
    // Desejado 9600 (8/10 de 12000); zera a posição (9600) → diferença 0; conta paga → crédito do fornecedor de 9600.
    expect(result.purchaseReturn).toMatchObject({ valueCents: 9600, financeOutcome: 'credito_fornecedor', supplierCreditCents: 9600 });
    expect(await sql(A, 'SELECT direction, origin, origin_ref, total_cents::text AS total FROM public.fin_documents WHERE id = $1', [result.purchaseReturn.creditDocumentId]))
      .toEqual([{ direction: 'receber', origin: 'compra', origin_ref: result.purchaseReturn.id, total: '9600' }]);

    const other = await receipt(ids.productR, 10_000, 1200);
    // Entrada de 10 a R$ 2,00 e venda de 12: posição 8,000 por 5600; devolve 5,000 → sai 5600, diferença +400.
    const extra: StockMovementRequest = { kind: 'purchase_receipt', productId: ids.productR, locationId: ids.locationA, lotId: null, qtyMilli: 10_000, valueCents: 2000,
      origin: { kind: 'teste', id: key('saldo') }, effectKey: key('saldo'), reason: 'Saldo SINTETICO' };
    await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.post(tx, A, 'teste', [extra]));
    await sale(ids.productR, 12_000);
    const diff = await returnsOn(database).confirm(who(), await returnBody(other.id, [{ receiptLineId: other.lines[0]!.id, qtyMilli: 5_000 }]));
    expect(diff.purchaseReturn).toMatchObject({ valueCents: 5600, costDifferenceCents: 400 });
    expect(await sql(A, 'SELECT cost_difference_cents::text AS diff FROM public.purchase_return_lines WHERE return_id = $1', [diff.purchaseReturn.id])).toEqual([{ diff: '400' }]);
  });

  it('mesma chave em duas conexões → uma devolução e um movimento; duas devoluções que juntas passam do recebido → uma vence', async () => {
    const received = await receipt(ids.productP, 10_000, 1000);
    const lines = [{ receiptLineId: received.lines[0]!.id, qtyMilli: 2_000 }];
    const body = await returnBody(received.id, lines);
    const both = await Promise.all([returnsOn(database).confirm(who(), body), returnsOn(second).confirm(who(), body)]);
    expect(both.map((item) => item.replayed).sort()).toEqual([false, true]);
    expect(await sql(A, "SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_id = $3",
      [A.tenantId, A.companyId, both[0].purchaseReturn.id])).toEqual([{ n: 1 }]);
    // Sobram 8,000: duas devoluções de 5,000 ao mesmo tempo (chaves diferentes) → uma entra, a outra é recusada.
    const first = await returnBody(received.id, [{ receiptLineId: received.lines[0]!.id, qtyMilli: 5_000 }]);
    const secondBody = await returnBody(received.id, [{ receiptLineId: received.lines[0]!.id, qtyMilli: 5_000 }], second);
    const codes = await Promise.all([codeOf(returnsOn(database).confirm(who(), first)), codeOf(returnsOn(second).confirm(who(), secondBody))]);
    expect(codes.filter((code) => code === undefined)).toHaveLength(1);
    expect(codes.find((code) => code !== undefined)).toMatch(/^(PURCHASE_RETURN_PREVIEW_STALE|PURCHASE_RETURN_EXCEEDS_RECEIVED|INVENTORY_RETURN_EXCEEDS_ORIGINAL|PURCHASE_RETURN_CONCURRENT_UPDATE)$/u);
    expect(await sql(A, 'SELECT sum(qty)::text AS total FROM public.purchase_return_lines WHERE receipt_line_id = $1', [received.lines[0]!.id])).toEqual([{ total: '7.000' }]);
  });

  it('gatilhos e privilégios: confirmada não muda nem some; linha só inserção; devolução nasce de recebimento confirmado; B não lê nem grava a da A', async () => {
    const received = await receipt(ids.productP, 4_000, 1000);
    const result = await returnsOn(database).confirm(who(), await returnBody(received.id, [{ receiptLineId: received.lines[0]!.id, qtyMilli: 1_000 }]));
    const id = result.purchaseReturn.id;
    expect(await asApp(A, () => refusal(app.query("UPDATE public.purchase_returns SET status = 'confirmada', value_cents = 1 WHERE id = $1", [id]))))
      .toMatchObject({ code: '23514', hint: 'DZ23_PURCHASE_RETURN_CLOSED' });
    expect(await asApp(A, () => refusal(app.query('DELETE FROM public.purchase_returns WHERE id = $1', [id])))).toMatchObject({ code: '42501' });
    expect(await asApp(A, () => refusal(app.query('UPDATE public.purchase_return_lines SET value_cents = 1 WHERE return_id = $1', [id])))).toMatchObject({ code: '42501' });
    expect(await asApp(A, () => refusal(app.query('DELETE FROM public.purchase_return_lines WHERE return_id = $1', [id])))).toMatchObject({ code: '42501' });
    // Recebimento em rascunho não recebe devolução (o banco confere de novo).
    const draft = (await receiptsOn(database).start(ctx(A, 'comprador-c5'), { purchaseOrderId: null, supplierPartyId: ids.supplierA, locationId: ids.locationA }, key('inicio'))).receipt;
    expect(await asApp(A, () => refusal(app.query(
      `INSERT INTO public.purchase_returns (id, tenant_id, company_id, receipt_id, supplier_party_id, location_id, idempotency_key, request_fingerprint, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'teste-c5')`,
      [randomUUID(), A.tenantId, A.companyId, draft.id, ids.supplierA, ids.locationA, key('direto'), 'c'.repeat(64)])))).toMatchObject({ code: '23514', hint: 'DZ23_PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED' });
    // B não lê nem grava devolução da A.
    expect(await asApp(B, async () => (await app.query('SELECT count(*)::int AS n FROM public.purchase_returns WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId])).rows))
      .toEqual([{ n: 0 }]);
    expect(await asApp(B, () => refusal(app.query(
      `INSERT INTO public.purchase_returns (id, tenant_id, company_id, receipt_id, supplier_party_id, location_id, idempotency_key, request_fingerprint, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'intruso')`,
      [randomUUID(), A.tenantId, A.companyId, received.id, ids.supplierA, ids.locationA, key('intruso'), 'c'.repeat(64)])))).toMatchObject({ code: '42501' });
    expect(await codeOf(returnsOn(database).get({ ...who(), scope: B }, id))).toBe('PURCHASE_RETURN_NOT_FOUND');
  });

  it('depois de tudo, a conferência do estoque (três saldos × razão) acha zero divergência', async () => {
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
  });

  it('ciclo up → down → up da migração (numa transação desfeita no fim)', async () => {
    const tables = async () => (await admin.query<{ name: string }>(
      "SELECT c.relname AS name FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE 'purchase\\_return%' ESCAPE '\\' ORDER BY 1",
    )).rows.map((row) => row.name);
    const all = ['purchase_return_lines', 'purchase_returns'];
    expect(await tables()).toEqual(all);
    expect(await runDownStatementByStatement(admin, downSql)).toMatchObject({ code: 'P0001', message: 'DZ23_F5_DEVOLUCAO_COMPRA_DOWN_NOT_IN_TRANSACTION' });
    expect(await tables()).toEqual(all);
    await admin.query('BEGIN');
    try {
      expect(await refusal(admin.query(downSql))).toMatchObject({ code: 'P0001', message: expect.stringMatching(/^DZ23_F5_DEVOLUCAO_COMPRA_DOWN_HAS_ROWS:\d+$/u) });
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      for (const table of RETURN_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of RETURN_TABLES) await admin.query(`DELETE FROM public.${table}`);
      for (const table of RETURN_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query(downSql);
      expect(await tables()).toEqual([]);
      const functions = await admin.query("SELECT count(*)::int AS total FROM pg_proc WHERE proname IN ('purchase_return_guard', 'purchase_return_line_guard')");
      expect(functions.rows[0].total).toBe(0);
      await admin.query(upSql);
      expect(await tables()).toEqual(all);
      const rls = await admin.query('SELECT count(*)::int AS total FROM pg_class WHERE relname = ANY($1::text[]) AND relrowsecurity AND relforcerowsecurity', [all]);
      expect(rls.rows[0].total).toBe(2);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await tables()).toEqual(all);
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.purchase_returns WHERE tenant_id = $1', [tenantId])).not.toEqual([{ n: 0 }]);
  });
});
