import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryIntegrationConnectionRepository, IntegrationCredentialCrypto } from '../api/src/integration-connections/index.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { InMemorySalesInventoryReads, SalesInventoryAdapter } from '../api/src/inventory/sales-inventory.adapter.js';
import { grantToCredentialSet } from '../api/src/marketplaces/connection-definitions.js';
import { ItemMappingService } from '../api/src/marketplaces/item-mapping.service.js';
import { MarketplaceError, type MarketplaceProvider } from '../api/src/marketplaces/marketplace.port.js';
import { InMemoryOrdersRepository } from '../api/src/marketplaces/orders/in-memory-orders.repository.js';
import { OrderIntakeService, storeLocationLedger } from '../api/src/marketplaces/orders/order-intake.service.js';
import { ATTENTION_MESSAGES } from '../api/src/marketplaces/orders/order-mapper.js';
import { createStoreConnections } from '../api/src/marketplaces/orders/order-sync.job.js';
import { SimulatorMarketplaceProvider } from '../api/src/marketplaces/providers/simulador/adapter.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';
import { SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { startMarketplacesSimulator, type SimulatedOrderInput } from '../scripts/simuladores/marketplaces-simulador.js';
import { RecordingCommissionsPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { MarketplaceId, MarketplaceOrder } from '../api/src/marketplaces/marketplace.port.js';
import type { SaleFiscalDocumentSummary } from '../api/src/sales/sales.ports.js';
import type { SalesStore } from '../api/src/sales/sales.service.js';

/*
 * F7-B4: pedido da loja → venda, com Vendas e o razão de estoque de verdade em memória e o simulador das lojas em HTTP local. O que
 * depende de trava, índice único e processo está em f7-lojas-pedidos.integration.test.ts (Postgres). O simulador é nosso: passar aqui não
 * prova a API de nenhuma loja. Dados SINTETICOS.
 */
const scope = { tenantId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222' };
const START = Date.parse('2026-12-22T12:00:00.000Z');
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

async function harness(options: { marketplace?: MarketplaceId; timeZone?: string; fiscal?: SaleFiscalDocumentSummary[]; change?: (order: MarketplaceOrder) => MarketplaceOrder } = {}) {
  const marketplace = options.marketplace ?? 'nuvemshop';
  let clock = START;
  const now = () => new Date(clock);
  const simulator = await startMarketplacesSimulator({ now });
  closers.push(() => simulator.close());
  const remote = simulator.store(marketplace);
  const base = new SimulatorMarketplaceProvider({ store: marketplace, baseUrl: simulator.url, timeoutMs: 1_000, allowUnconfirmed: true, now });
  const provider: MarketplaceProvider = options.change
    ? Object.assign(Object.create(base) as MarketplaceProvider, { getOrder: async (...args: Parameters<MarketplaceProvider['getOrder']>) => {
      const found = await base.getOrder(...args);
      return found && options.change!(found);
    } })
    : base;

  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const salesRepository = new InMemorySalesRepository();
  const fiscal = options.fiscal ?? [];
  const memory = inMemorySalesStore(salesRepository, { fiscal: { documentsForSale: async () => fiscal } });
  const stock = new InMemoryStockLedgerRepository();
  const ledger = new StockLedgerService<unknown>(stock, { today: () => '2026-12-22' });
  const store: SalesStore<unknown> = { ...memory, transaction: (target, work) => stock.transaction(() => memory.transaction(target, work)) } as SalesStore<unknown>;
  const receivables = new RecordingReceivablesPort(scope);
  const audits: AuditEvent[] = [];
  const main = await ledger.resolveDefaultSalesLocation(undefined, scope, 'teste', null);
  const storeLocation = { id: randomUUID(), code: 'LOJA' };
  stock.seedLocation(scope, { ...storeLocation, active: true });
  const kits = new Map<string, Array<{ productId: string; factor4: number }>>();
  const sales = (locationId: string) => new SalesService<unknown>({
    store, lookups: { parties, catalog, pricing: new InMemoryPricingRepository() }, receivables, commissions: new RecordingCommissionsPort(),
    inventory: new SalesInventoryAdapter<unknown>({ ledger: storeLocationLedger(ledger, stock, locationId), reads: new InMemorySalesInventoryReads(stock, { scope, kits }) }),
  });

  const orders = new InMemoryOrdersRepository();
  const connections = new InMemoryIntegrationConnectionRepository();
  const crypto = new IntegrationCredentialCrypto({ secret: 'segredo-de-teste-SINTETICO-com-32-bytes', keyId: 'teste' });
  const transaction = <T>(target: typeof scope, work: (tx: unknown) => Promise<T>) => store.transaction(target, work);
  const access = createStoreConnections({ connections, crypto, repository: orders, transaction, provider: () => provider, now });
  const connectionId = randomUUID();
  const credentials = async () => {
    const byCode = base.profile.functions.montar_autorizacao.state !== 'nao_se_aplica';
    return byCode ? base.exchangeAuthorization({ kind: 'codigo', code: remote.authorizationCode(), redirectUri: 'http://127.0.0.1/volta' })
      : { ...remote.staticAccess(), refreshToken: null, expiresAt: null, refreshExpiresAt: null };
  };
  const saveCredential = async () => connections.upsert({
    ...scope, id: connectionId, providerId: marketplace, status: 'connected', lastTestedAt: now(), createdAt: now(), updatedAt: now(),
    credential: crypto.encryptCredentialSet({ ...grantToCredentialSet(await credentials()), ...(marketplace === 'tray' ? { storeAddress: 'https://loja.sintetica.test' } : {}) }, { ...scope, providerId: marketplace, connectionId }),
  });
  await saveCredential();
  const mappings = new ItemMappingService<unknown>({ repository: orders, transaction, catalog, audit: async (event) => { audits.push(event); }, now });
  const intake = new OrderIntakeService<unknown>({
    repository: orders, transaction, provider: () => provider, connections: access, sales, parties, mappings,
    locationActive: async (_tx, target, id) => (await stock.loadLocations(undefined, target, [id])).get(id)?.active === true,
    timeZone: async () => options.timeZone ?? 'America/Sao_Paulo', audit: async (event) => { audits.push(event); }, now,
  });
  const configured = await intake.configureStore(scope, { marketplace, externalStoreId: remote.storeId, connectionId, displayName: 'Loja SINTETICA', locationId: storeLocation.id, payoutTermDays: 30 }, 'dona');
  await intake.activateStore(scope, configured.id, 'dona');

  const product = async (input: { name?: string; stock?: number; type?: 'produto' | 'kit'; format?: 'simples' | 'com_variacao'; component?: string } = {}) => {
    const created = await catalog.transaction((tx) => catalog.create(tx, scope, {
      type: input.type ?? 'produto', format: input.format ?? 'simples', name: input.name ?? 'Caneca SINTETICA', sku: `P-${randomUUID()}`, unit: 'UN', salePriceCents: 4_990,
      ...(input.format === 'com_variacao' ? { variants: [{ attributes: { cor: 'azul' }, sku: `V-${randomUUID()}` }] } : {}),
      ...(input.type === 'kit' ? { kit: { pricing: 'fixo' as const, components: [{ componentItemId: input.component!, quantity: '2', unitPriceCents: 100 }] } } : {}),
    }, 'dona'));
    stock.seedProduct(scope, { productId: created.id, name: created.name, type: input.type ?? 'produto' });
    for (const variant of created.variants) stock.seedProduct(scope, { productId: variant.id, name: created.name, type: 'produto' });
    if (input.type === 'kit') kits.set(created.id, [{ productId: input.component!, factor4: 20_000 }]);
    if (input.stock !== 0) await entry(created.variants[0]?.id ?? created.id, input.stock ?? 10_000);
    return created;
  };
  const entry = (productId: string, qtyMilli: number, locationId: string = storeLocation.id) => stock.transaction((tx) => ledger.post(tx, scope, 'teste', [{
    kind: 'entry', productId, locationId, lotId: null, qtyMilli, valueCents: qtyMilli, origin: { kind: 'teste', id: randomUUID() }, effectKey: `entrada:${randomUUID()}`, reason: 'SINTETICO',
  }]));
  const link = (itemId: string, over: { listingId?: string | null; variationId?: string | null; sku?: string | null; variantId?: string | null } = {}) =>
    mappings.link(scope, configured.id, { listingId: 'A1', variationId: null, sku: null, itemId, variantId: null, ...over }, 'dona');
  const place = (input: SimulatedOrderInput = {}) => remote.addOrder({ items: [{ listingId: 'A1', title: 'Caneca SINTETICA', quantity: 2, unitPriceCents: 4_990 }], shippingCents: 1_500, discountCents: 500, ...input });
  /** Entrega os avisos do simulador como a rota faria e roda a fila depois da janela. */
  const deliver = async () => {
    for (const { rawBody, headers } of remote.deliveries()) await intake.receive(scope, configured.id, base.verifyNotification({ rawBody, headers, secret: remote.credentials.notificationSecret }));
  };
  const run = async (advanceMs = 6_000) => { clock += advanceMs; return intake.processPending(scope, configured.id, 50); };
  const notifyAndRun = async (id: string) => { remote.notify(id); await deliver(); return run(); };
  const find = async (id: string) => (await intake.list(scope, { limit: 100 })).items.find((row) => row.externalId === id);
  const saleList = async () => (await salesRepository.list(scope, { kind: 'venda' })).items;
  const outputs = () => stock.movements(scope).filter((row) => row.kind === 'sale_output');
  const onHand = (productId: string, locationId: string = storeLocation.id) => stock.balanceRows(scope).filter((row) => row.productId === productId && row.locationId === locationId).reduce((sum, row) => sum + row.onHandMilli, 0);
  return {
    remote, base, intake, mappings, orders, connections, access, storeId: configured.id, parties, catalog, stock, receivables, audits, main, storeLocation, fiscal, sales: sales(storeLocation.id), salesRepository,
    product, entry, link, place, deliver, run, notifyAndRun, find, saleList, outputs, onHand, saveCredential, advance: (ms: number) => { clock += ms; }, now,
  };
}

/** Pedido pago, produto ligado e com estoque. */
async function ready(options: Parameters<typeof harness>[0] = {}) {
  const h = await harness(options);
  const caneca = await h.product();
  await h.link(caneca.id);
  return { ...h, caneca };
}

describe('F7-B4: pedido pago vira uma venda', () => {
  it('109,80: uma venda, uma baixa no depósito da loja, um título; repetir não muda nada', async () => {
    const h = await ready();
    const { id } = h.place();
    h.remote.pay(id);
    h.remote.notify(id, { copies: 3 });
    await h.deliver();
    await h.run();
    for (let round = 0; round < 3; round += 1) await h.notifyAndRun(id);
    const [sale, ...others] = await h.saleList();
    expect(others).toEqual([]);
    expect(sale).toMatchObject({ origin: 'marketplace', status: 'confirmada', issueDate: '2026-12-22', freightCents: 1_500, totals: { itemsCents: 9_980, discountCents: 500, totalCents: 10_980 } });
    expect(h.outputs().map((row) => [row.productId, row.locationId, row.qtyMilli])).toEqual([[h.caneca.id, h.storeLocation.id, -2_000]]);
    expect(h.onHand(h.caneca.id)).toBe(8_000);
    expect(h.receivables.creates()).toBe(1);
    expect(await h.receivables.statusForSale(scope, sale!.id)).toMatchObject([{ amountCents: 10_980, dueDate: '2027-01-21' }]);
    expect(await h.find(id)).toMatchObject({ state: 'importado', salesDocumentId: sale!.id, marketplace: 'nuvemshop', attentionCode: null });
  });

  it('avisos repetidos na janela viram uma consulta; um aviso no meio da consulta faz consultar de novo', async () => {
    const h = await ready();
    const { id } = h.place();
    h.remote.pay(id);
    h.remote.notify(id, { copies: 5 });
    await h.deliver();
    await h.run();
    expect(h.remote.calls('pedido')).toBe(1);
    // O mesmo corpo de antes: mudança de verdade que um resumo do corpo descartaria (R-F7-29).
    h.remote.cancel(id);
    await h.notifyAndRun(id);
    expect(h.remote.calls('pedido')).toBe(2);
    expect(await h.find(id)).toMatchObject({ state: 'cancelado' });
  });

  it('o corpo do aviso não vale nada: mente que pagou e por outro valor, e nada é vendido', async () => {
    const h = await ready();
    const { id } = h.place();
    h.remote.notify(id, { lie: { pagamento: 'pago', situacao: 'concluido', total: '0.01' } });
    await h.deliver();
    await h.run();
    expect(await h.saleList()).toEqual([]);
    expect(await h.find(id)).toMatchObject({ state: 'aguardando_pagamento', totalCents: 10_980 });
  });

  it('dia da venda é o dia da empresa: 02:30Z ainda é o dia anterior em São Paulo e em Manaus', async () => {
    const h = await ready();
    h.advance(14.5 * 3_600_000); // 2026-12-23T02:30Z
    const { id } = h.place();
    h.remote.pay(id);
    await h.notifyAndRun(id);
    expect((await h.saleList())[0]!.issueDate).toBe('2026-12-22');
    const utc = await ready({ timeZone: 'Europe/London' });
    utc.advance(14.5 * 3_600_000);
    const other = utc.place();
    utc.remote.pay(other.id);
    await utc.notifyAndRun(other.id);
    expect((await utc.saleList())[0]!.issueDate).toBe('2026-12-23');
  });

  it('pedido pago antes de a loja ser ligada não vira venda (já saiu do estoque antes)', async () => {
    const h = await ready();
    const { id } = h.place();
    h.remote.pay(id);
    await h.intake.pauseStore(scope, h.storeId, 'dona');
    const later = await h.orders.storeById(undefined, scope, h.storeId);
    await h.orders.updateStore(undefined, scope, h.storeId, { status: 'ativa', importFrom: new Date(later!.importFrom!.getTime() + 60_000) });
    await h.notifyAndRun(id);
    expect(await h.saleList()).toEqual([]);
    expect(await h.find(id)).toMatchObject({ state: 'descartado', attentionCode: 'ANTERIOR_A_LIGACAO' });
  });
});

describe('F7-B4: situações do pagamento', () => {
  it('em análise espera; aprovado vende', async () => {
    const h = await ready();
    const { id } = h.place();
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ state: 'aguardando_pagamento' });
    h.remote.pay(id);
    await h.notifyAndRun(id);
    expect(await h.saleList()).toHaveLength(1);
  });

  it('cancelado chega antes de pago: termina cancelado, sem venda', async () => {
    const h = await ready();
    const { id } = h.place();
    h.remote.pay(id);
    h.remote.cancel(id);
    await h.notifyAndRun(id);
    expect(await h.saleList()).toEqual([]);
    expect(await h.find(id)).toMatchObject({ state: 'cancelado', salesDocumentId: null });
  });

  it.each(['cancel', 'refund'] as const)('%s depois de pago: cancela a venda, volta o estoque e cancela o título, sem apagar', async (what) => {
    const h = await ready();
    const { id } = h.place();
    h.remote.pay(id);
    await h.notifyAndRun(id);
    h.remote[what](id);
    for (let round = 0; round < 3; round += 1) await h.notifyAndRun(id);
    const [sale] = await h.saleList();
    expect(sale!.status).toBe('cancelada');
    expect(h.onHand(h.caneca.id)).toBe(10_000);
    expect(h.stock.movements(scope).filter((row) => row.kind === 'sale_reversal')).toHaveLength(1);
    expect((await h.receivables.statusForSale(scope, sale!.id))[0]!.status).toBe('cancelada');
    expect(await h.find(id)).toMatchObject({ state: 'cancelado', salesDocumentId: sale!.id });
  });

  it('cancelado depois do envio: a mercadoria não voltou, então nada é estornado sozinho', async () => {
    const h = await ready();
    const { id } = h.place();
    h.remote.pay(id);
    await h.notifyAndRun(id);
    h.remote.change(id, { shippingStatus: 'enviado' });
    h.remote.cancel(id);
    await h.notifyAndRun(id);
    expect((await h.saleList())[0]!.status).toBe('confirmada');
    expect(h.onHand(h.caneca.id)).toBe(8_000);
    expect(await h.find(id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'CANCELADO_DEPOIS_DO_ENVIO' });
  });

  it('cancelado com nota viva ou com recebimento: atenção, venda inteira', async () => {
    const h = await ready();
    const first = h.place();
    const second = h.place();
    for (const { id } of [first, second]) { h.remote.pay(id); await h.notifyAndRun(id); }
    h.fiscal.push({ id: 'n', type: 'nfe', status: 'autorizada', live: true, number: '1', series: '1', attempt: 1, createdAt: '' });
    h.remote.cancel(first.id);
    await h.notifyAndRun(first.id);
    expect(await h.find(first.id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'CANCELADO_COM_NOTA' });
    h.fiscal.length = 0;
    h.receivables.markPaid((await h.find(second.id))!.salesDocumentId!, 1);
    h.remote.cancel(second.id);
    await h.notifyAndRun(second.id);
    expect(await h.find(second.id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'CANCELADO_COM_RECEBIMENTO' });
    expect((await h.saleList()).map((sale) => sale.status)).toEqual(['confirmada', 'confirmada']);
    // A nota foi cancelada pela pessoa: tentar de novo cancela a venda.
    await h.intake.retry(scope, (await h.find(first.id))!.id, 'dona');
    await h.run();
    expect(await h.find(first.id)).toMatchObject({ state: 'cancelado', attentionCode: null });
  });

  it('contestado, estorno parcial e situação desconhecida: atenção, sem mexer na venda; resolvido não volta sozinho', async () => {
    let status: MarketplaceOrder['paymentStatus'] = 'pago';
    const h = await ready({ change: (order) => ({ ...order, paymentStatus: status }) });
    const { id } = h.place();
    await h.notifyAndRun(id);
    for (const [next, code] of [['contestado', 'PAGAMENTO_CONTESTADO'], ['parcialmente_estornado', 'ESTORNO_PARCIAL']] as const) {
      status = next;
      await h.notifyAndRun(id);
      expect(await h.find(id)).toMatchObject({ state: 'precisa_atencao', attentionCode: code });
    }
    expect((await h.saleList())[0]!.status).toBe('confirmada');
    await h.intake.resolve(scope, (await h.find(id))!.id, { note: 'Combinado com o comprador SINTETICO' }, 'dona');
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ state: 'importado', attentionCode: null });
    status = 'contestado';
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ attentionCode: 'PAGAMENTO_CONTESTADO' });
    status = 'desconhecido';
    const other = h.place();
    await h.notifyAndRun(other.id);
    expect(await h.find(other.id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'SITUACAO_DESCONHECIDA', salesDocumentId: null });
  });

  it('pedido mudou depois da venda, ou a venda foi cancelada aqui: aparece, e não nasce segunda venda', async () => {
    const h = await ready();
    const { id } = h.place();
    h.remote.pay(id);
    await h.notifyAndRun(id);
    h.remote.change(id, { shippingCents: 900 });
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'PEDIDO_MUDOU_DEPOIS_DA_VENDA' });
    h.remote.change(id, { shippingCents: 1_500 });
    const sale = (await h.saleList())[0]!;
    await h.sales.cancel({ scope, actorId: 'dona', canApprove: true, audit: async () => undefined, authorize: () => undefined }, sale.id, { reason: 'SINTETICO' });
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'VENDA_CANCELADA_AQUI' });
    expect(await h.saleList()).toHaveLength(1);
  });
});

