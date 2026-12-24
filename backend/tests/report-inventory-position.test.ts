import { describe, expect, it, vi } from 'vitest';

import { InMemoryInventoryAnalyticsRepository, InventoryAnalyticsService, inMemoryInventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { INVENTORY_METRICS } from '../api/src/reports/catalog/metrics/estoque.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { assertLibrary, metricLookupOf, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { analyticsBackendOfRun } from '../api/src/reports/library/inventory-position.reader.js';
import { INVENTORY_REPORT_KEY, averageCostText, createInventoryReport, inventoryReport } from '../api/src/reports/library/inventory.report.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { InventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import type { StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { AnyLibraryReport, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { InventoryPositionQuery, InventoryPositionReader } from '../api/src/reports/library/inventory-position.reader.js';

/*
 * F6-C5 (REQ-F6-005, REQ-F6-027, REQ-F6-034): posição de estoque valorizada, pelo MOTOR (`runReport`), sobre o razão de
 * estoque em memória da F5 (`StockLedgerService`: custo médio ponderado de verdade). O leitor falso soma os movimentos do
 * razão como o SQL do `inventory-position.reader.ts` (Σ até o fim da data); o Postgres real está em
 * `f6-relatorio-vendas-estoque.integration.test.ts`.
 *
 * Cenário da C2/ADR-0007 (empresa A, produto P, depósito PRINCIPAL sem unidade), tudo até 21/12/2026:
 *   entra 10,000 por R$ 100,00 (10000); entra 10,000 por R$ 120,00 (12000) → 20,000 / 22000;
 *   venda de Vendas 5,000 → saída 5500 → 15,000 / 16500; venda do PDV 1,000 → 1100 → 14,000 / 15400;
 *   estorno da venda de Vendas → +5500 → 19,000 / 20900; consumo da OS 2,000 → 2200 → 17,000 / 18700.
 * Mais o produto Q no depósito LOJA1 (unidade U1): entra 5,000 por R$ 50,00 (5000).
 * Esperado (dono, posição em 21/12): P 17,000 un, 18700, custo médio exibido "11,00"; Q 5,000, 5000, "10,00".
 */

const scope = { tenantId: 'tenant-c5', companyId: 'empresa-a-c5' };
const MAIN = '20000000-0000-4000-8000-0000000000c5';
const STORE = '20000000-0000-4000-8000-0000000000c6';
const UNIT_1 = '11111111-1111-4111-8111-1111111111c5';
const P = '10000000-0000-4000-8000-0000000000c1';
const Q = '10000000-0000-4000-8000-0000000000c2';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');
const fakeTx = {} as unknown as DatabaseTransaction;

const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const access = (grants: EffectiveAccess['grants']): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
/** Vendedor (preset): vê o estoque, não vê custo. */
const SELLER = access([{ resource: 'inventory', actions: ['view'], ownOnly: false }, { resource: 'sales', actions: ['view'], ownOnly: true }]);
/** Comprador que aprova compras: vê custo (R-F5-08), não aprova inventário. */
const BUYER = access([{ resource: 'inventory', actions: ['view'], ownOnly: false }, { resource: 'purchases', actions: ['view', 'approve'], ownOnly: false }]);
const NO_INVENTORY = access([{ resource: 'sales', actions: ['view'], ownOnly: false }]);

async function ledgerScenario() {
  let instant = '2026-12-02T12:00:00.000Z';
  const ledgerRepository = new InMemoryStockLedgerRepository({ now: () => instant });
  ledgerRepository.seedProduct(scope, { productId: P, name: 'Produto P SINTETICO' });
  ledgerRepository.seedProduct(scope, { productId: Q, name: 'Produto Q SINTETICO' });
  ledgerRepository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  ledgerRepository.seedLocation(scope, { id: STORE, code: 'LOJA1', businessUnitId: UNIT_1, isDefaultForSales: true });
  const ledger = new StockLedgerService<unknown>(ledgerRepository, { today: () => '2026-12-21' });
  let key = 0;
  const post = (requests: Array<Omit<StockMovementRequest, 'effectKey' | 'reason'>>) => ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', requests.map((request) => ({
    reason: 'SINTETICO', effectKey: `c5:${key += 1}`, ...request,
  }))));
  await post([{ kind: 'purchase_receipt', productId: P, locationId: MAIN, lotId: null, qtyMilli: 10_000, valueCents: 10_000, origin: { kind: 'teste', id: 'r1' } }]);
  await post([{ kind: 'purchase_receipt', productId: P, locationId: MAIN, lotId: null, qtyMilli: 10_000, valueCents: 12_000, origin: { kind: 'teste', id: 'r2' } }]);
  await post([{ kind: 'purchase_receipt', productId: Q, locationId: STORE, lotId: null, qtyMilli: 5_000, valueCents: 5_000, origin: { kind: 'teste', id: 'r3' } }]);
  instant = '2026-12-05T15:00:00.000Z';
  const [sale] = await post([{ kind: 'sale_output', productId: P, locationId: MAIN, lotId: null, qtyMilli: 5_000, origin: { kind: 'venda', id: 'v1' } }]);
  instant = '2026-12-06T15:00:00.000Z';
  await post([{ kind: 'pos_sale', productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, origin: { kind: 'pdv', id: 'p1' } }]);
  instant = '2026-12-07T15:00:00.000Z';
  await post([{ kind: 'sale_reversal', productId: P, locationId: MAIN, lotId: null, qtyMilli: 5_000, reversesMovementId: sale!.id, origin: { kind: 'venda_cancelada', id: 'v1' } }]);
  instant = '2026-12-08T15:00:00.000Z';
  await post([{ kind: 'service_order_consume', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, origin: { kind: 'ordem_servico', id: 'os1', lineId: 'l1' } }]);
  // Depois da data da posição: não entra.
  instant = '2026-12-22T12:00:00.000Z';
  await post([{ kind: 'purchase_receipt', productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, valueCents: 999, origin: { kind: 'teste', id: 'r4' } }]);
  return ledgerRepository;
}

