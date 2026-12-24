import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { DrizzleIntegrationConnectionRepository, IntegrationCredentialCrypto } from '../api/src/integration-connections/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { grantToCredentialSet } from '../api/src/marketplaces/connection-definitions.js';
import { createMarketplaceOrdersJob, createMarketplaceRuntime } from '../api/src/marketplaces/orders/order-sync.job.js';
import { SimulatorMarketplaceProvider } from '../api/src/marketplaces/providers/simulador/adapter.js';
import { startMarketplacesSimulator, type MarketplacesSimulator, type SimulatedOrderInput } from '../scripts/simuladores/marketplaces-simulador.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { MarketplaceId } from '../api/src/marketplaces/marketplace.port.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-B4 no Postgres real (dz23_app, RLS forçado), montado como o worker monta: Vendas, recebíveis do razão, comissões e estoque de verdade.
 * As lojas são o simulador em HTTP local, que é nosso: isto não prova a API de nenhuma loja. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20270101000500_f7_lojas.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20270101000500_f7_lojas.sql', scripts), 'utf8');
/** A origem que a 20270101001830 acrescenta depois à trilha dos pedidos: só esta tabela é recriada aqui. */
const originSql = readFileSync(new URL('20270101001830_f7_origem_trilhas_rotas.sql', scripts), 'utf8').replace(/ARRAY\[[^\]]*\]/u, "ARRAY['marketplace_order_events']");
const SECRET = 'segredo-de-teste-SINTETICO-com-32-bytes';
const TABLES = ['marketplace_order_events', 'marketplace_orders', 'marketplace_item_mappings', 'marketplace_sync_cursors', 'marketplace_stores'];

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describeWithDatabase('F7-B4: pedido da loja vira uma venda, no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const databases: DatabaseService[] = [];
  let simulator: MarketplacesSimulator;
  let clock = Date.parse('2026-12-22T12:00:00.000Z');
  const now = () => new Date(clock);
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  const crypto = new IntegrationCredentialCrypto({ secret: SECRET, keyId: 'integration-v1' });
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository());

  const connect = () => {
    const database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '30000' })));
    databases.push(database);
    return database;
  };
  const provider = (marketplace: MarketplaceId) => new SimulatorMarketplaceProvider({ store: marketplace, baseUrl: simulator.url, timeoutMs: 3_000, allowUnconfirmed: true, now });
  const runtime = (database = databases[0]!) => createMarketplaceRuntime({
    database, credentialSecret: SECRET, now, provider: (store) => provider(store.marketplace),
    audit: new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' }),
  });
  async function rows<T>(scope: EstoqueScope, text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scope);
    return (await admin.query(text, params)).rows as T[];
  }
  const count = async (scope: EstoqueScope, from: string, params: unknown[] = []) => (await rows<{ n: number }>(scope, `SELECT count(*)::int AS n FROM ${from}`, params))[0]!.n;

  async function fixture(scope: EstoqueScope, marketplace: MarketplaceId = 'nuvemshop', stockMilli = 1_000_000) {
    const database = databases[0]!;
    const remote = simulator.store(marketplace);
    const { intake, mappings } = runtime();
    const product = await createCatalogProduct(admin, scope, { name: `Caneca ${randomUUID().slice(0, 6)}`, salePrice: '49.90' });
    // O depósito padrão da empresa também existe: o estoque da loja não pode sair dele.
    await database.withTenantScope(scope, (tx) => ledger.resolveDefaultSalesLocation(tx, scope, 'teste', null));
    const location = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.inventory_locations (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, $4, 'Depósito da loja SINTETICO', 'teste')`,
      [location, scope.tenantId, scope.companyId, `L${location.slice(0, 7).toUpperCase()}`]);
    if (stockMilli > 0) {
      await database.withTenantScope(scope, (tx) => ledger.post(tx, scope, 'teste', [{
        kind: 'entry', productId: product, locationId: location, lotId: null, qtyMilli: stockMilli, valueCents: stockMilli, origin: { kind: 'teste', id: randomUUID() }, effectKey: `abertura:${randomUUID()}`, reason: 'SINTETICO',
      }]));
    }
    const connections = new DrizzleIntegrationConnectionRepository(database);
    const connectionId = (await connections.find(scope, marketplace))?.id ?? randomUUID();
    const adapter = provider(marketplace);
    const byCode = adapter.profile.functions.montar_autorizacao.state !== 'nao_se_aplica';
    const grant = byCode ? await adapter.exchangeAuthorization({ kind: 'codigo', code: remote.authorizationCode(), redirectUri: 'http://127.0.0.1/volta' })
      : { ...remote.staticAccess(), refreshToken: null, expiresAt: null, refreshExpiresAt: null };
    await connections.upsert({ ...scope, id: connectionId, providerId: marketplace, status: 'connected', lastTestedAt: now(), createdAt: now(), updatedAt: now(),
      credential: crypto.encryptCredentialSet(grantToCredentialSet(grant), { ...scope, providerId: marketplace, connectionId }) });
    const store = await intake.configureStore(scope, { marketplace, externalStoreId: remote.storeId, connectionId, displayName: 'Loja SINTETICA', locationId: location, payoutTermDays: 30 }, 'dona');
    await intake.activateStore(scope, store.id, 'dona');
    const listingId = `A-${randomUUID().slice(0, 8)}`;
    await mappings.link(scope, store.id, { listingId, variationId: null, sku: null, itemId: product, variantId: null }, 'dona');
    const place = (input: SimulatedOrderInput = {}) => {
      const { id } = remote.addOrder({ items: [{ listingId, title: 'Caneca SINTETICA', quantity: 2, unitPriceCents: 4_990 }], shippingCents: 1_500, discountCents: 500, ...input });
      remote.pay(id);
      return id;
    };
    const signal = (externalId: string, to = intake) => to.receive(scope, store.id, { resource: 'pedido', externalId, externalStoreId: remote.storeId, deliveryId: null, authenticity: 'assinatura' });
    const found = async (externalId: string) => (await rows<{ id: string; state: string; sales_document_id: string | null; attention_code: string | null }>(scope,
      'SELECT id::text, state, sales_document_id::text, attention_code FROM public.marketplace_orders WHERE store_id = $1 AND external_id = $2', [store.id, externalId]))[0];
    const effects = async () => ({
      sales: await count(scope, "public.sales_documents WHERE tenant_id = $1 AND company_id = $2 AND origin = 'marketplace'", [scope.tenantId, scope.companyId]),
      outputs: await count(scope, "public.inventory_stock_movements WHERE product_id = $1 AND movement_type = 'sale_output'", [product]),
      titles: await count(scope, "public.fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin = 'venda'", [scope.tenantId, scope.companyId]),
      onHand: Number((await rows<{ q: string }>(scope, 'SELECT (on_hand * 1000)::bigint::text AS q FROM public.inventory_location_balances WHERE product_id = $1 AND location_id = $2', [product, location]))[0]?.q ?? 0),
    });
    return { remote, store, product, location, listingId, place, signal, found, effects, intake, mappings };
  }

  beforeAll(async () => {
    await admin.connect();
    simulator = await startMarketplacesSimulator({ now });
    connect();
    connect();
  });
  beforeEach(async () => {
    const created = await createTenantWithCompanies(admin, 'f7-b4', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    for (const scope of [A, B]) await databases[0]!.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
  });
  afterEach(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    for (const scope of [A, B]) {
      await adminCompanyScope(admin, scope);
      for (const table of TABLES) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.integration_connections WHERE tenant_id::text = $1', [tenantId]);
    }
    await admin.query('ALTER TABLE public.accounting_events DISABLE TRIGGER USER');
    for (const scope of [A, B]) {
      await adminCompanyScope(admin, scope);
      await admin.query('DELETE FROM public.accounting_events WHERE tenant_id::text = $1', [tenantId]);
    }
    await admin.query('ALTER TABLE public.accounting_events ENABLE TRIGGER USER');
    await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
  });
  afterAll(async () => {
    await simulator?.close();
    await Promise.all(databases.map((database) => database.shutdown()));
    await admin.end();
  });

  it('o mesmo pedido avisado 3 vezes, 2 ao mesmo tempo, com dois processos na fila: 1 venda, 1 baixa, 1 título', async () => {
    const f = await fixture(A);
    const other = runtime(databases[1]!).intake;
    for (let round = 0; round < 5; round += 1) {
      const id = f.place();
      await Promise.all([f.signal(id), f.signal(id, other)]);
      await f.signal(id);
      expect(await count(A, 'public.marketplace_orders WHERE store_id = $1 AND external_id = $2', [f.store.id, id])).toBe(1);
      clock += 6_000;
      await Promise.all([f.intake.processPending(A, f.store.id, 10), other.processPending(A, f.store.id, 10)]);
      await Promise.all([f.signal(id), f.signal(id, other)]);
      clock += 6_000;
      await Promise.all([f.intake.processPending(A, f.store.id, 10), other.processPending(A, f.store.id, 10)]);
      expect(await f.found(id)).toMatchObject({ state: 'importado', attention_code: null });
    }
    expect(await f.effects()).toEqual({ sales: 5, outputs: 5, titles: 5, onHand: 990_000 });
  });

  it('a vez vencida nas mãos de dois processos ao mesmo tempo: quem perdeu a vez não grava', async () => {
    const f = await fixture(A);
    const other = runtime(databases[1]!).intake;
    const id = f.place();
    await f.signal(id);
    clock += 6_000;
    f.remote.setDelay(700);
    const slow = f.intake.processPending(A, f.store.id, 1);
    await new Promise((done) => { setTimeout(done, 350); });
    f.remote.setDelay(0);
    clock += 30 * 60_000; // a vez do primeiro venceu enquanto ele esperava a loja
    await Promise.all([slow, other.processPending(A, f.store.id, 1)]);
    clock += 30 * 60_000;
    await f.intake.processPending(A, f.store.id, 1);
    expect(await f.effects()).toEqual({ sales: 1, outputs: 1, titles: 1, onHand: 998_000 });
  });

  it('título fora da régua de cobrança (o comprador já pagou à loja), sem consentimento de mensagem e com o dado da loja na venda', async () => {
    const f = await fixture(A);
    const id = f.place();
    await f.signal(id);
    clock += 6_000;
    await f.intake.processPending(A, f.store.id, 10);
    const { sales_document_id: sale } = (await f.found(id))!;
    expect(await rows(A, `SELECT i.dunning_paused AS paused, i.amount_cents::int AS cents, i.due_date::text AS due FROM public.fin_installments AS i
      JOIN public.fin_documents AS d ON d.id = i.document_id WHERE d.origin_ref = $1`, [sale])).toEqual([{ paused: true, cents: 10_980, due: '2027-01-21' }]);
    expect(await count(A, 'public.messaging_consents WHERE tenant_id = $1', [tenantId])).toBe(0);
    expect(await count(A, 'public.messaging_consent_events WHERE tenant_id = $1', [tenantId])).toBe(0);
    expect(await count(A, 'public.parties WHERE tenant_id = $1 AND (email IS NOT NULL OR phone IS NOT NULL OR mobile IS NOT NULL)', [tenantId])).toBe(0);
    expect(await rows(A, `SELECT s.marketplace, s.external_store_id, o.external_id FROM public.marketplace_orders AS o JOIN public.marketplace_stores AS s ON s.id = o.store_id WHERE o.sales_document_id = $1`, [sale]))
      .toEqual([{ marketplace: 'nuvemshop', external_store_id: f.remote.storeId, external_id: id }]);
    // O dado pessoal só existe no cadastro da pessoa.
    const stored = JSON.stringify(await rows(A, 'SELECT to_jsonb(o) AS o FROM public.marketplace_orders AS o')) + JSON.stringify(await rows(A, 'SELECT to_jsonb(e) AS e FROM public.marketplace_order_events AS e'));
    expect(stored).not.toMatch(/52998224725|Comprador \d+ SINTETICO|Rua SINTETICA/u);
  });

  it('dois pedidos do mesmo comprador novo ao mesmo tempo: 1 cadastro, 2 vendas', async () => {
    const f = await fixture(A);
    const other = runtime(databases[1]!).intake;
    const ids = [f.place(), f.place()];
    for (const id of ids) await f.signal(id);
    clock += 6_000;
    await Promise.all([f.intake.processPending(A, f.store.id, 1), other.processPending(A, f.store.id, 1)]);
    clock += 3_600_000;
    await f.intake.processPending(A, f.store.id, 10);
    expect(await count(A, "public.parties WHERE tenant_id = $1 AND document_value = '52998224725'", [tenantId])).toBe(1);
    expect((await f.effects()).sales).toBe(2);
  });

  it('último item disputado por dois pedidos: um vende, o outro vai para atenção, e o saldo não fica negativo', async () => {
    const f = await fixture(A, 'nuvemshop', 3_000);
    const other = runtime(databases[1]!).intake;
    const ids = [f.place(), f.place()];
    for (const id of ids) await f.signal(id);
    clock += 6_000;
    await Promise.all([f.intake.processPending(A, f.store.id, 1), other.processPending(A, f.store.id, 1)]);
    clock += 3_600_000;
    await f.intake.processPending(A, f.store.id, 10);
    const states = await Promise.all(ids.map((id) => f.found(id)));
    expect(states.map((row) => row!.state).sort()).toEqual(['importado', 'precisa_atencao']);
    expect(states.find((row) => row!.state === 'precisa_atencao')!.attention_code).toBe('ESTOQUE_INSUFICIENTE');
    expect(await f.effects()).toEqual({ sales: 1, outputs: 1, titles: 1, onHand: 1_000 });
  });

  it('cancelado depois de pago: a venda fica cancelada, o estoque e o título voltam uma vez, mesmo com dois processos', async () => {
    const f = await fixture(A);
    const other = runtime(databases[1]!).intake;
    const id = f.place();
    await f.signal(id);
    clock += 6_000;
    await f.intake.processPending(A, f.store.id, 10);
    f.remote.cancel(id);
    for (let round = 0; round < 3; round += 1) {
      await Promise.all([f.signal(id), f.signal(id, other)]);
      clock += 6_000;
      await Promise.all([f.intake.processPending(A, f.store.id, 10), other.processPending(A, f.store.id, 10)]);
    }
    expect(await f.found(id)).toMatchObject({ state: 'cancelado' });
    expect(await rows(A, "SELECT status FROM public.sales_documents WHERE company_id = $1 AND origin = 'marketplace'", [A.companyId])).toEqual([{ status: 'cancelada' }]);
    expect(await count(A, "public.inventory_stock_movements WHERE product_id = $1 AND movement_type = 'sale_reversal'", [f.product])).toBe(1);
    expect((await f.effects()).onHand).toBe(1_000_000);
  });

  it('R-F7-50: a loja não disse quem pagou: nada é vendido; duas respostas ao mesmo tempo e dois processos: 1 venda', async () => {
    const f = await fixture(A);
    const other = runtime(databases[1]!).intake;
    const id = f.place({ unsaid: ['sellerDiscountCents', 'storeDiscountCents', 'buyerShippingCents', 'sellerShippingCents', 'storeShippingCents'] });
    const turn = async () => { clock += 6_000; await Promise.all([f.intake.processPending(A, f.store.id, 10), other.processPending(A, f.store.id, 10)]); };
    await f.signal(id);
    await turn();
    const row = (await f.found(id))!;
    expect(row).toMatchObject({ state: 'precisa_atencao', attention_code: 'QUEM_PAGOU_NAO_INFORMADO', sales_document_id: null });
    expect(await f.effects()).toEqual({ sales: 0, outputs: 0, titles: 0, onHand: 1_000_000 });
    const answer = { discount: { sellerCents: 100, storeCents: 400 }, shipping: { buyerCents: 1_500, sellerCents: 0, storeCents: 0 } };
    await expect(f.intake.informPayers(B, row.id, answer, 'outra')).rejects.toMatchObject({ code: 'MARKETPLACE_ORDER_NOT_FOUND' });
    const answers = await Promise.allSettled([f.intake.informPayers(A, row.id, answer, 'dona'), other.informPayers(A, row.id, { ...answer, discount: { sellerCents: 500, storeCents: 0 } }, 'outra')]);
    expect(answers.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = answers[0]!.status === 'fulfilled' ? { by: 'dona', total: '113.80' } : { by: 'outra', total: '109.80' };
    await turn();
    await turn();
    expect(await f.found(id)).toMatchObject({ state: 'importado', attention_code: null });
    expect(await f.effects()).toEqual({ sales: 1, outputs: 1, titles: 1, onHand: 998_000 });
    expect(await rows(A, `SELECT s.total::numeric(14,2)::text AS total, o.informed_payers ->> 'by' AS by, jsonb_typeof(o.snapshot -> 'amounts' -> 'sellerDiscountCents') AS loja
      FROM public.marketplace_orders AS o JOIN public.sales_documents AS s ON s.id = o.sales_document_id WHERE o.id = $1`, [row.id])).toEqual([{ ...winner, loja: 'null' }]);
    expect(await count(A, "public.marketplace_order_events WHERE order_id = $1 AND kind = 'pessoa' AND code = 'QUEM_PAGOU_INFORMADO'", [row.id])).toBe(1);
  });

  it('a fila, o teto, os filtros e as páginas valem no banco como na memória', async () => {
    const f = await fixture(A);
    const { repository } = runtime();
    const tx = <T>(work: Parameters<DatabaseService['withTenantScope']>[1]) => databases[0]!.withTenantScope(A, work) as Promise<T>;
    type Order = Awaited<ReturnType<typeof repository.orderById>>;
    const line = (listingId: string) => ({ items: [{ listingId, title: 'SINTETICO', quantity: 1, unitPriceCents: 1_000 }] });
    const ids = [f.place(line('X1')), f.place(line('X1')), f.place(line('X2'))];
    for (const id of ids) await f.signal(id);
    clock += 6_000;
    await f.intake.processPending(A, f.store.id, 10);
    const states = async () => Promise.all(ids.map(async (id) => (await f.found(id))!.state));
    expect(await states()).toEqual(['precisa_atencao', 'precisa_atencao', 'precisa_atencao']);
    // Ligar um item devolve à fila só quem esperava por ele.
    await f.mappings.link(A, f.store.id, { listingId: 'X1', variationId: null, sku: null, itemId: f.product, variantId: null }, 'dona');
    expect(await f.intake.processPending(A, f.store.id, 10)).toEqual({ processed: 2, failed: 0 });
    expect(await states()).toEqual(['importado', 'importado', 'precisa_atencao']);

    const first = await f.intake.list(A, { limit: 2 });
    const second = await f.intake.list(A, { limit: 2, cursor: first.nextCursor! });
    expect([first.items.length, second.items.length, second.nextCursor]).toEqual([2, 1, null]);
    expect([...first.items, ...second.items].map((row) => row.externalId).sort()).toEqual([...ids].sort());
    expect((await f.intake.list(A, { limit: 10, state: 'precisa_atencao' })).items.map((row) => row.externalId)).toEqual([ids[2]]);
    expect((await f.intake.list(A, { limit: 10, storeId: randomUUID() })).items).toEqual([]);

    const versions = await tx<Map<string, { updatedAt: Date | null; fingerprint: string | null }>>((sql) => repository.knownVersions(sql, A, f.store.id, [ids[0]!, 'nunca-visto']));
    expect([...versions.keys()]).toEqual([ids[0]]);
    expect(versions.get(ids[0]!)).toMatchObject({ updatedAt: expect.any(Date), fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u) });

    // Pedido que a loja ainda não reconheceu tem teto; o já conhecido passa, e o aviso novo não fura a espera marcada.
    const due = new Date(clock + 60_000);
    const send = (externalId: string, dueAt = due) => tx<boolean>((sql) => repository.signal(sql, A, f.store.id, { externalId, dueAt, now: now(), deliveryId: null, unknownLimit: 2 }));
    expect([await send('n1'), await send('n2'), await send('n3'), await send('n1', new Date(clock))]).toEqual([true, true, false, true]);
    const n1 = (await f.found('n1'))!.id;
    expect((await tx<Order>((sql) => repository.orderById(sql, A, n1)))!.nextAttemptAt).toEqual(due);

    const claim = (at: number) => tx<Awaited<ReturnType<typeof repository.claim>>>((sql) => repository.claim(sql, A, f.store.id, { now: new Date(at), leaseMs: 60_000, limit: 10 }));
    expect(await claim(clock)).toEqual([]);
    const taken = await claim(due.getTime());
    expect(taken.map((item) => [item.order.externalId, item.claimedSeq]).sort()).toEqual([['n1', 2], ['n2', 1]]);
    expect(await claim(due.getTime())).toEqual([]);
    await tx((sql) => repository.release(sql, A, taken.slice(0, 1), due));
    expect((await claim(due.getTime())).map((item) => item.order.id)).toEqual([taken[0]!.order.id]);
    // Vez vencida: outro pega.
    expect(await claim(due.getTime() + 60_000)).toHaveLength(2);

    const page = { cursor: 'pagina-2', since: new Date(clock - 1_000), roundStartedAt: new Date(clock), nextRunAt: new Date(clock + 1_000), attempts: 3 };
    for (const saved of [page, { ...page, cursor: null, roundStartedAt: null, attempts: 0 }]) {
      await tx((sql) => repository.saveCursor(sql, A, f.store.id, saved, now()));
      expect(await tx((sql) => repository.cursor(sql, A, f.store.id))).toEqual(saved);
    }
    await expect(tx((sql) => repository.updateOrder(sql, A, n1, { externalId: 'x' } as never, now()))).rejects.toThrow('MARKETPLACE_FIELD_NOT_WRITABLE');
  });

  it('processo morto no meio da gravação: nada fica pela metade; outro processo termina com 1 venda', async () => {
    const f = await fixture(A);
    const id = f.place();
    await f.signal(id);
    clock += 6_000;
    // Segura o saldo do produto: o processo filho para com a venda e o título já escritos na transação dele, sem COMMIT.
    const blocker = new Client({ connectionString: migrationUrl });
    await blocker.connect();
    await blocker.query('BEGIN');
    await adminCompanyScope(blocker, A);
    await blocker.query('SELECT 1 FROM public.inventory_item_stock WHERE product_id = $1 FOR UPDATE', [f.product]);
    const code = `
      const { DatabaseService } = await import('./api/src/database/index.js');
      const { ConfigService } = await import('./api/src/config/config.service.js');
      const { createMarketplaceRuntime } = await import('./api/src/marketplaces/orders/order-sync.job.js');
      const { SimulatorMarketplaceProvider } = await import('./api/src/marketplaces/providers/simulador/adapter.js');
      const { validEnv } = await import('./tests/helpers/env.js');
      const { AuditTrailService, DrizzleAuditTrailRepository } = await import('./api/src/audit-trail/index.js');
      const now = () => new Date(Number(process.env.B4_NOW));
      const database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.B4_DATABASE_URL, DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '60000' })));
      const { intake } = createMarketplaceRuntime({ database, credentialSecret: process.env.B4_CREDENTIAL, now, audit: new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' }),
        provider: (store) => new SimulatorMarketplaceProvider({ store: store.marketplace, baseUrl: process.env.B4_SIMULATOR, allowUnconfirmed: true, now }) });
      await intake.processPending({ tenantId: process.env.B4_TENANT, companyId: process.env.B4_COMPANY }, process.env.B4_STORE, 10);
      process.stdout.write('TERMINOU');`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, B4_NOW: String(clock), B4_DATABASE_URL: appUrl, B4_CREDENTIAL: SECRET, B4_SIMULATOR: simulator.url, B4_TENANT: A.tenantId, B4_COMPANY: A.companyId, B4_STORE: f.store.id },
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    try {
      await vi.waitFor(async () => {
        const waiting = await admin.query("SELECT 1 FROM pg_locks AS l JOIN pg_stat_activity AS a USING (pid) WHERE NOT l.granted AND l.locktype = 'transactionid' AND a.datname = current_database()");
        expect(waiting.rows.length, output).toBeGreaterThan(0);
      }, { timeout: 45_000, interval: 100 });
    } finally {
      const exited = child.exitCode === null ? new Promise((done) => { child.once('exit', done); }) : Promise.resolve();
      child.kill('SIGKILL');
      await exited;
      await blocker.query('ROLLBACK');
      await blocker.end();
    }
    expect(output).not.toContain('TERMINOU');
    // O servidor desfez a transação do processo morto: a linha do pedido está livre.
    await adminCompanyScope(admin, A);
    await vi.waitFor(() => admin.query('SELECT 1 FROM public.marketplace_orders FOR UPDATE NOWAIT'), { timeout: 15_000, interval: 100 });
    expect(await f.effects()).toEqual({ sales: 0, outputs: 0, titles: 0, onHand: 1_000_000 });
    // A vez do processo morto ainda vale: ninguém pega antes de vencer.
    await f.intake.processPending(A, f.store.id, 10);
    expect((await f.effects()).sales).toBe(0);
    clock += 10 * 60_000;
    await f.intake.processPending(A, f.store.id, 10);
    expect(await f.found(id)).toMatchObject({ state: 'importado' });
    expect(await f.effects()).toEqual({ sales: 1, outputs: 1, titles: 1, onHand: 998_000 });
  });

  it('a rotina: uma conexão com problema não trava a outra loja, e a falha aparece', async () => {
    const good = await fixture(A, 'nuvemshop');
    const bad = await fixture(A, 'shopify');
    const goodId = good.place();
    const badId = bad.place();
    await good.signal(goodId);
    await bad.signal(badId);
    bad.remote.expireAccessTokens();
    bad.remote.cut('token', 'depois');
    clock += 6_000;
    const job = createMarketplaceOrdersJob(() => runtime());
    const result = await job.run({ now: now(), scope: A, timeZone: 'America/Sao_Paulo', today: '2026-12-22', database: databases[0]!, logger: { info() {}, warn() {}, error() {} }, checkpoint: async () => undefined });
    expect(result.failed).toBeGreaterThan(0);
    expect(await good.found(goodId)).toMatchObject({ state: 'importado' });
    expect(await bad.found(badId)).toMatchObject({ state: 'recebido' });
    expect(await rows(A, 'SELECT last_error_code IS NOT NULL AS failing FROM public.marketplace_stores WHERE id = $1', [bad.store.id])).toEqual([{ failing: true }]);
  });

  it('token vencido com dois processos ao mesmo tempo: uma renovação só, e os dois pedidos viram venda', async () => {
    const f = await fixture(A, 'shopify');
    const other = runtime(databases[1]!).intake;
    const ids = [f.place(), f.place()];
    for (const id of ids) await f.signal(id);
    f.remote.expireAccessTokens();
    const before = f.remote.calls('token');
    f.remote.setDelay(200);
    clock += 6_000;
    await Promise.all([f.intake.processPending(A, f.store.id, 1), other.processPending(A, f.store.id, 1)]);
    f.remote.setDelay(0);
    for (let round = 0; round < 2; round += 1) {
      clock += 2 * 60_000;
      await f.intake.processPending(A, f.store.id, 10);
    }
    expect(f.remote.calls('token') - before).toBe(1);
    for (const id of ids) expect(await f.found(id)).toMatchObject({ state: 'importado' });
  });

  it('entrega repetida com o mesmo identificador grava um aviso só, mesmo ao mesmo tempo', async () => {
    const f = await fixture(A, 'shopify');
    const id = f.place();
    const deliveryId = randomUUID();
    const answers = await Promise.all(Array.from({ length: 6 }, () => f.intake.receive(A, f.store.id, { resource: 'pedido', externalId: id, externalStoreId: f.remote.storeId, deliveryId, authenticity: 'assinatura' })));
    expect(answers.filter((answer) => answer.recorded)).toHaveLength(1);
    expect(await count(A, "public.marketplace_order_events WHERE delivery_id = $1 AND kind = 'aviso'", [deliveryId])).toBe(1);
  });

  it('empresa B não lê nem grava; o app não apaga, não muda identidade nem troca a venda do pedido', async () => {
    const f = await fixture(A);
    const id = f.place();
    await f.signal(id);
    clock += 6_000;
    await f.intake.processPending(A, f.store.id, 10);
    const { id: orderId } = (await f.found(id))!;
    // O aviso acha a empresa sem sessão; loja nunca ligada não existe para ele.
    const draft = await f.intake.configureStore(A, { marketplace: 'shopify', externalStoreId: 'nunca-ligada', connectionId: randomUUID(), displayName: 'Rascunho', locationId: null, payoutTermDays: 30 }, 'dona');
    expect(await runtime().repository.storeScope(f.store.id)).toEqual({ tenantId: A.tenantId, companyId: A.companyId });
    expect(await runtime().repository.storeScope(draft.id)).toBeNull();
    expect(await f.intake.detail(B, orderId)).toBeNull();
    expect((await f.intake.list(B, { limit: 50 })).items).toEqual([]);
    await expect(f.intake.retry(B, orderId, 'outra')).rejects.toMatchObject({ code: 'MARKETPLACE_ORDER_NOT_FOUND', statusCode: 404 });
    const app = new Client({ connectionString: appUrl });
    await app.connect();
    try {
      const attempt = async (scope: EstoqueScope, text: string, params: unknown[] = []) => {
        await app.query('BEGIN');
        try {
          await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
          return (await app.query(text, params)).rowCount;
        } catch (error) {
          return (error as { code: string }).code;
        } finally {
          await app.query('ROLLBACK');
        }
      };
      await databases[0]!.withTenantScope(A, (tx) => runtime().repository.saveCursor(tx, A, f.store.id, { cursor: null, since: null, roundStartedAt: null, nextRunAt: now(), attempts: 0 }, now()));
      for (const table of TABLES) {
        // Há o que vazar em cada tabela.
        expect(await attempt(A, `SELECT 1 FROM public.${table}`), table).toBeGreaterThan(0);
        expect(await attempt(B, `SELECT 1 FROM public.${table}`), table).toBe(0);
        expect(await attempt(A, `DELETE FROM public.${table}`), table).toBe('42501');
      }
      expect(await attempt(B, "UPDATE public.marketplace_orders SET state = 'recebido'")).toBe(0);
      expect(await attempt(A, "UPDATE public.marketplace_orders SET external_id = 'x'")).toBe('42501');
      expect(await attempt(A, "UPDATE public.marketplace_order_events SET code = 'x'")).toBe('42501');
      expect(await attempt(A, "UPDATE public.marketplace_orders SET informed_payers = '[]'")).toBe('23514');
      // Uma venda qualquer passaria pelas outras travas (nulo, não): quem recusa é o gatilho.
      expect(await attempt(A, 'UPDATE public.marketplace_orders SET sales_document_id = gen_random_uuid()')).toBe('23514');
      expect(await attempt(A, 'UPDATE public.marketplace_orders SET processed_seq = processed_seq - 1')).toBe('23514');
      expect(await attempt(B, `INSERT INTO public.marketplace_sync_cursors (tenant_id, company_id, store_id, next_run_at) VALUES ('${A.tenantId}', '${A.companyId}', '${f.store.id}', now())`)).toBe('42501');
      // Nem na própria empresa a loja da outra serve de referência.
      expect(await attempt(B, `INSERT INTO public.marketplace_sync_cursors (tenant_id, company_id, store_id, next_run_at) VALUES ('${B.tenantId}', '${B.companyId}', '${f.store.id}', now())`)).toBe('23503');
      expect(await attempt(A, "UPDATE public.marketplace_stores SET location_id = NULL WHERE status = 'ativa'")).toBe('23514');
    } finally {
      await app.end();
    }
  });

  it('up → down → up; e o down recusa quando há loja, pedido ou venda da loja', async () => {
    const shape = async () => JSON.stringify((await admin.query(`SELECT c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod) AS t, a.attnotnull FROM pg_catalog.pg_attribute AS a JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid
      WHERE c.relname LIKE 'marketplace\\_%' AND c.relkind = 'r' AND a.attnum > 0 ORDER BY 1, 2`)).rows) + JSON.stringify((await admin.query(`SELECT conname, pg_catalog.pg_get_constraintdef(oid) AS d FROM pg_catalog.pg_constraint
      WHERE conname LIKE 'marketplace\\_%' OR conname = 'sales_documents_origin_check' ORDER BY 1`)).rows);
    const before = await shape();
    await admin.query('BEGIN');
    await admin.query(downSql);
    expect((await admin.query("SELECT to_regclass('public.marketplace_orders') AS t")).rows).toEqual([{ t: null }]);
    await admin.query(upSql);
    await admin.query(originSql);
    expect(await shape()).toBe(before);
    await admin.query('ROLLBACK');
    await fixture(A);
    await admin.query('BEGIN');
    await expect(admin.query(downSql)).rejects.toThrow(/DZ23_F7_LOJAS_DOWN_COM_DADOS/u);
    await admin.query('ROLLBACK');
  });
});