describe('F7-B4: valor e item', () => {
  it('total que não fecha vai para atenção sem gravar nada', async () => {
    const h = await ready();
    const { id } = h.place();
    h.remote.pay(id);
    h.remote.corruptTotal('109.81');
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'VALOR_NAO_FECHA' });
    expect(await h.saleList()).toEqual([]);
    expect(h.outputs()).toEqual([]);
    expect((await h.parties.list(scope, { page: 1, pageSize: 10 })).total).toBe(0);
  });

  it('desconto bancado pela loja: a venda sai pelo valor cheio do vendedor', async () => {
    const h = await ready();
    const { id } = h.place({ discountCents: 1_500, amounts: { storeDiscountCents: 1_000, feeCents: 1_297 } });
    h.remote.pay(id);
    await h.notifyAndRun(id);
    expect((await h.saleList())[0]!.totals.totalCents).toBe(10_980);
  });

  it('item sem correspondência: a pessoa liga uma vez e todos os pedidos parados andam', async () => {
    const h = await harness();
    const caneca = await h.product();
    const ids = [h.place().id, h.place().id];
    for (const id of ids) { h.remote.pay(id); await h.notifyAndRun(id); }
    for (const id of ids) expect(await h.find(id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'ITEM_SEM_LIGACAO', attentionDetail: { itens: [{ chave: 'anuncio:A1|' }] } });
    expect((await h.catalog.list(scope, { page: 1, pageSize: 10 })).total).toBe(1);
    await h.link(caneca.id);
    await h.run();
    expect(await h.saleList()).toHaveLength(2);
    const third = h.place();
    h.remote.pay(third.id);
    await h.notifyAndRun(third.id);
    expect(await h.find(third.id)).toMatchObject({ state: 'importado' });
  });

  it('produto arquivado depois de ligado: atenção; reativado e tentado de novo: vende', async () => {
    const h = await ready();
    await h.catalog.transaction((tx) => h.catalog.update(tx, scope, h.caneca.id, { active: false }, 'dona'));
    const { id } = h.place();
    h.remote.pay(id);
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'PRODUTO_INATIVO' });
    await h.catalog.transaction((tx) => h.catalog.update(tx, scope, h.caneca.id, { active: true }, 'dona'));
    await h.intake.retry(scope, (await h.find(id))!.id, 'dona');
    await h.run();
    expect(await h.saleList()).toHaveLength(1);
  });

  it('variação: não liga sem escolher, e baixa a variação escolhida', async () => {
    const h = await harness();
    const camiseta = await h.product({ name: 'Camiseta SINTETICA', format: 'com_variacao' });
    await expect(h.link(camiseta.id, { variationId: 'AZ' })).rejects.toMatchObject({ code: 'MARKETPLACE_MAPPING_VARIANT_REQUIRED' });
    await expect(h.link(camiseta.id, { variationId: 'AZ', variantId: randomUUID() })).rejects.toMatchObject({ code: 'MARKETPLACE_MAPPING_ITEM_NOT_FOUND' });
    await h.link(camiseta.id, { variationId: 'AZ', variantId: camiseta.variants[0]!.id });
    const { id } = h.place({ items: [{ listingId: 'A1', variationId: 'AZ', title: 'Camiseta', quantity: 1, unitPriceCents: 5_000 }] });
    h.remote.pay(id);
    await h.notifyAndRun(id);
    expect(h.outputs().map((row) => row.productId)).toEqual([camiseta.variants[0]!.id]);
  });

  it('kit baixa os componentes', async () => {
    const h = await harness();
    const caneca = await h.product();
    const kit = await h.product({ name: 'Kit SINTETICO', type: 'kit', component: caneca.id, stock: 0 });
    await h.link(kit.id);
    const { id } = h.place();
    h.remote.pay(id);
    await h.notifyAndRun(id);
    expect(h.outputs().map((row) => [row.productId, row.qtyMilli])).toEqual([[caneca.id, -4_000]]);
  });

  it('sem estoque no depósito da loja: atenção, nada gravado, mesmo com saldo em outro depósito; com a entrada, vende', async () => {
    const h = await harness();
    const caneca = await h.product({ stock: 1_999 });
    await h.entry(caneca.id, 50_000, h.main.id);
    await h.link(caneca.id);
    const { id } = h.place();
    h.remote.pay(id);
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'ESTOQUE_INSUFICIENTE' });
    expect(await h.saleList()).toEqual([]);
    expect([h.onHand(caneca.id), h.onHand(caneca.id, h.main.id)]).toEqual([1_999, 50_000]);
    await h.entry(caneca.id, 1);
    await h.intake.retry(scope, (await h.find(id))!.id, 'dona');
    await h.run();
    expect(await h.saleList()).toHaveLength(1);
    expect(h.onHand(caneca.id)).toBe(0);
  });
});

