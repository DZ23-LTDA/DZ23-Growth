import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryInventoryAnalyticsRepository, inMemoryInventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { InMemoryLotRepository } from '../api/src/inventory/lots/index.js';
import { blindScopeOf } from '../api/src/plugins/inventory-blind-count.js';
import { inMemoryInventoryLotsBackend } from '../api/src/plugins/inventory-lots.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * FIX-O11A (REQ-F5-025; continua o FIX-O10C 1B-B-04, que cortou só saldos e extrato): contagem cega também nas leituras de
 * LOTES e de ANÁLISES do estoque. Enquanto a contagem cega do depósito estiver aberta (aberta, contando, em revisão), quem NÃO
 * aprova inventário recebe a linha do lote e o produto no giro e na reposição SEM a quantidade e sem o que a deduziria
 * (`blindCount: true`); quem aprova (e o dono) vê tudo; o produto fora da contagem segue normal. A ABC (consumo do período)
 * não mostra saldo e não muda. PDV e Vendas continuam mostrando (Ruling R-O10C). Dados SINTETICOS; a contagem cega ativa
 * entra pela porta `blindCounts` (o Postgres está em f5-o11a-contagem-cega.integration.test.ts).
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const P = '10000000-0000-4000-8000-0000000011a1';
const Q = '10000000-0000-4000-8000-0000000011a2';
const MAIN = '20000000-0000-4000-8000-0000000011a1';
const NOW = new Date('2026-12-18T12:00:00.000Z');
type Blind = Array<{ locationId: string; productIds: string[] | null }>;

const grant = (actions: Array<'view' | 'create' | 'edit' | 'approve'>): EffectiveAccess => ({
  profileId: 'test:estoque', profileName: 'Estoque', isOwner: false, grants: [{ resource: 'inventory', actions, ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER: EffectiveAccess = { profileId: 'test:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(blind: Blind) {
  const ledgerRepository = new InMemoryStockLedgerRepository({ now: () => '2026-12-10T12:00:00.000Z' });
  ledgerRepository.seedProduct(scope, { productId: P, name: 'Leite SINTETICO', tracksLots: true, tracksExpiry: true });
  ledgerRepository.seedProduct(scope, { productId: Q, name: 'Queijo SINTETICO', tracksLots: true, tracksExpiry: true });
  ledgerRepository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  const ledger = new StockLedgerService<unknown>(ledgerRepository, { today: () => '2026-12-10' });
  let key = 0;
  for (const [productId, qtyMilli, code] of [[P, 10_000, 'L-P'], [Q, 4_000, 'L-Q']] as const) {
    await ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', [{
      kind: 'purchase_receipt', productId, locationId: MAIN, lotId: null, newLot: { code, expiresOn: '2027-06-30' }, qtyMilli, valueCents: qtyMilli,
      origin: { kind: 'teste', id: `o${key += 1}` }, effectKey: `o11a-cega:${key}`, reason: 'Compra SINTETICO',
    }]));
  }
  const analyticsRepository = new InMemoryInventoryAnalyticsRepository(ledgerRepository);
  // Mínimo alto: os dois produtos estão "no mínimo ou abaixo" → a reposição sugere comprar.
  for (const productId of [P, Q]) analyticsRepository.setLimits(scope, productId, { minMilli: 50_000, maxMilli: 100_000 });
  const blindCounts = async () => blind;
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    inventoryLots: { backend: { ...inMemoryInventoryLotsBackend(new InMemoryLotRepository(ledgerRepository)), blindCounts }, today: () => '2026-12-18' },
    inventoryAnalytics: { backend: { ...inMemoryInventoryAnalyticsBackend(analyticsRepository), blindCounts }, now: () => NOW },
  });
  await context.app.ready();
  const accessOf: Partial<Record<string, EffectiveAccess>> = { 'dono-1': OWNER, 'atendente-1': grant(['view', 'edit']), 'admin-1': grant(['view', 'approve']) };
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => accessOf[request.actor?.id ?? ''] ?? grant([]));
  fixtures.push({ close: () => context.close() });
  const get = async (actor: AccessTestMember, url: string) => {
    const response = await sendAs(context.app, actor, { method: 'GET', url });
    expect(response.statusCode, `${actor} ${url}: ${response.body}`).toBe(200);
    return response.json().data as Record<string, unknown> & { items: Array<Record<string, unknown>> };
  };
  return { get };
}

