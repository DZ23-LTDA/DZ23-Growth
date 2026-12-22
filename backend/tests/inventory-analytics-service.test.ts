import { describe, expect, it } from 'vitest';

import { InMemoryInventoryAnalyticsRepository, InventoryAnalyticsService, inMemoryInventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';

import type { AnalyticsContext } from '../api/src/inventory/analytics/index.js';
import type { StockMovementRequest } from '../api/src/inventory/ledger/index.js';

/*
 * F5-B7: serviço dos indicadores sobre o razão em memória (o Postgres está em f5-indicadores.integration.test.ts com os MESMOS
 * números). Cenário SINTETICO: compras antes do período; no período (01 a 10/12/2026, fuso de São Paulo) vendas de Vendas, do
 * PDV, um estorno, consumo da produção e uma transferência interna; depois do período, mais uma venda (fica fora do período e
 * entra na conta do fechamento). Depósitos: PRINCIPAL (sem unidade), LOJA1 (unidade 1) e LOJA2 (unidade 2, fora do alcance
 * de quem não é dono).
 */
const scope = { tenantId: 'tenant-b7', companyId: 'empresa-b7' };
const MAIN = '20000000-0000-4000-8000-0000000000b7';
const STORE = '20000000-0000-4000-8000-0000000000b8';
const HIDDEN = '20000000-0000-4000-8000-0000000000b9';
const UNIT_1 = '11111111-1111-4111-8111-1111111111b7';
const UNIT_2 = '22222222-2222-4222-8222-2222222222b7';
const P = (n: number) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const NOW = new Date('2026-12-18T12:00:00.000Z');
const PERIOD = { from: '2026-12-01', to: '2026-12-10' };

async function scenario() {
  let instant = '2026-11-20T12:00:00.000Z';
  const ledgerRepository = new InMemoryStockLedgerRepository({ now: () => instant });
  const names = ['Caneta', 'Caderno', 'Borracha', 'Tinta', 'Régua', 'Kit pintura'];
  names.forEach((name, index) => ledgerRepository.seedProduct(scope, { productId: P(index + 1), name: `${name} SINTETICO` }));
  ledgerRepository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  ledgerRepository.seedLocation(scope, { id: STORE, code: 'UN-LOJA1', businessUnitId: UNIT_1, isDefaultForSales: true });
  ledgerRepository.seedLocation(scope, { id: HIDDEN, code: 'UN-LOJA2', businessUnitId: UNIT_2, isDefaultForSales: true });
  const ledger = new StockLedgerService<unknown>(ledgerRepository, { today: () => '2026-12-18' });
  let key = 0;
  const post = (requests: Array<Omit<StockMovementRequest, 'effectKey' | 'reason'> & { effectKey?: string }>) => ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', requests.map((request) => ({
    reason: 'SINTETICO', effectKey: `b7:${key += 1}`, ...request,
  }))));
  const receipt = (productId: string, qtyMilli: number, valueCents: number, locationId = MAIN) => post([{ kind: 'purchase_receipt', productId, locationId, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: `r${key}` } }]);
  const out = (kind: 'sale_output' | 'pos_sale', productId: string, qtyMilli: number, locationId = MAIN) => post([{ kind, productId, locationId, lotId: null, qtyMilli, origin: { kind: 'venda', id: `v${key}` } }]);

  await receipt(P(1), 100_000, 10_000);
  await receipt(P(2), 50_000, 5_000);
  await receipt(P(3), 10_000, 2_000);
  await receipt(P(4), 20_000, 4_000);
  await receipt(P(5), 30_000, 9_000, HIDDEN);

  instant = '2026-12-05T15:00:00.000Z';
  await out('sale_output', P(1), 40_000);
  const [cancelled] = await out('sale_output', P(1), 10_000);
  await post([{ kind: 'sale_reversal', productId: P(1), locationId: MAIN, lotId: null, qtyMilli: 10_000, reversesMovementId: cancelled!.id, origin: { kind: 'venda_cancelada', id: 'c1' } }]);
  await out('pos_sale', P(2), 20_000);
  await post([
    { kind: 'production_consume', productId: P(4), locationId: MAIN, lotId: null, qtyMilli: 5_000, origin: { kind: 'producao', id: 'op1', lineId: 'c1' } },
    { kind: 'production_output', productId: P(6), locationId: MAIN, lotId: null, qtyMilli: 1_000, valueCents: 0, origin: { kind: 'producao', id: 'op1', lineId: 'a1' } },
  ]);
  await post([
    { kind: 'transfer_out', productId: P(1), locationId: MAIN, lotId: null, qtyMilli: 10_000, origin: { kind: 'transferencia', id: 't1', lineId: 'l1' } },
    { kind: 'transfer_in', productId: P(1), locationId: STORE, lotId: null, qtyMilli: 10_000, origin: { kind: 'transferencia', id: 't1', lineId: 'l1' } },
  ]);
  await out('sale_output', P(5), 3_000, HIDDEN);

  instant = '2026-12-15T12:00:00.000Z';
  await out('sale_output', P(1), 5_000);

  ledgerRepository.seedReservation(scope, { locationId: MAIN, productId: P(1), lotId: null, qtyMilli: 5_000, ownerKind: 'manual', ownerId: 'm1', ownerLineId: 'l1' });
  ledgerRepository.seedBlocked(scope, { locationId: MAIN, productId: P(1), lotId: null }, 3_000);

  const repository = new InMemoryInventoryAnalyticsRepository(ledgerRepository);
  repository.setLimits(scope, P(1), { minMilli: 60_000, maxMilli: 120_000 });
  repository.setLimits(scope, P(2), { minMilli: 10_000, maxMilli: null });
  repository.seedOpenPurchase(scope, { productId: P(1), locationId: MAIN, openQtyMilli: 2_000, factor4: 120_000 });
  repository.seedOpenPurchase(scope, { productId: P(5), locationId: HIDDEN, openQtyMilli: 1_000, factor4: 10_000 });
  const service = new InventoryAnalyticsService({ backend: inMemoryInventoryAnalyticsBackend(repository), now: () => NOW });
  return { service, repository };
}