describe('R-F7-50: a loja não disse quem pagou', () => {
  const SILENT = ['sellerDiscountCents', 'storeDiscountCents', 'buyerShippingCents', 'sellerShippingCents', 'storeShippingCents'] as const;
  const ANSWER = { discount: { sellerCents: 100, storeCents: 400 }, shipping: { buyerCents: 1_500, sellerCents: 0, storeCents: 0 } };
  const asked = async (h: Awaited<ReturnType<typeof ready>>, input: SimulatedOrderInput = { unsaid: SILENT }) => {
    const { id } = h.place(input);
    h.remote.pay(id);
    await h.notifyAndRun(id);
    return { id, row: (await h.find(id))! };
  };

  it('não vira venda calada: pergunta em linguagem simples, e a resposta da pessoa cria uma venda só', async () => {
    const h = await ready();
    const { id, row } = await asked(h);
    expect(row).toMatchObject({ state: 'precisa_atencao', attentionCode: 'QUEM_PAGOU_NAO_INFORMADO', attentionDetail: { faltam: ['desconto', 'frete'], descontoCents: 500, freteCents: 1_500 } });
    expect(ATTENTION_MESSAGES.QUEM_PAGOU_NAO_INFORMADO).toContain('Informe quem pagou');
    expect([await h.saleList(), h.outputs(), h.receivables.creates()]).toEqual([[], [], 0]);
    // Tentar de novo não inventa a resposta.
    await h.intake.retry(scope, row.id, 'dona');
    await h.run();
    expect(await h.saleList()).toEqual([]);
    await h.intake.informPayers(scope, row.id, ANSWER, 'dona');
    await expect(h.intake.informPayers(scope, row.id, ANSWER, 'outra')).rejects.toMatchObject({ code: 'MARKETPLACE_ORDER_NOT_WAITING', statusCode: 409 });
    for (let round = 0; round < 3; round += 1) await h.notifyAndRun(id);
    // Do desconto de 5,00 o vendedor bancou 1,00: 99,80 + 15,00 − 1,00.
    expect((await h.saleList()).map((sale) => sale.totals.totalCents)).toEqual([11_380]);
    expect(await h.find(id)).toMatchObject({ state: 'importado', attentionCode: null, informedPayers: { values: ANSWER, by: 'dona' } });
    expect((await h.intake.detail(scope, row.id))!.events.some((event) => event.kind === 'pessoa' && event.code === 'QUEM_PAGOU_INFORMADO' && event.actorId === 'dona')).toBe(true);
    expect(h.audits.filter((event) => event.action === 'marketplace.order.payers')).toHaveLength(1);
  });

  it('resposta que não soma, que falta parte ou que muda o que a loja disse é recusada, sem gravar', async () => {
    const h = await ready();
    const { row } = await asked(h, { unsaid: ['storeDiscountCents', ...SILENT.slice(2)], amounts: { sellerDiscountCents: 100, storeDiscountCents: 400 } });
    const { shipping } = ANSWER;
    for (const bad of [
      {}, { shipping }, { discount: ANSWER.discount }, { ...ANSWER, fee: { paidBy: 'vendedor' as const } }, { shipping, discount: { sellerCents: 100, storeCents: 399 } },
      { shipping, discount: { sellerCents: 101, storeCents: 400 } }, { discount: ANSWER.discount, shipping: { buyerCents: 1_400, sellerCents: 100, storeCents: 0 } },
    ]) await expect(h.intake.informPayers(scope, row.id, bad, 'dona'), JSON.stringify(bad)).rejects.toMatchObject({ code: 'MARKETPLACE_PAYERS_INVALID', statusCode: 422 });
    await h.run();
    expect(await h.find(row.externalId)).toMatchObject({ state: 'precisa_atencao', informedPayers: null });
    await h.intake.informPayers(scope, row.id, ANSWER, 'dona');
    await h.run();
    expect(await h.saleList()).toHaveLength(1);
  });

  it('o pedido mudou depois da resposta: pergunta de novo em vez de usar a resposta velha', async () => {
    const h = await ready();
    const { id, row } = await asked(h);
    await h.intake.informPayers(scope, row.id, ANSWER, 'dona');
    h.remote.change(id, { discountCents: 700 });
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'QUEM_PAGOU_NAO_INFORMADO', attentionDetail: { descontoCents: 700 } });
    expect(await h.saleList()).toEqual([]);
  });

  it('a tarifa apareceu depois da resposta: pergunta só a tarifa e aproveita o resto', async () => {
    const h = await ready();
    const { id, row } = await asked(h);
    await h.intake.informPayers(scope, row.id, ANSWER, 'dona');
    h.remote.change(id, { amounts: { feeCents: 1_297 }, unsaid: [...SILENT, 'feePaidBy'] });
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ attentionCode: 'QUEM_PAGOU_NAO_INFORMADO', attentionDetail: { faltam: ['tarifa'], tarifaCents: 1_297 } });
    await h.intake.informPayers(scope, row.id, { fee: { paidBy: 'vendedor' } }, 'dona');
    await h.run();
    expect((await h.saleList()).map((sale) => sale.totals.totalCents)).toEqual([11_380]);
  });

  it('depois da venda a loja passa a informar: igual à resposta não incomoda; diferente aparece', async () => {
    const h = await ready();
    const { id, row } = await asked(h);
    await h.intake.informPayers(scope, row.id, ANSWER, 'dona');
    await h.run();
    h.remote.change(id, { unsaid: [], amounts: { sellerDiscountCents: 100, storeDiscountCents: 400 } });
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ state: 'importado', attentionCode: null });
    h.remote.change(id, { amounts: { sellerDiscountCents: 500, storeDiscountCents: 0 } });
    await h.notifyAndRun(id);
    expect(await h.find(id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'PEDIDO_MUDOU_DEPOIS_DA_VENDA' });
    expect(await h.saleList()).toHaveLength(1);
  });

  it('sem desconto, frete nem tarifa segue normal; tarifa que a loja não informa vira aviso no pedido', async () => {
    const h = await ready();
    const { id, row } = await asked(h, { shippingCents: 0, discountCents: 0, unsaid: [...SILENT, 'feeCents', 'feePaidBy'] });
    expect(row).toMatchObject({ state: 'importado', notices: ['TARIFA_NAO_INFORMADA'] });
    expect((await h.saleList()).map((sale) => sale.totals.totalCents)).toEqual([9_980]);
    const known = await asked(h, { shippingCents: 0, discountCents: 0 });
    expect(known.row.notices).toEqual([]);
    expect(id).not.toBe(known.id);
  });

  it('pedido que espera outra coisa, ou de outra empresa, não aceita esta resposta', async () => {
    const h = await harness();
    const { id } = h.place();
    h.remote.pay(id);
    await h.notifyAndRun(id);
    const row = (await h.find(id))!;
    expect(row.attentionCode).toBe('ITEM_SEM_LIGACAO');
    await expect(h.intake.informPayers(scope, row.id, ANSWER, 'dona')).rejects.toMatchObject({ code: 'MARKETPLACE_ORDER_NOT_WAITING' });
    await expect(h.intake.informPayers({ ...scope, companyId: randomUUID() }, row.id, ANSWER, 'outra')).rejects.toMatchObject({ code: 'MARKETPLACE_ORDER_NOT_FOUND', statusCode: 404 });
  });
});