/** Leitor falso: as MESMAS somas do SQL (Σ razão até o fim da data, por depósito × lote × produto), sobre o razão em memória. */
async function memoryReader(options: { blind?: Array<{ locationId: string; productIds: string[] | null }> } = {}) {
  const ledger = await ledgerScenario();
  const analytics = new InMemoryInventoryAnalyticsRepository(ledger);
  const positionsCalls: InventoryPositionQuery[] = [];
  const inQuery = (query: InventoryPositionQuery) => (movement: ReturnType<typeof ledger.movements>[number]) => movement.locationId !== null
    && query.locationIds.includes(movement.locationId) && Date.parse(movement.createdAt) < query.endExclusive.getTime()
    && (query.productIds.length === 0 || query.productIds.includes(movement.productId));
  const reader: InventoryPositionReader = {
    async locations() {
      return ledger.locationRows(scope).map((row) => ({ id: row.id, code: row.code, name: `Depósito ${row.code} SINTETICO`, businessUnitId: row.businessUnitId }));
    },
    async positions(_tx, query) {
      positionsCalls.push(query);
      const sums = new Map<string, { locationId: string; lotId: string | null; productId: string; qtyMilli: number; valueCents: number }>();
      for (const movement of ledger.movements(scope).filter(inQuery(query))) {
        const key = `${movement.locationId}|${movement.lotId}|${movement.productId}`;
        const row = sums.get(key) ?? { locationId: movement.locationId!, lotId: movement.lotId, productId: movement.productId, qtyMilli: 0, valueCents: 0 };
        row.qtyMilli += movement.qtyMilli;
        row.valueCents += movement.valueCents;
        sums.set(key, row);
      }
      return [...sums.values()].filter((row) => row.qtyMilli !== 0 || row.valueCents !== 0);
    },
    async ledgerValue(_tx, query) {
      return ledger.movements(scope).filter(inQuery(query)).reduce((sum, movement) => sum + movement.valueCents, 0);
    },
    async companyValueAt(_tx, _scope, endExclusive) {
      const stored = [P, Q].reduce((sum, productId) => sum + (ledger.companyRow(scope, productId)?.valueCents ?? 0), 0);
      const after = ledger.movements(scope).filter((movement) => movement.locationId !== null && Date.parse(movement.createdAt) >= endExclusive.getTime())
        .reduce((sum, movement) => sum + movement.valueCents, 0);
      return stored - after;
    },
    async labels(_tx, _scope, ids) {
      const products = await ledger.loadProducts(undefined, scope, ids.productIds);
      return { products: new Map([...products].map(([id, row]) => [id, row.name])), lots: new Map() };
    },
    async blindCounts() {
      return options.blind ?? [];
    },
    analyticsBackend: () => ({ ...inMemoryInventoryAnalyticsBackend(analytics), blindCounts: async () => options.blind ?? [] }) as InventoryAnalyticsBackend<DatabaseTransaction>,
  };
  return { reader, ledger, analytics, positionsCalls };
}

