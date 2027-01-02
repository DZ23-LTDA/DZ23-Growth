import { randomBytes, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { postgresCatalogBackend, CatalogService } from '../api/src/catalog/catalog.service.js';
import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { StaticChannelResolver } from '../api/src/dunning/channels/simulated.channels.js';
import { DEFAULT_POLICY_STEPS, DrizzleDunningRepository } from '../api/src/dunning/dunning.repository.js';
import { DunningService } from '../api/src/dunning/dunning.service.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { RecurrencesService, postgresRecurrencesBackend } from '../api/src/finance/recurrences/recurrences.service.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PaymentBatchesService, createBatchPartnerResolver, postgresPaymentBatchesBackend } from '../api/src/payments/batches/index.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { PricingApiService, postgresPricingApiBackend } from '../api/src/pricing/pricing-api.service.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { DrizzleQuoteShareLinks } from '../api/src/sales/quote-share.repository.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { businessToday } from '../shared/src/finance.js';
import { awayFromMidnight } from './helpers/away-from-midnight.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { cleanupTenant } from './helpers/f6-risco-limpeza.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ownerAccess } from './helpers/payment-batches-fixtures.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

await awayFromMidnight();

/*
 * FIX-REV-E no Postgres real (como dz23_app, com RLS): a tela aberta há tempo não salva por cima do que mudou no meio, em orçamento,
 * cadastro de item, tabela de preços, recorrência, régua de cobrança e alçadas. A corrida é de verdade: duas pessoas com a MESMA versão
 * esperam a trava da linha; só uma grava. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const ANA = 'user-ana-SINTETICO';
const BIA = 'user-bia-SINTETICO';
const NOW = new Date('2026-12-07T15:00:00.000Z');

describeWithDatabase('FIX-REV-E: a tela velha não salva por cima (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let scope: EstoqueScope;
  let party: string;
  const events: AuditEvent[] = [];

  const audit = async (event: AuditEvent) => { events.push(event); };
  const nothing = async () => undefined;

  beforeAll(async () => {
    await admin.connect();
    const created = await createTenantWithCompanies(admin, 'rev-e', 1);
    scope = created.scopes[0]!;
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    await adminCompanyScope(admin, scope);
    party = randomUUID();
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente da tela velha SINTETICO', $4, $4, $4)`, [party, scope.tenantId, scope.companyId, ANA],
    );
  }, 60_000);

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    if (scope?.tenantId) {
      await cleanupTenant(admin, scope.tenantId, [scope.companyId], ['sales_receivable_links', 'fin_ledger_entries', 'fin_settlements', 'fin_renegotiation_items', 'fin_installments', 'fin_allocations',
        'fin_documents', 'fin_renegotiations', 'quote_share_email_sends', 'quote_share_links', 'price_list_items', 'price_lists',
        'fin_dunning_messages', 'fin_dunning_dispatches', 'fin_dunning_steps', 'fin_dunning_policies', 'fin_approval_policies', 'fin_recurrence_runs', 'fin_recurrences']);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [scope.tenantId]);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** Espera `count` sessões paradas numa trava deste banco. */
  async function untilWaiting(count: number): Promise<void> {
    const waiting = async () => {
      await admin.query('SELECT pg_stat_clear_snapshot()');
      return Number((await admin.query<{ n: string }>(
        'SELECT count(DISTINCT l.pid) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.datname = current_database() AND NOT l.granted')).rows[0]!.n);
    };
    for (let tries = 0; tries < 160 && await waiting() < count; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(await waiting()).toBe(count);
  }

  /** Corrida forçada: o teste segura a trava, as duas gravações chegam nela com a mesma versão e só então a trava solta. */
  async function race(lock: { text: string; values: unknown[] }, saves: ReadonlyArray<() => Promise<unknown>>, code: string): Promise<number> {
    await admin.query('BEGIN');
    let results: PromiseSettledResult<unknown>[];
    try {
      await admin.query(lock.text, lock.values);
      const running = Promise.allSettled(saves.map((save) => save()));
      await untilWaiting(saves.length);
      await admin.query('COMMIT');
      results = await running;
    } catch (error) {
      await admin.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    const lost = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(lost).toHaveLength(saves.length - 1);
    for (const { reason } of lost) expect(reason).toMatchObject({ code, details: { changedBy: 'outra_pessoa' } });
    return results.findIndex((result) => result.status === 'fulfilled');
  }

  /* ------------------------------------------------ 1. orçamento, pedido e venda ------------------------------------------------ */

  const sales = () => {
    const receivables = createLedgerReceivablesAdapter(database);
    return new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database),
      lookups: postgresSalesLookups(database),
      receivables,
      commissions: new CommissionsService(drizzleCommissionStore(database), { receivables }),
      inventory: new NoopInventoryPort<DatabaseTransaction>(),
    });
  };
  const seller = (actorId: string) => ({ scope, actorId, canApprove: true, audit, authorize: () => undefined });
  const line = (itemId: string, unitPriceCents: number) => ({ items: [{ itemId, description: 'Serviço SINTETICO', quantity: '1', unitPriceCents }] });
  async function quote(status: 'rascunho' | 'enviado' | 'aprovado', kind: 'orcamento' | 'pedido' = 'orcamento') {
    const item = await createCatalogProduct(admin, scope, { name: 'Item do orçamento', salePrice: '100.00' });
    const service = sales();
    const doc = await service.create(seller(ANA), { kind, idempotencyKey: randomUUID(), partyId: party, ...line(item, 10_000) });
    if (status !== 'rascunho') await service.setQuoteStatus(seller(ANA), doc.id, 'enviado');
    if (status === 'aprovado') await service.setQuoteStatus(seller(ANA), doc.id, 'aprovado', 'Aprovado pelo cliente');
    return { service, item, seen: (await service.get(scope, doc.id))! };
  }
  const saleRow = async (id: string) => (await admin.query<{ total: string; status: string }>(
    'SELECT total::text AS total, status FROM public.sales_documents WHERE id = $1', [id])).rows[0]!;

  it('orçamento: a tela velha não devolve o preço antigo; diz o valor de agora e quem mudou', async () => {
    const { service, item, seen } = await quote('enviado');
    await service.update(seller(BIA), seen.id, { ...line(item, 12_000), version: seen.version });
    await expect(service.update(seller(ANA), seen.id, { ...line(item, 10_000), version: seen.version })).rejects.toMatchObject({
      code: 'SALES_DOCUMENT_CHANGED', statusCode: 409, details: { changedBy: 'outra_pessoa', current: { status: 'enviado', totalCents: 12_000 } },
    });
    await expect(service.update(seller(ANA), seen.id, line(item, 10_000))).rejects.toMatchObject({ code: 'SALES_VERSION_REQUIRED', statusCode: 400 });
    expect(await saleRow(seen.id)).toEqual({ total: '120.00', status: 'enviado' });
  }, 60_000);

  it('orçamento: duas pessoas salvam ao mesmo tempo com a mesma versão; só uma grava', async () => {
    const { service, item, seen } = await quote('enviado');
    const winner = await race({ text: 'SELECT 1 FROM public.sales_documents WHERE id = $1 FOR UPDATE', values: [seen.id] }, [
      () => service.update(seller(ANA), seen.id, { ...line(item, 11_000), version: seen.version }),
      () => service.update(seller(BIA), seen.id, { ...line(item, 13_000), version: seen.version }),
    ], 'SALES_DOCUMENT_CHANGED');
    expect((await saleRow(seen.id)).total).toBe(winner === 0 ? '110.00' : '130.00');
  }, 60_000);

  it('orçamento aprovado: mudar o valor derruba a aprovação e o link do cliente; mudar a observação, não', async () => {
    const { service, item, seen } = await quote('aprovado');
    await database.withTenantScope(scope, (tx) => new DrizzleQuoteShareLinks(database).insert(tx, scope, {
      id: randomUUID(), documentId: seen.id, tokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + 86_400_000), actorId: ANA, at: new Date(),
    }));
    const noted = await service.update(seller(BIA), seen.id, { notes: 'Entregar pela manhã SINTETICO', version: seen.version });
    expect(noted.status).toBe('aprovado');
    events.length = 0;
    const changed = await service.update(seller(BIA), seen.id, { ...line(item, 15_000), version: noted.version });
    expect(changed).toMatchObject({ status: 'enviado', totals: { totalCents: 15_000 } });
    expect(await saleRow(seen.id)).toEqual({ total: '150.00', status: 'enviado' });
    expect((await admin.query('SELECT 1 FROM public.quote_share_links WHERE document_id = $1 AND revoked_at IS NULL', [seen.id])).rows).toHaveLength(0);
    expect(events.find((event) => event.action === 'sales.quote.reopen')).toMatchObject({
      before: { status: 'aprovado', totalCents: 10_000 }, after: { status: 'enviado', totalCents: 15_000, revokedLinks: 1 },
    });
  }, 60_000);

  it('converter ou faturar a partir de uma tela velha: 409, nenhuma venda nasce com o valor que a pessoa não viu', async () => {
    const approved = await quote('aprovado');
    await approved.service.update(seller(BIA), approved.seen.id, { notes: 'mudou SINTETICO' });
    await expect(approved.service.convert(seller(ANA), approved.seen.id, { to: 'venda', idempotencyKey: randomUUID(), version: approved.seen.version }))
      .rejects.toMatchObject({ code: 'SALES_DOCUMENT_CHANGED', statusCode: 409 });
    const order = await quote('rascunho', 'pedido');
    await order.service.update(seller(BIA), order.seen.id, { ...line(order.item, 20_000), version: order.seen.version });
    await expect(order.service.invoiceOrder(seller(ANA), order.seen.id, { idempotencyKey: randomUUID(), version: order.seen.version }))
      .rejects.toMatchObject({ code: 'SALES_DOCUMENT_CHANGED', details: { current: { totalCents: 20_000 } } });
    expect((await admin.query("SELECT 1 FROM public.sales_documents WHERE source_document_id = ANY($1::uuid[])", [[approved.seen.id, order.seen.id]])).rows).toHaveLength(0);
  }, 60_000);

  /* ------------------------------------------------------ 2. cadastro de item ------------------------------------------------------ */

  const catalog = () => new CatalogService<DatabaseTransaction>({
    backend: postgresCatalogBackend(database),
    fiscal: { hasTable: async () => false, lookup: async () => { throw new Error('fora do teste'); } },
    tokenSecret: 'segredo-de-teste-SINTETICO-com-tamanho-suficiente',
  });
  const stock = (actorId: string) => ({ scope, actorId, audit: nothing });
  const itemRow = async (id: string) => (await admin.query<{ price: string; cost: string | null; name: string }>(
    'SELECT sale_price::text AS price, cost_price::text AS cost, name FROM public.catalog_items WHERE id = $1', [id])).rows[0]!;

  it('item: depois do reajuste em massa, a tela velha não devolve o preço; só a descrição passa', async () => {
    const id = await createCatalogProduct(admin, scope, { name: 'Item reajustado', salePrice: '100.00', costPrice: '40.00' });
    const service = catalog();
    const seen = await service.get(scope, id);
    const preview = await service.previewPriceAdjustment({ scope, actorId: BIA }, { filter: { itemIds: [id] }, mode: 'percentual', value: 1_000, rounding: 'nenhum' });
    expect(await service.applyPriceAdjustment(stock(BIA), { previewToken: preview.previewToken, idempotencyKey: randomUUID() })).toEqual({ updated: 1 });
    await expect(service.update(stock(ANA), id, { salePriceCents: 10_000, version: seen.version })).rejects.toMatchObject({
      code: 'CATALOG_ITEM_CHANGED', statusCode: 409, details: { changedBy: 'outra_pessoa', current: { salePriceCents: 11_000 } },
    });
    await expect(service.update(stock(ANA), id, { costPriceCents: 4_000 })).rejects.toMatchObject({ code: 'CATALOG_VERSION_REQUIRED', statusCode: 400 });
    await service.update(stock(ANA), id, { description: 'Só a descrição SINTETICO' });
    expect(await itemRow(id)).toMatchObject({ price: '110.00', cost: '40.00' });
  }, 60_000);

  it('item: duas pessoas mudam preço e custo ao mesmo tempo com a mesma versão; só uma grava', async () => {
    const id = await createCatalogProduct(admin, scope, { name: 'Item disputado', salePrice: '100.00', costPrice: '40.00' });
    const service = catalog();
    const { version } = await service.get(scope, id);
    const winner = await race({ text: 'SELECT 1 FROM public.catalog_items WHERE id = $1 FOR UPDATE', values: [id] }, [
      () => service.update(stock(ANA), id, { salePriceCents: 12_000, version }),
      () => service.update(stock(BIA), id, { costPriceCents: 5_000, version }),
    ], 'CATALOG_ITEM_CHANGED');
    expect(await itemRow(id)).toMatchObject(winner === 0 ? { price: '120.00', cost: '40.00' } : { price: '100.00', cost: '50.00' });
  }, 60_000);

  /* ------------------------------------------------------ 3. tabela de preços ------------------------------------------------------ */

  const pricing = () => new PricingApiService(postgresPricingApiBackend(database));
  const manager = (actorId: string) => ({ scope, actorId, audit: nothing });
  async function priceList() {
    const [first, second] = [await createCatalogProduct(admin, scope, { name: 'Item A da tabela' }), await createCatalogProduct(admin, scope, { name: 'Item B da tabela' })];
    const service = pricing();
    const { priceList: list } = await service.createPriceList(manager(ANA), randomUUID(),
      { name: `Atacado ${randomUUID()} SINTETICO`, kind: 'fixa', appliesTo: 'todos', active: true, items: [{ itemId: first!, priceCents: 900 }] });
    return { service, first: first!, second: second!, seen: await service.getPriceList(scope, list.id) };
  }
  const listPrices = async (id: string) => (await admin.query<{ price: string }>(
    'SELECT price::text AS price FROM public.price_list_items WHERE price_list_id = $1 ORDER BY price_list_items.price', [id])).rows.map((row) => row.price);

  it('tabela de preços: a segunda pessoa não apaga os preços da primeira', async () => {
    const { service, first, second, seen } = await priceList();
    const saved = await service.replacePriceListItems(manager(BIA), seen.id, [{ itemId: first, priceCents: 900 }, { itemId: second, priceCents: 1_500 }], seen.version);
    await expect(service.replacePriceListItems(manager(ANA), seen.id, [{ itemId: first, priceCents: 800 }], seen.version)).rejects.toMatchObject({
      code: 'PRICE_LIST_CHANGED', statusCode: 409, details: { changedBy: 'outra_pessoa', current: { itemCount: 2 } },
    });
    await expect(service.replacePriceListItems(manager(ANA), seen.id, [{ itemId: first, priceCents: 800 }])).rejects.toMatchObject({ code: 'PRICE_LIST_VERSION_REQUIRED', statusCode: 400 });
    await expect(service.updatePriceList(manager(ANA), seen.id, { active: false, version: seen.version })).rejects.toMatchObject({ code: 'PRICE_LIST_CHANGED' });
    expect(await listPrices(seen.id)).toEqual(['9.00', '15.00']);
    // A tela salva o cabeçalho e depois os itens: a versão devolvida pela primeira gravação vale para a segunda.
    const renamed = await service.updatePriceList(manager(BIA), seen.id, { validTo: '2027-12-31', version: saved.version });
    await service.replacePriceListItems(manager(BIA), seen.id, [{ itemId: second, priceCents: 1_600 }], renamed.version);
    expect(await listPrices(seen.id)).toEqual(['16.00']);
  }, 60_000);

  it('tabela de preços: duas pessoas trocam os preços ao mesmo tempo com a mesma versão; só uma grava', async () => {
    const { service, first, second, seen } = await priceList();
    const winner = await race({ text: 'SELECT 1 FROM public.price_lists WHERE id = $1 FOR UPDATE', values: [seen.id] }, [
      () => service.replacePriceListItems(manager(ANA), seen.id, [{ itemId: first, priceCents: 700 }], seen.version),
      () => service.replacePriceListItems(manager(BIA), seen.id, [{ itemId: second, priceCents: 1_700 }], seen.version),
    ], 'PRICE_LIST_CHANGED');
    expect(await listPrices(seen.id)).toEqual(winner === 0 ? ['7.00'] : ['17.00']);
  }, 60_000);

  /* ------------------------------------------------------ 4. recorrência ------------------------------------------------------ */

  const recurrences = () => new RecurrencesService({ backend: postgresRecurrencesBackend(database), now: () => NOW });
  const finance = (actorId: string) => ({ scope, actorId, access: ownerAccess, audit: nothing });
  const template = (amountCents: number) => ({ allocations: [{ categoryId: defaultCategoryId(scope, 'aluguel'), amountCents }], expectedBankAccountId: defaultBankAccountId(scope) });
  const createRecurrence = async (service: RecurrencesService<DatabaseTransaction>) => (await service.create(finance(ANA), {
    idempotencyKey: randomUUID(), direction: 'pagar', description: 'Aluguel SINTETICO', frequency: 'mensal', dayOfMonth: 28, startDate: '2027-01-28',
    end: { mode: 'sem_fim' }, template: template(250_000),
  })).recurrence;
  const recurrenceAmount = async (id: string) => Number((await admin.query<{ cents: string }>(
    "SELECT template #>> '{allocations,0,amountCents}' AS cents FROM public.fin_recurrences WHERE id = $1", [id])).rows[0]!.cents);

  it('recorrência: a tela velha não devolve o valor antigo e duas gravações juntas não se apagam', async () => {
    const service = recurrences();
    const seen = await createRecurrence(service);
    await service.update(finance(BIA), seen.id, { template: template(300_000), version: seen.version });
    await expect(service.update(finance(ANA), seen.id, { template: template(250_000), version: seen.version })).rejects.toMatchObject({
      code: 'RECURRENCE_CHANGED', details: { changedBy: 'outra_pessoa', current: { amountCents: 300_000 } },
    });
    await expect(service.update(finance(ANA), seen.id, { template: template(250_000) })).rejects.toMatchObject({ code: 'RECURRENCE_VERSION_REQUIRED' });
    expect(await recurrenceAmount(seen.id)).toBe(300_000);
    const other = await createRecurrence(service);
    const winner = await race({ text: 'SELECT 1 FROM public.fin_recurrences WHERE id = $1 FOR UPDATE', values: [other.id] }, [
      () => service.update(finance(ANA), other.id, { template: template(260_000), version: other.version }),
      () => service.update(finance(BIA), other.id, { template: template(270_000), version: other.version }),
    ], 'RECURRENCE_CHANGED');
    expect(await recurrenceAmount(other.id)).toBe(winner === 0 ? 260_000 : 270_000);
  }, 60_000);

  /* ------------------------------------------------------ 5. régua e alçadas ------------------------------------------------------ */

  const dunning = () => new DunningService<DatabaseTransaction>({
    backend: { repository: new DrizzleDunningRepository(database), transaction: (s, work) => database.withTenantScope(s, work) },
    channels: new StaticChannelResolver({}),
    tokenSecret: 'segredo-de-teste-SINTETICO-com-tamanho-suficiente',
    publicBaseUrl: 'https://app.exemplo.test',
    systemAudit: nothing,
    now: () => NOW,
  });
  const collector = (actorId: string) => ({ actorId, audit: nothing, authorizeInstallment: () => undefined, authorizeParty: () => undefined });
  const steps = (offsets: readonly number[]) => DEFAULT_POLICY_STEPS.filter((step) => offsets.includes(step.offsetDays))
    .map(({ offsetDays, channels, templateKey, attachCharge }) => ({ offsetDays, channels, templateKey, attachCharge }));
  const activeSteps = async () => (await admin.query<{ day: number }>(
    'SELECT s.offset_days AS day FROM public.fin_dunning_steps s WHERE s.company_id = $1 AND s.removed_at IS NULL ORDER BY 1', [scope.companyId])).rows.map((row) => Number(row.day));

  it('régua: quem abriu antes não desfaz os passos da outra pessoa, nem ao mesmo tempo', async () => {
    const service = dunning();
    const all = DEFAULT_POLICY_STEPS.map((step) => step.offsetDays).sort((a, b) => a - b);
    const seen = await service.getPolicy(collector(ANA), scope);
    // Só os passos mudam: a versão da régua anda do mesmo jeito.
    const saved = await service.updatePolicy(collector(BIA), scope, { steps: steps(all.slice(0, 3)), version: seen.version });
    expect(saved.version).not.toBe(seen.version);
    await expect(service.updatePolicy(collector(ANA), scope, { steps: steps(all), version: seen.version })).rejects.toMatchObject({
      code: 'DUNNING_POLICY_CHANGED', details: { changedBy: 'outra_pessoa', current: { stepCount: 3 } },
    });
    expect(await activeSteps()).toEqual(all.slice(0, 3));
    const winner = await race({ text: 'SELECT 1 FROM public.fin_dunning_policies WHERE company_id = $1 FOR UPDATE', values: [scope.companyId] }, [
      () => service.updatePolicy(collector(ANA), scope, { steps: steps(all.slice(0, 1)), version: saved.version }),
      () => service.updatePolicy(collector(BIA), scope, { steps: steps(all.slice(0, 2)), version: saved.version }),
    ], 'DUNNING_POLICY_CHANGED');
    expect(await activeSteps()).toEqual(all.slice(0, winner === 0 ? 1 : 2));
  }, 60_000);

  const batches = () => new PaymentBatchesService<DatabaseTransaction>({
    backend: postgresPaymentBatchesBackend(database),
    partner: createBatchPartnerResolver({ env: { PAYMENT_BOLETO_PROVIDER: 'none', PAYMENT_BATCH_PROVIDER: 'none' }, connections: NO_PAYMENT_CONNECTIONS }),
    systemAudit: nothing,
    now: () => NOW,
  });
  const single = (requiredApprovals: number) => [{ minCents: 0, maxCents: null, requiredApprovals }];
  const approvals = async () => (await admin.query<{ n: number }>(
    'SELECT required_approvals AS n FROM public.fin_approval_policies WHERE company_id = $1 AND active', [scope.companyId])).rows.map((row) => Number(row.n));

  it('alçadas: nem na primeira gravação nem depois uma pessoa apaga a alçada da outra', async () => {
    const service = batches();
    const lock = { text: 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', values: [`fin_approval_policies|${scope.tenantId}|${scope.companyId}`] };
    const seen = await service.getPolicies(finance(ANA));
    const first = await race(lock, [
      () => service.putPolicies(finance(ANA), single(1), seen.version),
      () => service.putPolicies(finance(BIA), single(3), seen.version),
    ], 'APPROVAL_POLICY_CHANGED');
    expect(await approvals()).toEqual([first === 0 ? 1 : 3]);
    const now = await service.getPolicies(finance(ANA));
    await service.putPolicies(finance(BIA), single(2), now.version);
    await expect(service.putPolicies(finance(ANA), single(1), now.version)).rejects.toMatchObject({
      code: 'APPROVAL_POLICY_CHANGED', details: { changedBy: 'outra_pessoa', current: { policies: [{ minCents: 0, maxCents: null, requiredApprovals: 2 }] } },
    });
    expect(await approvals()).toEqual([2]);
  }, 60_000);

  /* ------------------------------------------------------ 6. renegociação ------------------------------------------------------ */

  it('renegociação (não tinha o defeito): a tela aberta antes de uma baixa parcial não traz de volta o valor já pago', async () => {
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: nothing }));
    const actor: FinanceActor = { actorId: ANA, access: 'system', via: 'api' };
    const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
    const day = businessToday(new Date(), 'America/Sao_Paulo');
    const doc = await inTx((tx) => ledger.createDocument(tx, actor, scope, {
      direction: 'receber', partyId: party, description: 'Título SINTETICO', competenceDate: day, origin: 'manual', ownerId: ANA,
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 10_000 }], installments: [{ dueDate: '2027-03-10', amountCents: 10_000 }], idempotencyKey: randomUUID(),
    }));
    const installmentId = doc.installments[0]!.id;
    await inTx((tx) => ledger.settle(tx, actor, scope, {
      installmentId, paidOn: day, bankAccountId: defaultBankAccountId(scope), method: 'pix', principalCents: 4_000, fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: randomUUID(),
    }));
    const renegotiate = (installments: Parameters<typeof ledger.renegotiate>[3]['installments']) => inTx((tx) => ledger.renegotiate(tx, actor, scope, {
      installmentIds: [installmentId], adjustmentCents: 0, reason: 'Prazo SINTETICO', installments, idempotencyKey: randomUUID(),
    }));
    // A tela velha manda as parcelas com o valor que viu (100,00); o aberto agora é 60,00.
    await expect(renegotiate([{ dueDate: '2027-04-10', amountCents: 10_000 }])).rejects.toMatchObject({ code: 'FINANCE_INSTALLMENT_SUM_MISMATCH' });
    expect((await admin.query('SELECT status, paid_cents::int AS paid FROM public.fin_installments WHERE id = $1', [installmentId])).rows).toEqual([{ status: 'parcial', paid: 4_000 }]);
    expect((await admin.query('SELECT 1 FROM public.fin_renegotiations WHERE company_id = $1', [scope.companyId])).rows).toHaveLength(0);
    // Pela API, com o plano por quantidade, o total sai do que está aberto agora.
    const renewed = await renegotiate({ count: 2, firstDueDate: '2027-04-10', every: 'mes' });
    expect(renewed.installments.map((row) => row.amountCents)).toEqual([3_000, 3_000]);
  }, 60_000);
});