describe('F7-B4: comprador', () => {
  it('usa o cadastro com o mesmo documento, sem mudar nada nele; nome igual não basta', async () => {
    const h = await ready();
    const own = await h.parties.create(undefined, scope, { kind: 'pf', roles: ['customer'], name: 'Nome antigo SINTETICO', document: { kind: 'cpf', value: '52998224725' } }, 'dona');
    const { id } = h.place();
    await h.parties.create(undefined, scope, { kind: 'pf', roles: ['customer'], name: `Comprador ${id} SINTETICO` }, 'dona');
    h.remote.pay(id);
    await h.notifyAndRun(id);
    expect((await h.saleList())[0]!.partyId).toBe(own.id);
    expect(await h.parties.get(scope, own.id)).toEqual(own);
    expect((await h.parties.list(scope, { page: 1, pageSize: 10 })).total).toBe(2);
  });

  it('cadastro novo sem e-mail nem telefone; quem é só fornecedor ou inativo vai para atenção, sem ser mudado', async () => {
    const h = await ready();
    const first = h.place();
    h.remote.pay(first.id);
    await h.notifyAndRun(first.id);
    const created = (await h.parties.get(scope, (await h.saleList())[0]!.partyId))!;
    expect(created).toMatchObject({ name: `Comprador ${first.id} SINTETICO`, document: { value: '52998224725' }, roles: ['customer'] });
    expect([created.email, created.phone, created.mobile, created.birthDate]).toEqual([undefined, undefined, undefined, undefined]);
    await h.parties.update(undefined, scope, created.id, { roles: ['supplier'] }, 'dona');
    const second = h.place();
    h.remote.pay(second.id);
    await h.notifyAndRun(second.id);
    expect(await h.find(second.id)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'CLIENTE_NAO_ATIVO' });
    expect((await h.parties.get(scope, created.id))!.roles).toEqual(['supplier']);
  });
});