const lookup = metricLookupOf([...METRIC_CATALOG, ...INVENTORY_METRICS]);

async function execute(query: Record<string, unknown> = {}, viewer: { access?: EffectiveAccess; units?: string[] } = {}, readerOptions: Parameters<typeof memoryReader>[0] = {}) {
  const built = await memoryReader(readerOptions);
  const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx: fakeTx, dataAsOf: AS_OF }) };
  const reportScope = reportScopeOf({ ...scope, actorId: 'u-teste', access: viewer.access ?? OWNER, memberBusinessUnitIds: viewer.units ?? [], timeZone: 'America/Sao_Paulo', now: NOW });
  const result = await runReport(createInventoryReport({ reader: built.reader, metricLookup: lookup }), reportScope, query, { executor, now: () => NOW, metricLookup: lookup });
  return Object.assign(result, { built });
}

describe('F6-C5: posição de estoque valorizada por depósito × lote', () => {
  it('posição em 21/12 (dono): P 17,000 un, 18700, custo médio exibido "11,00"; Q 5,000, 5000, "10,00"', async () => {
    const result = await execute({ data: '2026-12-21' });
    expect(result.reportKey).toBe(INVENTORY_REPORT_KEY);
    expect(result.rows.map((row) => [row.deposito, row.produtoId, row.quantidadeMilli, row.valorCents, row.custoMedioExibido])).toEqual([
      ['LOJA1 — Depósito LOJA1 SINTETICO', Q, 5_000, 5_000, '10,00'],
      ['PRINCIPAL — Depósito PRINCIPAL SINTETICO', P, 17_000, 18_700, '11,00'],
    ]);
    expect(result.totals).toEqual({ estoqueQuantidadeMilli: 22_000, estoqueValorCents: 23_700 });
    expect(result.restricted).toEqual([]);
    expect(result.partial).toBe(false);
  });

  it('conferência: valor do relatório = valor guardado por produto voltado à data = Σ razão (diferença 0)', async () => {
    const result = await execute({ data: '2026-12-21' });
    expect(result.reconciliation).toEqual([expect.objectContaining({ reportCents: 23_700, sourceCents: 23_700, differenceCents: 0,
      label: expect.stringContaining('valor guardado por produto') })]);
    // Com filtro de depósito, a conferência é com a soma do razão no recorte.
    const filtered = await execute({ data: '2026-12-21', depositoIds: MAIN });
    expect(filtered.reconciliation).toEqual([expect.objectContaining({ reportCents: 18_700, sourceCents: 18_700, differenceCents: 0, label: expect.stringContaining('recorte') })]);
  });

  it('a posição é na data: em 05/12 (depois da venda de Vendas e antes do estorno) P 15,000 / 16500', async () => {
    const result = await execute({ data: '2026-12-05', depositoIds: MAIN });
    expect(result.rows.map((row) => [row.quantidadeMilli, row.valorCents, row.custoMedioExibido])).toEqual([[15_000, 16_500, '11,00']]);
  });

  it('vendedor vê quantidade e não valor (valueCents null, custo restrito, sem conferência de valor)', async () => {
    const result = await execute({ data: '2026-12-21' }, { access: SELLER });
    const p = result.rows.find((row) => row.produtoId === P)!;
    expect(p).toMatchObject({ quantidadeMilli: 17_000, valorCents: null, custoMedioExibido: null });
    expect(result.totals.estoqueValorCents).toBeNull();
    expect(result.restricted).toEqual(['estoque_valor', 'estoque_custo_medio_exibido']);
    expect(result.reconciliation).toEqual([]);
    expect(result.limitations.join(' ')).toContain('Sem acesso a custo');
  });

  it('quem aprova compras vê custo (R-F5-08)', async () => {
    const result = await execute({ data: '2026-12-21' }, { access: BUYER, units: [UNIT_1] });
    expect(result.totals).toEqual({ estoqueQuantidadeMilli: 22_000, estoqueValorCents: 23_700 });
  });

  it('membro sem unidade não vê o depósito da unidade U1 (lista vazia = só depósitos sem unidade)', async () => {
    const result = await execute({ data: '2026-12-21' }, { access: SELLER, units: [] });
    expect(result.rows.map((row) => row.produtoId)).toEqual([P]);
    expect(result.built.positionsCalls.at(-1)!.locationIds).toEqual([MAIN]);
    expect(result.partial).toBe(true);
    // Pedir o depósito da U1 pelo filtro não o revela.
    const asked = await execute({ data: '2026-12-21', depositoIds: STORE }, { access: SELLER, units: [] });
    expect(asked.rows).toEqual([]);
  });

  it('contagem cega ativa: quem não aprova inventário não vê quantidade nem valor do produto em contagem, e os totais somem', async () => {
    const blind = [{ locationId: MAIN, productIds: [P] }];
    const buyer = await execute({ data: '2026-12-21' }, { access: BUYER, units: [UNIT_1] }, { blind });
    expect(buyer.rows.find((row) => row.produtoId === P)).toMatchObject({ quantidadeMilli: null, valorCents: null, custoMedioExibido: null, contagemCega: true, custoRestrito: false });
    expect(buyer.rows.find((row) => row.produtoId === Q)).toMatchObject({ quantidadeMilli: 5_000, valorCents: 5_000, contagemCega: false });
    // J2-D1: quem não vê custo tem o valor vazio pelo acesso, não pela contagem.
    const seller = await execute({ data: '2026-12-21' }, { access: SELLER, units: [UNIT_1] }, { blind });
    expect(seller.rows.find((row) => row.produtoId === P)).toMatchObject({ quantidadeMilli: null, contagemCega: true, custoRestrito: true });
    expect(buyer.totals).toEqual({ estoqueQuantidadeMilli: null, estoqueValorCents: null });
    expect(buyer.reconciliation).toEqual([]);
    expect(buyer.partial).toBe(true);
    // FIX-AUD-W8: na página em que nenhuma linha está em contagem, o sinal do conjunto inteiro continua.
    const clear = String(buyer.rows.findIndex((row) => !row.contagemCega) + 1);
    const page = await execute({ data: '2026-12-21', page: clear, pageSize: '1' }, { access: BUYER, units: [UNIT_1] }, { blind });
    expect(page.rows.map((row) => row.contagemCega)).toEqual([false]);
    expect(page.totals.estoqueQuantidadeMilli).toBeNull();
    expect(page.blindCount).toBe(true);
    // O dono vê tudo mesmo com a contagem aberta.
    const owner = await execute({ data: '2026-12-21' }, {}, { blind });
    expect(owner.totals.estoqueQuantidadeMilli).toBe(22_000);
    expect(owner).not.toHaveProperty('blindCount');
  });

  it('ABC e reposição iguais aos do serviço da F5-B7 (/api/inventory/v2/analytics/abc) no mesmo retrato', async () => {
    const result = await execute({ preset: 'personalizado', from: '2026-12-01', to: '2026-12-21', incluirAnalises: 'true' });
    const service = new InventoryAnalyticsService({ backend: inMemoryInventoryAnalyticsBackend(result.built.analytics), now: () => NOW });
    const abc = await service.abc({ scope, canViewCost: true, visible: () => true }, { from: '2026-12-01', to: '2026-12-21', page: 1, pageSize: 200 });
    const expected = new Map(abc.items.map((item) => [item.productId, item.cls]));
    expect(result.rows.map((row) => [row.produtoId, row.curvaAbc])).toEqual(result.rows.map((row) => [row.produtoId, expected.get(row.produtoId)]));
    const turnover = await service.turnover({ scope, canViewCost: true, visible: () => true }, { from: '2026-12-01', to: '2026-12-21', page: 1, pageSize: 200 });
    const turns = new Map(turnover.items.map((item) => [item.productId, 'turnsByQuantity' in item ? item.turnsByQuantity ?? null : null]));
    expect(result.rows.map((row) => [row.produtoId, row.giroQuantidade])).toEqual(result.rows.map((row) => [row.produtoId, turns.get(row.produtoId)?.replace('.', ',')]));
    expect(result.rows.find((row) => row.produtoId === P)!.giroQuantidade).not.toBeNull();
    // Consumo de P no período: Vendas 5500 − estorno 5500 + PDV 1100 + OS 2200 = 3300 (> 0, classe A); Q sem consumo = C.
    expect(result.rows.find((row) => row.produtoId === P)!.curvaAbc).toBe('A');
    expect(result.rows.find((row) => row.produtoId === Q)!.curvaAbc).toBe('C');
    expect(result.columns.map((column) => column.key)).toContain('curvaAbc');
  });

  it('F6-FIX-PERF: a soma pesada por produto é lida UMA vez por execução (ABC, giro e reposição usam a mesma); outra execução lê de novo', async () => {
    const analysis = { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21', incluirAnalises: 'true' };
    const spy = vi.spyOn(InMemoryInventoryAnalyticsRepository.prototype, 'productAggregates');
    try {
      const first = await execute(analysis);
      expect(spy).toHaveBeenCalledTimes(1);
      expect((await execute(analysis)).rows).toEqual(first.rows);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });
  it('F6-FIX-PERF: a leitura guardada não atravessa empresa, período, depósito, produto nem execução', async () => {
    const calls: string[] = [];
    const backend = {
      ...inMemoryInventoryAnalyticsBackend((await memoryReader()).analytics),
      repository: { productAggregates: async (_tx: unknown, target: { companyId: string }, query: object) => { calls.push(`${target.companyId} ${JSON.stringify(query)}`); return []; } },
    } as unknown as InventoryAnalyticsBackend<undefined>;
    const base = { locationIds: ['d1', 'd2'], fromInstant: '2026-12-01T03:00:00.000Z', toInstantExclusive: '2026-12-22T03:00:00.000Z', today: '2026-12-21', limit: 10 };
    const different: Array<[typeof scope, typeof base & { productId?: string }]> = [
      [scope, base], [{ ...scope, companyId: 'outra' }, base], [{ ...scope, tenantId: 'outro' }, base], [scope, { ...base, locationIds: ['d1'] }], [scope, { ...base, productId: 'p1' }],
      [scope, { ...base, fromInstant: '2026-11-01T03:00:00.000Z' }], [scope, { ...base, toInstantExclusive: '2026-12-21T03:00:00.000Z' }], [scope, { ...base, today: '2026-12-22' }], [scope, { ...base, limit: 11 }],
    ];
    const run = analyticsBackendOfRun(backend).repository;
    for (const [target, query] of [...different, ...different]) await run.productAggregates(undefined, target, query);
    expect(calls).toHaveLength(different.length);
    await analyticsBackendOfRun(backend).repository.productAggregates(undefined, scope, base);
    expect(calls).toHaveLength(different.length + 1);
  });
  it('perfil sem inventory.view: o relatório nega no acesso (a rota responde 403 antes de ler a consulta)', () => {
    expect(inventoryReport.access('u', NO_INVENTORY).allowed).toBe(false);
    expect(inventoryReport.access('u', SELLER).allowed).toBe(true);
  });

  it('data da posição depois de hoje → 422; data inválida → 422; filtro fora do formato → 400', async () => {
    await expect(execute({ data: '2026-12-22' })).rejects.toMatchObject({ code: 'REPORT_PERIOD_INVALID', statusCode: 422 });
    await expect(execute({ data: '2026-02-30' })).rejects.toMatchObject({ code: 'REPORT_PERIOD_INVALID' });
    await expect(execute({ depositoIds: 'nao-e-uuid' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    await expect(execute({ incluirAnalises: 'sim' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
  });

  it('custo médio exibido: NBR 5891 com até 4 casas, no formato brasileiro (J2-D4); quantidade zero ou negativa, ou valor negativo, sem custo', () => {
    expect(averageCostText(18_700, 17_000)).toBe('11,00');
    expect(averageCostText(1, 3_000)).toBe('0,0033');
    expect(averageCostText(10_000, 3_000)).toBe('33,3333');
    expect(averageCostText(5, 4_000_000)).toBe('0,00');
    expect(averageCostText(100, 0)).toBeNull();
    expect(averageCostText(100, -1_000)).toBeNull();
    expect(averageCostText(-1, 1_000)).toBeNull();
  });

  it('envelope: métricas com base posição, colunas tipadas e o catálogo inteiro válido', async () => {
    const result = await execute({ data: '2026-12-21' });
    expect(result.metrics).toEqual(['estoque_quantidade', 'estoque_valor', 'estoque_custo_medio_exibido']);
    expect(result.metricBases).toEqual({ estoque_quantidade: 'posicao', estoque_valor: 'posicao', estoque_custo_medio_exibido: 'posicao' });
    expect(result.columns.find((column) => column.key === 'valorCents')).toMatchObject({ kind: 'centavos', metricKey: 'estoque_valor' });
    expect(validateCatalog([...METRIC_CATALOG.filter((metric) => !INVENTORY_METRICS.some((own) => own.key === metric.key)), ...INVENTORY_METRICS])).toEqual([]);
    expect(() => assertLibrary([inventoryReport as unknown as AnyLibraryReport])).not.toThrow();
  });
});