const owner: AnalyticsContext = { scope, canViewCost: true, visible: () => true };
/** Membro da unidade 1 com custo: vê PRINCIPAL (sem unidade) e LOJA1. */
const unit1: AnalyticsContext = { scope, canViewCost: true, visible: (location) => location.businessUnitId === null || location.businessUnitId === UNIT_1.toLowerCase() };
/** Membro sem unidade nenhuma e sem custo: só depósitos sem unidade (lista vazia = só sem unidade). */
const noUnitNoCost: AnalyticsContext = { scope, canViewCost: false, visible: (location) => location.businessUnitId === null };
const page = { page: 1, pageSize: 50 };

describe('F5-B7: InventoryAnalyticsService (razão em memória)', () => {
  it('ABC por valor consumido/vendido: Vendas, PDV e produção contam; estorno anula; transferência não conta; sem movimento = C', async () => {
    const { service } = await scenario();
    const report = await service.abc(owner, { ...PERIOD, ...page });
    expect(report).toMatchObject({ basis: 'valor', costVisible: true, source: 'razão de estoque', generatedAt: NOW.toISOString(), total: 6,
      period: { from: '2026-12-01', to: '2026-12-10', days: 10, timeZone: 'America/Sao_Paulo' }, scope: { wholeCompany: true } });
    expect(report.items.map((item) => [item.productId, item.rank, item.cls, item.consumedValueCents, item.consumedQtyMilli, item.sharePpm, item.cumulativePpm, item.noMovement])).toEqual([
      [P(1), 1, 'A', 4_000, 40_000, 506_329, 506_329, false],
      [P(2), 2, 'A', 2_000, 20_000, 253_165, 759_494, false],
      [P(4), 3, 'A', 1_000, 5_000, 126_582, 886_076, false],
      [P(5), 4, 'B', 900, 3_000, 113_924, 1_000_000, false],
      [P(3), 5, 'C', 0, 0, 0, 1_000_000, true],
      [P(6), 6, 'C', 0, 0, 0, 1_000_000, true],
    ]);
    expect(report.summary).toEqual({ A: { products: 3 }, B: { products: 1 }, C: { products: 2 }, totalConsumedValueCents: 7_900 });
  });

  it('unidade fora do alcance não aparece; quem não vê custo vê a ABC por quantidade, sem nenhum valor', async () => {
    const { service } = await scenario();
    const report = await service.abc(unit1, { ...PERIOD, ...page });
    expect(report.scope.wholeCompany).toBe(false);
    expect(report.items.map((item) => item.productId)).not.toContain(P(5));
    expect(report.items.map((item) => [item.productId, item.cls])).toEqual([[P(1), 'A'], [P(2), 'A'], [P(4), 'B'], [P(3), 'C'], [P(6), 'C']]);
    const hidden = await service.abc(noUnitNoCost, { ...PERIOD, ...page, basis: 'valor' });
    expect(hidden).toMatchObject({ basis: 'quantidade', costVisible: false });
    expect(hidden.items.map((item) => [item.productId, item.consumedQtyMilli, item.cls])).toEqual([[P(1), 40_000, 'A'], [P(2), 20_000, 'A'], [P(4), 5_000, 'B'], [P(3), 0, 'C'], [P(6), 0, 'C']]);
    expect(JSON.stringify(hidden)).not.toMatch(/Cents|cost(?!Visible)/u);
  });

  it('giro e cobertura: CMV ÷ estoque médio do período (abertura e fechamento pelo razão), em valor só para a empresa inteira', async () => {
    const { service } = await scenario();
    const report = await service.turnover(owner, { ...PERIOD, ...page, productId: P(1) });
    expect(report.valueBasis).toBe('empresa');
    expect(report.items).toEqual([expect.objectContaining({
      productId: P(1), consumedQtyMilli: 40_000, openingQtyMilli: 100_000, closingQtyMilli: 60_000, averageQtyMilli: 80_000, turnsByQuantity: '0.50', coverageDaysByQuantity: '15.00',
      value: { cogsCents: 4_000, openingValueCents: 10_000, closingValueCents: 6_000, averageValueCents: 8_000, turns: '0.50', coverageDays: '15.00' },
    })]);
    // Recorte por unidade: só quantidade (o custo é da empresa, ADR-0007 §2.3); sem custo: nenhum valor.
    const partial = await service.turnover(unit1, { ...PERIOD, ...page, productId: P(1) });
    expect(partial.valueBasis).toBe('indisponivel_por_deposito');
    expect(partial.items[0]).toMatchObject({ openingQtyMilli: 100_000, closingQtyMilli: 60_000, turnsByQuantity: '0.50', value: null });
    const noCost = await service.turnover(noUnitNoCost, { ...PERIOD, ...page });
    expect(noCost.valueBasis).toBe('sem_permissao');
    expect(JSON.stringify(noCost)).not.toMatch(/Cents|cost(?!Visible)/u);
    // Produto que só entrou no período (P6, produção): abriu zero, fechou 1,000 → médio 0,500, sem saída → giro 0,00.
    expect(noCost.items.find((item) => item.productId === P(6))).toMatchObject({ openingQtyMilli: 0, closingQtyMilli: 1_000, turnsByQuantity: '0.00', coverageDaysByQuantity: null });
    // Totais em valor (empresa inteira): CMV 7.900 = Σ consumos.
    const all = await service.turnover(owner, { ...PERIOD, ...page });
    expect(all.totals).toMatchObject({ cogsCents: 7_900 });
  });

  it('reposição: disponível desconta reserva e bloqueio, soma o pedido em aberto (caixa com 12) e arredonda ao múltiplo', async () => {
    const { service } = await scenario();
    const report = await service.replenishment(owner, { ...PERIOD, ...page });
    expect(report.limitsScope).toBe('empresa');
    const byProduct = new Map(report.items.map((item) => [item.productId, item]));
    // P1: em mãos 55 (PRINCIPAL 45 + LOJA1 10), reservado 5, bloqueado 3 → disponível 47; a receber 2 CX × 12 = 24;
    // mínimo 60, máximo 120 → 120 − 71 = 49 → múltiplo de 12 → 60.
    expect(byProduct.get(P(1))).toMatchObject({ onHandMilli: 55_000, reservedMilli: 5_000, blockedMilli: 3_000, availableMilli: 47_000, openPurchaseMilli: 24_000,
      minMilli: 60_000, maxMilli: 120_000, multipleMilli: 12_000, suggestedMilli: 60_000, status: 'comprar' });
    expect(byProduct.get(P(2))).toMatchObject({ availableMilli: 30_000, suggestedMilli: 0, status: 'acima_do_minimo' });
    expect(byProduct.get(P(3))).toMatchObject({ suggestedMilli: 0, status: 'sem_minimo' });
    const only = await service.replenishment(owner, { ...PERIOD, ...page, onlySuggested: true });
    expect(only.items.map((item) => item.productId)).toEqual([P(1)]);
    expect(only.total).toBe(1);
    // Sem custo: as mesmas quantidades, nenhum valor; a unidade 2 (e o pedido dela) fora do alcance não aparece.
    const restricted = await service.replenishment(unit1, { ...PERIOD, ...page });
    expect(restricted.items.map((item) => item.productId)).not.toContain(P(5));
    expect(JSON.stringify(await service.replenishment(noUnitNoCost, { ...PERIOD, ...page }))).not.toMatch(/Cents/u);
  });

  it('ordem determinística e paginação: nome e id; página além do fim vem vazia com o total', async () => {
    const { service } = await scenario();
    const first = await service.turnover(owner, { ...PERIOD, page: 1, pageSize: 2 });
    const second = await service.turnover(owner, { ...PERIOD, page: 2, pageSize: 2 });
    expect([...first.items, ...second.items].map((item) => item.productName)).toEqual(['Borracha SINTETICO', 'Caderno SINTETICO', 'Caneta SINTETICO', 'Kit pintura SINTETICO']);
    expect((await service.turnover(owner, { ...PERIOD, page: 9, pageSize: 2 }))).toMatchObject({ items: [], total: 6 });
  });

  it('depósito fora do alcance ou de outra empresa → 404 igual ao inexistente; depósito visível recorta', async () => {
    const { service } = await scenario();
    for (const locationId of [HIDDEN, '99999999-9999-4999-8999-999999999999']) {
      await expect(service.abc(unit1, { ...PERIOD, ...page, locationId })).rejects.toMatchObject({ code: 'INVENTORY_LOCATION_NOT_FOUND', statusCode: 404 });
    }
    const store = await service.abc(unit1, { ...PERIOD, ...page, locationId: STORE });
    expect(store.items.map((item) => [item.productId, item.consumedQtyMilli])).toEqual([[P(1), 0]]);
  });

  it('teto: mais produtos que o limite → 422 com mensagem clara (nada é lido além do teto)', async () => {
    const { repository } = await scenario();
    const service = new InventoryAnalyticsService({ backend: inMemoryInventoryAnalyticsBackend(repository), now: () => NOW, maxProducts: 3 });
    await expect(service.abc(owner, { ...PERIOD, ...page })).rejects.toMatchObject({ code: 'INVENTORY_ANALYTICS_TOO_MANY_PRODUCTS', statusCode: 422 });
    expect(repository.lastAggregateLimit).toBe(4);
  });
});