describe('FIX-F7-W2: o repositório em memória separa as empresas como o banco', () => {
  it('a ligação de anúncio de uma empresa não aparece para outra, nem com o código da loja', async () => {
    const orders = new InMemoryOrdersRepository();
    const mine = { tenantId: 't-SINTETICO', companyId: 'empresa-1' };
    const input = { matchKey: 'sku:A', itemId: randomUUID(), variantId: null };
    await orders.saveMapping(undefined, mine, 'loja-1', input, 'ana', new Date(0));
    expect(await orders.mappings(undefined, mine, 'loja-1')).toHaveLength(1);
    expect(await orders.mappings(undefined, { ...mine, companyId: 'empresa-2' }, 'loja-1')).toEqual([]);
  });
});

describe('FIX-F7-W2: a loja nega um pedido (403) e o resto da loja segue', () => {
  const denied = () => new MarketplaceError('rejected', 'MARKETPLACE_PERMISSION_DENIED');

  it('um pedido negado espera e aparece sozinho; os outros viram venda na mesma rodada, e a conexão não para', async () => {
    let refused = '';
    const h = await ready({ change: (order) => { if (order.externalId === refused) throw denied(); return order; } });
    refused = h.place().id;
    const others = [h.place().id, h.place().id];
    for (const id of [refused, ...others]) { h.remote.pay(id); h.remote.notify(id); }
    await h.deliver();
    expect(await h.run()).toEqual({ processed: 2, failed: 1 });
    expect(await h.saleList()).toHaveLength(2);
    expect((await h.orders.storeById(undefined, scope, h.storeId))!.pausedUntil).toBeNull();
    for (let round = 0; round < 8; round += 1) await h.run(6 * 3_600_000);
    expect(await h.find(refused)).toMatchObject({ state: 'precisa_atencao', attentionCode: 'LOJA_SEM_RESPOSTA', attentionDetail: { motivo: 'MARKETPLACE_PERMISSION_DENIED' } });
    // Um pedido novo continua entrando.
    const fresh = h.place().id;
    h.remote.pay(fresh);
    await h.notifyAndRun(fresh);
    expect(await h.find(fresh)).toMatchObject({ state: 'importado' });
  });

  it('três negados seguidos: é a permissão da conexão, e a loja espera 15 minutos', async () => {
    let reads = 0;
    const h = await ready({ change: () => { reads += 1; throw denied(); } });
    for (const { id } of Array.from({ length: 5 }, () => h.place())) { h.remote.pay(id); h.remote.notify(id); }
    await h.deliver();
    await h.run();
    expect(reads).toBe(3);
    const store = (await h.orders.storeById(undefined, scope, h.storeId))!;
    expect(store).toMatchObject({ lastErrorCode: 'MARKETPLACE_PERMISSION_DENIED', pausedUntil: new Date(h.now().getTime() + 15 * 60_000) });
  });
});