const PERIOD = 'from=2026-12-01&to=2026-12-18';
const byProduct = (items: Array<Record<string, unknown>>, productId: string) => items.find((item) => item.productId === productId)!;

describe('FIX-O11A (REQ-F5-025): contagem cega também em lotes e análises', () => {
  it('lotes: quem conta (ver + editar, sem aprovar) não lê a quantidade do lote em contagem cega; o outro produto segue visível', async () => {
    const { get } = await buildFixture([{ locationId: MAIN, productIds: [P] }]);
    const lots = await get('atendente-1', '/api/inventory/v2/lots');
    expect(lots.blindCountActive).toBe(true);
    const counted = byProduct(lots.items, P);
    expect(counted).toMatchObject({ blindCount: true, productId: P, locationId: MAIN, code: 'L-P' });
    for (const field of ['onHandMilli', 'reservedMilli', 'blockedMilli', 'availableMilli']) expect(counted[field], field).toBeUndefined();
    expect(byProduct(lots.items, Q)).toMatchObject({ onHandMilli: 4_000, availableMilli: 4_000 });
    expect(byProduct(lots.items, Q).blindCount).toBeUndefined();
  });

  it('giro e reposição: o produto em contagem cega vem sem saldo, giro, cobertura, sugestão e situação; fora do "só sugeridos"', async () => {
    const { get } = await buildFixture([{ locationId: MAIN, productIds: [P] }]);
    const turnover = await get('atendente-1', `/api/inventory/v2/analytics/turnover?${PERIOD}`);
    expect(turnover.blindCountActive).toBe(true);
    const turnP = byProduct(turnover.items, P);
    expect(turnP).toMatchObject({ blindCount: true, productName: 'Leite SINTETICO' });
    for (const field of ['openingQtyMilli', 'closingQtyMilli', 'averageQtyMilli', 'turnsByQuantity', 'coverageDaysByQuantity', 'value']) expect(turnP[field], field).toBeUndefined();
    expect(byProduct(turnover.items, Q)).toMatchObject({ closingQtyMilli: 4_000 });
    const replenishment = await get('atendente-1', `/api/inventory/v2/analytics/replenishment?${PERIOD}`);
    const repP = byProduct(replenishment.items, P);
    expect(repP).toMatchObject({ blindCount: true, minMilli: 50_000, maxMilli: 100_000 });
    for (const field of ['onHandMilli', 'reservedMilli', 'blockedMilli', 'availableMilli', 'suggestedMilli', 'status', 'coverageDaysByQuantity']) expect(repP[field], field).toBeUndefined();
    expect(byProduct(replenishment.items, Q)).toMatchObject({ onHandMilli: 4_000, status: 'comprar' });
    const suggested = await get('atendente-1', `/api/inventory/v2/analytics/replenishment?${PERIOD}&onlySuggested=true`);
    expect(suggested.items.map((item) => item.productId)).toEqual([Q]);
    // A ABC é consumo do período (sem saldo): não muda.
    const abc = await get('atendente-1', `/api/inventory/v2/analytics/abc?${PERIOD}`);
    expect(abc.items.every((item) => item.blindCount === undefined)).toBe(true);
  });

  it('quem aprova inventário e o dono veem tudo; contagem cega do depósito inteiro esconde todos os produtos dele', async () => {
    const { get } = await buildFixture([{ locationId: MAIN, productIds: null }]);
    for (const actor of ['admin-1', 'dono-1'] as const) {
      const lots = await get(actor, '/api/inventory/v2/lots');
      expect(lots.items.map((item) => item.onHandMilli).sort()).toEqual([10_000, 4_000].sort());
      expect(lots.blindCountActive).toBeUndefined();
      const suggested = await get(actor, `/api/inventory/v2/analytics/replenishment?${PERIOD}&onlySuggested=true`);
      expect(suggested.items.map((item) => item.productId).sort()).toEqual([P, Q].sort());
    }
    const hidden = await get('atendente-1', '/api/inventory/v2/lots');
    expect(hidden.items.map((item) => [item.blindCount, item.onHandMilli])).toEqual([[true, undefined], [true, undefined]]);
    const turnover = await get('atendente-1', `/api/inventory/v2/analytics/turnover?${PERIOD}`);
    expect(turnover.items.every((item) => item.blindCount === true && item.closingQtyMilli === undefined)).toBe(true);
  });

  it('sem contagem cega ativa, nada muda', async () => {
    const { get } = await buildFixture([]);
    const lots = await get('atendente-1', '/api/inventory/v2/lots');
    expect(lots.items.every((item) => typeof item.onHandMilli === 'number' && item.blindCount === undefined)).toBe(true);
    const turnover = await get('atendente-1', `/api/inventory/v2/analytics/turnover?${PERIOD}`);
    expect(turnover.blindCountActive).toBeUndefined();
  });

  it('rota antiga GET /api/inventory/movements: sem o saldo antes/depois do produto em contagem cega para quem não aprova; quem aprova vê', async () => {
    const context = await buildTestApp({}, accessTestMemberData());
    await context.app.ready();
    fixtures.push({ close: () => context.close() });
    const accessOf: Partial<Record<string, EffectiveAccess>> = { 'dono-1': OWNER, 'atendente-1': grant(['view', 'edit']), 'admin-1': grant(['view', 'approve']) };
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => accessOf[request.actor?.id ?? ''] ?? grant([]));
    const movement = (productId: string, previousStock: number, resultingStock: number) => ({
      id: `${productId.slice(0, 30)}aaaaaa`, productId, type: 'entrada' as const, quantity: 1, reason: 'SINTETICO', reference: 'x', previousStock, resultingStock,
      createdAt: '2026-12-10T12:00:00.000Z',
    });
    vi.spyOn(context.app.inventoryStock, 'listMovements').mockResolvedValue([movement(P, 9, 10), movement(Q, 3, 4)]);
    vi.spyOn(context.app.inventoryStock, 'hasBusinessUnits').mockResolvedValue(false);
    // A leitura das contagens cegas ativas (Postgres em f5-o11a-contagem-cega.integration.test.ts): uma, do produto P.
    const fakeTx = { execute: async () => ({ rows: [{ location_id: MAIN, product_ids: [P] }] }) } as unknown as DatabaseTransaction;
    const blindRead = vi.spyOn(context.app.database, 'withTenantScope').mockImplementation(<T>(_scope: unknown, work: (tx: DatabaseTransaction) => Promise<T>) => work(fakeTx));
    const read = async (actor: AccessTestMember) => {
      const response = await sendAs(context.app, actor, { method: 'GET', url: '/api/inventory/movements' });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().data as Array<Record<string, unknown>>;
    };
    const counter = await read('atendente-1');
    expect(byProduct(counter, P)).toMatchObject({ blindCount: true, quantity: 1 });
    expect(byProduct(counter, P).previousStock).toBeUndefined();
    expect(byProduct(counter, P).resultingStock).toBeUndefined();
    expect(byProduct(counter, Q)).toMatchObject({ previousStock: 3, resultingStock: 4 });
    for (const actor of ['admin-1', 'dono-1'] as const) {
      expect(byProduct(await read(actor), P)).toMatchObject({ previousStock: 9, resultingStock: 10 });
    }
    expect(blindRead).toHaveBeenCalledTimes(1);
  });

  it('o recorte compartilhado: depósito inteiro esconde a empresa; produto listado só no depósito dele', () => {
    const listed = blindScopeOf([{ locationId: MAIN, productIds: [P] }]);
    expect([listed.hides(MAIN, P), listed.hides(MAIN, Q), listed.hides(null, P), listed.hidesCompany(P), listed.hidesCompany(Q)]).toEqual([true, false, false, true, false]);
    const whole = blindScopeOf([{ locationId: MAIN, productIds: null }]);
    expect([whole.hides(MAIN, Q), whole.hidesCompany(Q)]).toEqual([true, true]);
    expect(blindScopeOf([]).active).toBe(false);
  });
});