describe('F7-B4: queda, limite e token', () => {
  it('limite: espera o que a loja pediu, retoma sem perder nem repetir, e não trava', async () => {
    const h = await ready();
    const ids = [h.place().id, h.place().id, h.place().id];
    for (const id of ids) { h.remote.pay(id); h.remote.notify(id); }
    await h.deliver();
    h.remote.limitFor(66_000);
    await h.run();
    const calls = h.remote.calls('pedido');
    expect(calls).toBe(1);
    await h.run(10_000);
    expect(h.remote.calls('pedido')).toBe(calls);
    await h.run(60_000);
    expect(await h.saleList()).toHaveLength(3);
  });

  it('queda antes, no meio e depois da resposta: continua na fila até conseguir', async () => {
    const h = await ready();
    const { id } = h.place();
    h.remote.pay(id);
    h.remote.notify(id);
    await h.deliver();
    for (const moment of ['antes', 'no_meio', 'depois'] as const) {
      h.remote.cut('pedido', moment);
      await h.run(3_600_000);
      expect(await h.saleList()).toEqual([]);
      expect((await h.find(id))!.state).toBe('recebido');
    }
    await h.run(3_600_000);
    expect(await h.saleList()).toHaveLength(1);
  });

  it('token vencido: renova uma vez, grava antes de usar e continua', async () => {
    const h = await ready({ marketplace: 'mercado_livre' });
    const ids = [h.place().id, h.place().id];
    for (const id of ids) { h.remote.pay(id); h.remote.notify(id); }
    await h.deliver();
    h.remote.expireAccessTokens();
    const before = h.remote.calls('token');
    await h.run();
    expect(h.remote.calls('token') - before).toBe(1);
    expect(await h.saleList()).toHaveLength(2);
    // O próximo processo lê o token novo do cofre.
    const saved = await h.access.access(scope, (await h.orders.storeById(undefined, scope, h.storeId))!);
    expect(await h.base.healthCheck(saved)).toMatchObject({ status: 'ok' });
  });

  it('renovação de resultado incerto: confere o acesso atual antes de qualquer repetição (R-F7-30)', async () => {
    const h = await ready({ marketplace: 'mercado_livre' });
    const { id } = h.place();
    h.remote.pay(id);
    h.remote.notify(id);
    await h.deliver();
    h.remote.expireAccessTokens();
    const before = h.remote.calls('token');
    h.remote.cut('token', 'depois');
    await h.run();
    expect(h.remote.calls('token') - before).toBe(1);
    expect((await h.orders.storeById(undefined, scope, h.storeId))!.tokenState).toBe('incerta');
    const health = h.remote.calls('saude');
    await h.run(10 * 60_000);
    expect(h.remote.calls('saude') - health).toBe(1);
    // O token de renovação de uso único foi gasto na queda: a loja recusa, e a pessoa conecta de novo. Nada se perdeu.
    expect(h.remote.calls('token') - before).toBe(2);
    const store = (await h.orders.storeById(undefined, scope, h.storeId))!;
    expect(store).toMatchObject({ tokenState: 'recusada', lastErrorCode: 'MARKETPLACE_AUTHORIZATION_REJECTED' });
    await h.run(60 * 60_000);
    expect(h.remote.calls('token') - before).toBe(2);
    await h.saveCredential();
    await h.run(60 * 60_000);
    expect(await h.saleList()).toHaveLength(1);
    expect(await h.find(id)).toMatchObject({ state: 'importado' });
  });

  it('acesso ainda válido depois da renovação incerta: segue sem renovar', async () => {
    const h = await ready({ marketplace: 'mercado_livre' });
    await h.orders.updateStore(undefined, scope, h.storeId, { tokenState: 'incerta' });
    const { id } = h.place();
    h.remote.pay(id);
    const before = h.remote.calls('token');
    await h.notifyAndRun(id);
    expect(h.remote.calls('token')).toBe(before);
    expect(await h.saleList()).toHaveLength(1);
    expect((await h.orders.storeById(undefined, scope, h.storeId))!.tokenState).toBe('ok');
  });

  it('duas renovações ao mesmo tempo: uma chamada só', async () => {
    const h = await ready({ marketplace: 'mercado_livre' });
    const store = (await h.orders.storeById(undefined, scope, h.storeId))!;
    const stale = await h.access.access(scope, store);
    h.remote.expireAccessTokens();
    const before = h.remote.calls('token');
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => h.access.renew(scope, store, stale.accessToken)));
    expect(h.remote.calls('token') - before).toBe(1);
    expect(results.filter((result) => result.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(MarketplaceError);
  });

  it('leitura periódica acha o pedido cujo aviso se perdeu, continua da página em que parou e não consulta o que não mudou', async () => {
    const h = await ready();
    const ids = Array.from({ length: 5 }, () => h.place().id);
    for (const id of ids) { h.remote.pay(id); h.remote.notify(id, { lost: true }); }
    h.advance(11 * 60_000);
    h.remote.onPageServed((page) => { if (page === 1) h.remote.cut('pedidos', 'no_meio'); });
    await expect(h.intake.syncOrders(scope, h.storeId, { pageSize: 2 })).resolves.toMatchObject({ complete: false });
    h.remote.onPageServed(() => undefined);
    h.advance(11 * 60_000);
    await expect(h.intake.syncOrders(scope, h.storeId, { pageSize: 2 })).resolves.toMatchObject({ complete: true });
    await h.run();
    expect(await h.saleList()).toHaveLength(5);
    const calls = h.remote.calls('pedido');
    h.advance(11 * 60_000);
    await h.intake.syncOrders(scope, h.storeId);
    await h.run();
    expect(h.remote.calls('pedido')).toBe(calls);
  });

  it('processo morto entre duas páginas: a próxima leitura continua da página gravada', async () => {
    const h = await ready();
    for (let index = 0; index < 5; index += 1) h.remote.pay(h.place().id);
    h.advance(11 * 60_000);
    const cursors: Array<string | null | undefined> = [];
    const listOrders = h.base.listOrders.bind(h.base);
    h.base.listOrders = async (access, query) => {
      cursors.push(query.cursor);
      if (cursors.length === 2) throw new Error('processo morto SINTETICO');
      return listOrders(access, query);
    };
    await expect(h.intake.syncOrders(scope, h.storeId, { pageSize: 2 })).rejects.toThrow('processo morto');
    await expect(h.intake.syncOrders(scope, h.storeId, { pageSize: 2 })).resolves.toMatchObject({ complete: true });
    expect(cursors[1]).not.toBeNull();
    expect(cursors[2]).toBe(cursors[1]);
    await h.run();
    expect(await h.saleList()).toHaveLength(5);
  });

  it('a loja devolve uma versão mais velha que a já lida: não decide por ela, espera a certa', async () => {
    const h = await ready();
    const { id } = h.place();
    await h.notifyAndRun(id);
    const getOrder = h.base.getOrder.bind(h.base);
    h.base.getOrder = async (...args) => {
      const order = (await getOrder(...args))!;
      return { ...order, paymentStatus: 'pago', updatedAt: new Date(order.updatedAt.getTime() - 60_000) };
    };
    await expect(h.notifyAndRun(id)).resolves.toEqual({ processed: 0, failed: 1 });
    expect(await h.saleList()).toEqual([]);
    h.base.getOrder = getOrder;
    h.remote.pay(id);
    await h.run(2 * 3_600_000);
    expect(await h.saleList()).toHaveLength(1);
  });

  it('pedido que a loja não conhece não vira atenção (aviso sem assinatura qualquer um manda) e tem teto por loja', async () => {
    const h = await ready({ marketplace: 'tray' });
    for (let index = 0; index < 260; index += 1) {
      await h.intake.receive(scope, h.storeId, { resource: 'pedido', externalId: `falso-${index}`, externalStoreId: null, deliveryId: null, authenticity: 'nenhuma' });
    }
    expect((await h.orders.list(undefined, scope, { limit: 500 })).items).toHaveLength(200);
    h.advance(6_000);
    await h.intake.processPending(scope, h.storeId, 50);
    expect(h.remote.calls('pedido')).toBe(50);
    expect((await h.orders.list(undefined, scope, { limit: 500, state: 'precisa_atencao' })).items).toEqual([]);
    expect((await h.orders.list(undefined, scope, { limit: 500, state: 'descartado' })).items).toHaveLength(50);
  });
});

describe('F7-B4: a loja', () => {
  it('sem depósito a conexão não ativa; depósito desativado também não', async () => {
    const h = await harness();
    const bare = await h.intake.configureStore(scope, { marketplace: 'shopify', externalStoreId: 'x', connectionId: randomUUID(), displayName: 'Outra', locationId: null, payoutTermDays: 30 }, 'dona');
    await expect(h.intake.activateStore(scope, bare.id, 'dona')).rejects.toMatchObject({ code: 'MARKETPLACE_LOCATION_REQUIRED', statusCode: 409 });
    h.stock.seedLocation(scope, { id: '33333333-3333-4333-8333-333333333333', code: 'FORA', active: false });
    await h.intake.configureStore(scope, { marketplace: 'shopify', externalStoreId: 'x', connectionId: randomUUID(), displayName: 'Outra', locationId: '33333333-3333-4333-8333-333333333333', payoutTermDays: 30 }, 'dona');
    await expect(h.intake.activateStore(scope, bare.id, 'dona')).rejects.toMatchObject({ code: 'MARKETPLACE_LOCATION_REQUIRED' });
  });

  it('desconectar e conectar de novo a mesma loja não traz os pedidos de volta como vendas novas', async () => {
    const h = await ready();
    const { id } = h.place();
    h.remote.pay(id);
    await h.notifyAndRun(id);
    const again = await h.intake.configureStore(scope, { marketplace: 'nuvemshop', externalStoreId: h.remote.storeId, connectionId: randomUUID(), displayName: 'Loja', locationId: h.storeLocation.id, payoutTermDays: 30 }, 'dona');
    expect(again.id).toBe(h.storeId);
    await h.notifyAndRun(id);
    expect(await h.saleList()).toHaveLength(1);
  });
});
