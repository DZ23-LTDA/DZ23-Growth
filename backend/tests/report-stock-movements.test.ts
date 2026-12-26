import { describe, expect, it } from 'vitest';

import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { STOCK_MOVEMENTS_METRICS } from '../api/src/reports/catalog/metrics/movimentacoes-estoque.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { assertLibrary, metricLookupOf, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { inventoryReport } from '../api/src/reports/library/inventory.report.js';
import { STOCK_MOVEMENTS_REPORT_KEY, createStockMovementsReport, stockMovementsReport } from '../api/src/reports/library/stock-movements.report.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { AnyLibraryReport, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { StockMovementsQuery, StockMovementsReader } from '../api/src/reports/library/stock-movements.reader.js';

/*
 * F6-C7 (R-F6-22): "Movimentações de estoque" pelo MOTOR (`runReport`), sobre o razão em memória da F5 (`StockLedgerService`:
 * custo médio de verdade). O leitor falso repete as somas e a ordem do SQL de `stock-movements.reader.ts`; o Postgres real
 * está em `f6-relatorio-movimentacoes-estoque.integration.test.ts`.
 *
 * Asserções da antiga FIX-O13B (`src/pages/fix-o13b-relatorio-movimentos-contagem-cega.test.tsx`) refeitas aqui: a linha em
 * contagem cega vem oculta (`quantidade: null`, `contagemCega: true`), a outra traz o número; colunas produto, tipo,
 * quantidade, motivo e data. O texto "Oculto (contagem cega)" no arquivo está em `report-export-hidden-cells.test.ts`.
 *
 * Cenário (empresa A, fuso America/Sao_Paulo, período 01 a 21/12/2026):
 *   antes: 28/11 P entra 10,000 por 10000;
 *   02/12 P entra 10,000 por 12000 (20,000 / 22000) · 03/12 Q (depósito LOJA1, unidade U1) entra 5,000 por 5000 ·
 *   05/12 P venda 5,000 (−5500) · 06/12 P PDV 1,000 (−1100) · 07/12 P estorno da venda 5,000 (+5500) ·
 *   08/12 P ajuste de falta 0,500 (−550) · 21/12 23h30 em Brasília (22/12 02h30 UTC) Q entra 1,000 por 1000;
 *   depois: 22/12 00h em Brasília Q entra 9,000 (fora).
 * Entrou 21,000; saiu 6,500; variação 14,500; valor 16350. 4 entradas, 2 saídas, 1 ajuste.
 */

const scope = { tenantId: 'tenant-c7', companyId: 'empresa-a-c7' };
const MAIN = '20000000-0000-4000-8000-0000000000d5';
const STORE = '20000000-0000-4000-8000-0000000000d6';
const UNIT_1 = '11111111-1111-4111-8111-1111111111d5';
const P = '10000000-0000-4000-8000-0000000000d1';
const Q = '10000000-0000-4000-8000-0000000000d2';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');
const PERIOD = { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21' };
const fakeTx = {} as unknown as DatabaseTransaction;

const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const access = (grants: EffectiveAccess['grants']): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
/** Vê o estoque; não vê custo nem aprova inventário. */
const STOCK_VIEWER = access([{ resource: 'inventory', actions: ['view'], ownOnly: false }]);
/** Aprova compras: vê custo (R-F5-08), mas não aprova inventário. */
const BUYER = access([{ resource: 'inventory', actions: ['view'], ownOnly: false }, { resource: 'purchases', actions: ['view', 'approve'], ownOnly: false }]);
const APPROVER = access([{ resource: 'inventory', actions: ['view', 'approve'], ownOnly: false }]);
const OWN_ONLY = access([{ resource: 'inventory', actions: ['view'], ownOnly: true }]);
const NO_INVENTORY = access([{ resource: 'sales', actions: ['view'], ownOnly: false }]);

async function ledgerScenario() {
  let instant = '2026-11-28T12:00:00.000Z';
  const repository = new InMemoryStockLedgerRepository({ now: () => instant });
  repository.seedProduct(scope, { productId: P, name: 'Farinha SINTETICO' });
  repository.seedProduct(scope, { productId: Q, name: 'Açúcar SINTETICO' });
  repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  repository.seedLocation(scope, { id: STORE, code: 'LOJA1', businessUnitId: UNIT_1, isDefaultForSales: true });
  const ledger = new StockLedgerService<unknown>(repository, { today: () => '2026-12-21' });
  let key = 0;
  const post = async (at: string, reason: string, request: Omit<StockMovementRequest, 'effectKey' | 'reason' | 'origin' | 'lotId'>) => {
    instant = at;
    const [row] = await repository.transaction((tx) => ledger.post(tx, scope, 'teste', [{ lotId: null, origin: { kind: 'teste', id: `o${key}` }, reason, effectKey: `c7:${key += 1}`, ...request }]));
    return row!;
  };
  await post('2026-11-28T12:00:00.000Z', 'Compra anterior SINTETICO', { kind: 'purchase_receipt', productId: P, locationId: MAIN, qtyMilli: 10_000, valueCents: 10_000 });
  await post('2026-12-02T12:00:00.000Z', 'Compra SINTETICO', { kind: 'purchase_receipt', productId: P, locationId: MAIN, qtyMilli: 10_000, valueCents: 12_000 });
  await post('2026-12-03T12:00:00.000Z', 'Compra loja SINTETICO', { kind: 'purchase_receipt', productId: Q, locationId: STORE, qtyMilli: 5_000, valueCents: 5_000 });
  const sale = await post('2026-12-05T15:00:00.000Z', 'Venda SINTETICO', { kind: 'sale_output', productId: P, locationId: MAIN, qtyMilli: 5_000 });
  await post('2026-12-06T15:00:00.000Z', 'Caixa SINTETICO', { kind: 'pos_sale', productId: P, locationId: MAIN, qtyMilli: 1_000 });
  await post('2026-12-07T15:00:00.000Z', 'Estorno SINTETICO', { kind: 'sale_reversal', productId: P, locationId: MAIN, qtyMilli: 5_000, reversesMovementId: sale.id });
  await post('2026-12-08T15:00:00.000Z', 'Quebra SINTETICO', { kind: 'adjustment', direction: 'out', productId: P, locationId: MAIN, qtyMilli: 500 });
  await post('2026-12-22T02:30:00.000Z', 'Compra da noite SINTETICO', { kind: 'purchase_receipt', productId: Q, locationId: STORE, qtyMilli: 1_000, valueCents: 1_000 });
  await post('2026-12-22T03:00:00.000Z', 'Fora do período SINTETICO', { kind: 'purchase_receipt', productId: Q, locationId: STORE, qtyMilli: 9_000, valueCents: 9_000 });
  return repository;
}

type Blind = Array<{ locationId: string; productIds: string[] | null }>;
type Stored = ReturnType<InMemoryStockLedgerRepository['movements']>[number];

async function memoryReader(options: { blind?: Blind; legacy?: boolean } = {}) {
  const ledger = await ledgerScenario();
  const movements: Stored[] = [...ledger.movements(scope)];
  if (options.legacy) {
    movements.push({ ...movements[0]!, id: '00000000-0000-4000-8000-00000000001e', kind: 'entry', locationId: null, businessUnitId: null, qtyMilli: 3_000, valueCents: 0,
      reason: 'Legado SINTETICO', createdAt: '2026-12-01T12:00:00.000Z' });
  }
  const calls: StockMovementsQuery[] = [];
  const matches = (query: StockMovementsQuery) => (row: Stored) => {
    const at = Date.parse(row.createdAt);
    const place = row.locationId === null
      ? query.legacy !== 'nenhum' && (query.legacy === 'todos' || row.businessUnitId === null || query.legacy.businessUnitIds.includes(row.businessUnitId))
      : query.locationIds.includes(row.locationId);
    return place && at >= query.start.getTime() && at < query.endExclusive.getTime()
      && (query.productIds.length === 0 || query.productIds.includes(row.productId)) && (query.kinds === null || query.kinds.includes(row.kind));
  };
  const reader: StockMovementsReader = {
    async locations() {
      return ledger.locationRows(scope).map((row) => ({ id: row.id, code: row.code, name: `Depósito ${row.code} SINTETICO`, businessUnitId: row.businessUnitId }));
    },
    async labels(_tx, _scope, ids) {
      const products = await ledger.loadProducts(undefined, scope, ids.productIds);
      return { products: new Map([...products].map(([id, row]) => [id, row.name])), lots: new Map() };
    },
    async ledgerValue(_tx, query) {
      return movements.filter((row) => row.locationId !== null && query.locationIds.includes(row.locationId) && Date.parse(row.createdAt) < query.endExclusive.getTime()
        && (query.productIds.length === 0 || query.productIds.includes(row.productId))).reduce((sum, row) => sum + row.valueCents, 0);
    },
    async companyValueAt(_tx, _scope, endExclusive) {
      const stored = [P, Q].reduce((sum, productId) => sum + (ledger.companyRow(scope, productId)?.valueCents ?? 0), 0);
      return stored - movements.filter((row) => row.locationId !== null && Date.parse(row.createdAt) >= endExclusive.getTime()).reduce((sum, row) => sum + row.valueCents, 0);
    },
    async blindCounts() {
      return options.blind ?? [];
    },
    async summary(_tx, query) {
      calls.push(query);
      const rows = movements.filter(matches(query));
      const placed = rows.filter((row) => row.locationId !== null);
      const sum = (list: Stored[], pick: (row: Stored) => number) => list.reduce((total, row) => total + pick(row), 0);
      return {
        total: rows.length,
        inbound: rows.filter((row) => query.kindGroups.entrada.includes(row.kind)).length,
        outbound: rows.filter((row) => query.kindGroups.saida.includes(row.kind)).length,
        adjustments: rows.filter((row) => query.kindGroups.ajuste.includes(row.kind)).length,
        legacy: rows.length - placed.length,
        hidden: rows.filter((row) => query.hiddenProductIds === 'all' || query.hiddenProductIds.includes(row.productId)).length,
        inQtyMilli: sum(placed.filter((row) => row.qtyMilli > 0), (row) => row.qtyMilli),
        outQtyMilli: sum(placed.filter((row) => row.qtyMilli < 0), (row) => -row.qtyMilli),
        valueCents: sum(placed, (row) => row.valueCents),
      };
    },
    async page(_tx, query, window) {
      return movements.filter(matches(query))
        .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || (left.id < right.id ? -1 : 1))
        .slice(window.offset, window.offset + window.limit)
        .map((row) => ({ id: row.id, productId: row.productId, locationId: row.locationId, kind: row.kind, qtyMilli: row.qtyMilli, valueCents: row.valueCents, reason: row.reason, createdAt: new Date(row.createdAt) }));
    },
  };
  return { reader, calls };
}

const lookup = metricLookupOf([...METRIC_CATALOG, ...STOCK_MOVEMENTS_METRICS]);
const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx: fakeTx, dataAsOf: AS_OF }) };

async function execute(query: Record<string, unknown> = {}, viewer: { access?: EffectiveAccess; units?: string[] } = {}, options: Parameters<typeof memoryReader>[0] = {},
  change: (reader: StockMovementsReader) => StockMovementsReader = (reader) => reader) {
  const built = await memoryReader(options);
  const reportScope = reportScopeOf({ ...scope, actorId: 'u-teste', access: viewer.access ?? OWNER, memberBusinessUnitIds: viewer.units ?? [], timeZone: 'America/Sao_Paulo', now: NOW });
  const result = await runReport(createStockMovementsReport({ reader: change(built.reader), metricLookup: lookup }), reportScope, { ...PERIOD, ...query }, { executor, now: () => NOW, metricLookup: lookup });
  return Object.assign(result, { calls: built.calls });
}

const TOTALS = {
  movimentacoes_estoque_total: 7, movimentacoes_estoque_entradas: 4, movimentacoes_estoque_saidas: 2, movimentacoes_estoque_ajustes: 1,
  movimentacoes_estoque_quantidade_entrou: 21_000, movimentacoes_estoque_quantidade_saiu: 6_500, movimentacoes_estoque_quantidade_variacao: 14_500,
};
const QUANTITY_KEYS = ['movimentacoes_estoque_quantidade_entrou', 'movimentacoes_estoque_quantidade_saiu', 'movimentacoes_estoque_quantidade_variacao'];

describe('F6-C7: movimentações de estoque por período', () => {
  it('lista o período no fuso da empresa, mais recente primeiro, com produto, tipo, quantidade, motivo, data e depósito', async () => {
    const result = await execute();
    expect(result.reportKey).toBe('movimentacoes_estoque');
    expect(STOCK_MOVEMENTS_REPORT_KEY).toBe('movimentacoes_estoque');
    expect(result.rows.map((row) => [row.data, row.produto, row.tipo, row.quantidade, row.motivo, row.contagemCega])).toEqual([
      ['2026-12-21', 'Açúcar SINTETICO', 'Entrada', 1_000, 'Compra da noite SINTETICO', false],
      ['2026-12-08', 'Farinha SINTETICO', 'Ajuste', -500, 'Quebra SINTETICO', false],
      ['2026-12-07', 'Farinha SINTETICO', 'Entrada', 5_000, 'Estorno SINTETICO', false],
      ['2026-12-06', 'Farinha SINTETICO', 'Saída', 1_000, 'Caixa SINTETICO', false],
      ['2026-12-05', 'Farinha SINTETICO', 'Saída', 5_000, 'Venda SINTETICO', false],
      ['2026-12-03', 'Açúcar SINTETICO', 'Entrada', 5_000, 'Compra loja SINTETICO', false],
      ['2026-12-02', 'Farinha SINTETICO', 'Entrada', 10_000, 'Compra SINTETICO', false],
    ]);
    expect(result.rows[0]!.deposito).toBe('LOJA1 — Depósito LOJA1 SINTETICO');
    expect(result.columns.map((column) => [column.key, column.kind])).toEqual([
      ['data', 'data'], ['produto', 'texto'], ['tipo', 'texto'], ['deposito', 'texto'], ['quantidade', 'milesimos'], ['valorCents', 'centavos'], ['motivo', 'texto'],
    ]);
  });

  it('totais: 4 entradas, 2 saídas, 1 ajuste; entrou 21,000, saiu 6,500, variação 14,500; valor 16350 para o dono', async () => {
    const result = await execute();
    expect(result.totals).toEqual({ ...TOTALS, estoque_valor_movimentado: 16_350 });
    expect(result.partial).toBe(false);
    expect(result.restricted).toEqual([]);
  });

  it('conferência: valor do período = diferença do saldo do razão entre o começo e o fim (inteiro e por depósito), diferença 0', async () => {
    const whole = await execute();
    expect(whole.reconciliation).toEqual([expect.objectContaining({ reportCents: 16_350, sourceCents: 16_350, differenceCents: 0, source: expect.stringContaining('Valor guardado por produto') })]);
    const filtered = await execute({ depositoIds: MAIN });
    expect(filtered.reconciliation).toEqual([expect.objectContaining({ reportCents: 10_350, sourceCents: 10_350, differenceCents: 0 })]);
    // Com filtro de tipo, a soma não é diferença de saldo: sem conferência, com o motivo escrito.
    const byType = await execute({ tipo: 'entrada' });
    expect(byType.reconciliation).toEqual([]);
    expect(byType.limitations.join(' ')).toContain('filtro de tipo');
  });

  it('saldo guardado diferente do razão aparece como diferença, nunca escondida', async () => {
    const result = await execute({}, {}, {}, (reader) => ({ ...reader, companyValueAt: async (tx, where, end) => await reader.companyValueAt(tx, where, end) + 7 }));
    expect(result.reconciliation[0]).toMatchObject({ reportCents: 16_350, sourceCents: 16_357, differenceCents: -7 });
  });

  it('filtros por tipo e por produto; página do servidor com ordem estável e o total de linhas do período', async () => {
    expect((await execute({ tipo: 'saida' })).rows.map((row) => row.quantidade)).toEqual([1_000, 5_000]);
    expect((await execute({ tipo: 'ajuste' })).totals).toMatchObject({ movimentacoes_estoque_total: 1, movimentacoes_estoque_ajustes: 1 });
    expect((await execute({ produtoIds: Q })).rows.map((row) => row.produtoId)).toEqual([Q, Q]);
    // O cenário é refeito a cada execução (ids novos): o motivo identifica o movimento.
    const all = (await execute()).rows.map((row) => row.motivo);
    const pages: Array<string | null> = [];
    for (const page of ['1', '2', '3']) {
      const result = await execute({ page, pageSize: '3' });
      expect(result.page).toMatchObject({ page: Number(page), pageSize: 3, total: 7 });
      expect(result.totals).toMatchObject(TOTALS);
      pages.push(...result.rows.map((row) => row.motivo));
    }
    expect(pages).toEqual(all);
  });

  it('sem acesso a custo: nenhuma coluna, linha, total ou conferência de valor', async () => {
    const result = await execute({}, { access: STOCK_VIEWER, units: [UNIT_1] });
    expect(result.columns.map((column) => column.key)).not.toContain('valorCents');
    expect(result.rows.every((row) => row.valorCents === null)).toBe(true);
    expect(result.totals).toEqual({ ...TOTALS, estoque_valor_movimentado: null });
    expect(result.restricted).toEqual(['estoque_valor_movimentado']);
    expect(result.reconciliation).toEqual([]);
  });

  it('unidade: lista vazia = só depósito sem unidade; pedir o depósito da U1 não o revela', async () => {
    const result = await execute({}, { access: STOCK_VIEWER, units: [] });
    expect(new Set(result.rows.map((row) => row.produtoId))).toEqual(new Set([P]));
    expect(result.partial).toBe(true);
    expect(result.calls.at(-1)).toMatchObject({ locationIds: [MAIN], legacy: { businessUnitIds: [] } });
    const asked = await execute({ depositoIds: STORE }, { access: STOCK_VIEWER, units: [] });
    expect(asked.rows).toEqual([]);
    expect(asked.totals).toMatchObject({ movimentacoes_estoque_total: 0 });
  });

  it('movimento antigo sem depósito aparece na lista e fica fora dos totais de quantidade, com o motivo', async () => {
    const result = await execute({}, {}, { legacy: true });
    expect(result.rows.at(-1)).toMatchObject({ deposito: 'Sem depósito (movimento antigo)', quantidade: 3_000, tipo: 'Entrada', motivo: 'Legado SINTETICO' });
    expect(result.totals).toMatchObject({ ...TOTALS, movimentacoes_estoque_total: 8, movimentacoes_estoque_entradas: 5 });
    expect(result.limitations.join(' ')).toContain('sem depósito');
    expect((await execute({ depositoIds: MAIN }, {}, { legacy: true })).rows.some((row) => row.depositoId === null)).toBe(false);
  });
});

describe('F6-C7: contagem cega (FIX-O13B refeita no servidor)', () => {
  const blind: Blind = [{ locationId: MAIN, productIds: [P] }];

  it('quem não aprova inventário: a linha em contagem vem com quantidade null e contagemCega true; a outra traz o número', async () => {
    for (const viewer of [STOCK_VIEWER, BUYER]) {
      const result = await execute({}, { access: viewer, units: [UNIT_1] }, { blind });
      const hidden = result.rows.filter((row) => row.produtoId === P);
      expect(hidden).toHaveLength(5);
      for (const row of hidden) expect(row).toMatchObject({ quantidade: null, contagemCega: true, valorCents: null });
      expect(result.rows.filter((row) => row.produtoId === Q).map((row) => [row.quantidade, row.contagemCega])).toEqual([[1_000, false], [5_000, false]]);
    }
  });

  it('nenhum total nem conferência deixa deduzir: quantidades e valor vazios, com o motivo; as contagens de movimentos ficam', async () => {
    const result = await execute({}, { access: BUYER, units: [UNIT_1] }, { blind });
    for (const key of [...QUANTITY_KEYS, 'estoque_valor_movimentado']) {
      expect(result.totals[key], key).toBeNull();
      expect(result.restricted, key).toContain(key);
    }
    expect(result.totals).toMatchObject({ movimentacoes_estoque_total: 7, movimentacoes_estoque_entradas: 4, movimentacoes_estoque_saidas: 2, movimentacoes_estoque_ajustes: 1 });
    expect(result.reconciliation).toEqual([]);
    expect(result.partial).toBe(true);
    expect(result.limitations.join(' ')).toContain('Contagem cega em andamento');
  });

  it('a linha oculta em OUTRA página também esvazia o total, e a comparação não traz a quantidade', async () => {
    const result = await execute({ page: '1', pageSize: '1', comparison: 'periodo_anterior' }, { access: STOCK_VIEWER, units: [UNIT_1] }, { blind });
    expect(result.rows.map((row) => row.contagemCega)).toEqual([false]);
    // FIX-AUD-W8: a tela só recebe esta página; o sinal é do conjunto inteiro.
    expect(result.blindCount).toBe(true);
    for (const key of QUANTITY_KEYS) {
      expect(result.totals[key], key).toBeNull();
      expect(result.totalsComparison, key).not.toHaveProperty(key);
    }
  });

  it('contagem num depósito que a pessoa não vê também esconde o produto (saldo da empresa, FIX-O11A)', async () => {
    const result = await execute({}, { access: STOCK_VIEWER, units: [] }, { blind: [{ locationId: STORE, productIds: [P] }] });
    expect(result.rows.every((row) => row.quantidade === null && row.contagemCega)).toBe(true);
  });

  it('depósito inteiro em contagem esconde todos; sem a porta das contagens, tudo oculto (falha fechada)', async () => {
    const whole = await execute({}, { access: STOCK_VIEWER, units: [UNIT_1] }, { blind: [{ locationId: STORE, productIds: null }] });
    expect(whole.rows.every((row) => row.quantidade === null && row.contagemCega)).toBe(true);
    const closed = await execute({}, { access: STOCK_VIEWER, units: [UNIT_1] }, {}, (reader) => ({ ...reader, blindCounts: undefined }));
    expect(closed.rows.every((row) => row.quantidade === null && row.contagemCega)).toBe(true);
    expect(closed.totals.movimentacoes_estoque_quantidade_variacao).toBeNull();
  });

  it('o dono e quem aprova inventário veem tudo durante a contagem; sem linha oculta no recorte, o total aparece', async () => {
    for (const viewer of [OWNER, APPROVER]) {
      const result = await execute({}, { access: viewer, units: [UNIT_1] }, { blind });
      expect(result.totals).toMatchObject(TOTALS);
      expect(result.rows.some((row) => row.contagemCega)).toBe(false);
      expect(result).not.toHaveProperty('blindCount');
    }
    // Quem vê custo sem aprovar inventário recebe o valor quando nada está em contagem.
    expect((await execute({}, { access: BUYER, units: [UNIT_1] })).totals).toEqual({ ...TOTALS, estoque_valor_movimentado: 16_350 });
    const onlyQ = await execute({ produtoIds: Q }, { access: STOCK_VIEWER, units: [UNIT_1] }, { blind });
    expect(onlyQ.totals.movimentacoes_estoque_quantidade_variacao).toBe(6_000);
  });
});

describe('F6-C7: acesso, filtros e catálogo', () => {
  it('acesso do relatório de estoque; só "só os seus" → 403 (movimento não tem dono, como no extrato)', () => {
    for (const viewer of [OWNER, STOCK_VIEWER, BUYER, APPROVER, NO_INVENTORY]) {
      expect(stockMovementsReport.access('u', viewer)).toEqual(inventoryReport.access('u', viewer));
    }
    expect(stockMovementsReport.access('u', NO_INVENTORY)).toMatchObject({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    expect(stockMovementsReport.access('u', OWN_ONLY)).toMatchObject({ allowed: false, code: 'ACCESS_OWN_ONLY' });
    expect(stockMovementsReport.module).toBe(inventoryReport.module);
  });

  it('filtro fora do formato → 400', async () => {
    for (const query of [{ tipo: 'transferencia' }, { depositoIds: 'nao-e-uuid' }, { produtoIds: 'x' }, { desconhecido: '1' }]) {
      await expect(execute(query)).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    }
  });

  it('métricas com base movimento; catálogo inteiro válido; relatório aceito pela biblioteca', async () => {
    const result = await execute();
    expect(new Set(Object.values(result.metricBases))).toEqual(new Set(['movimento']));
    expect(Object.keys(result.totals).sort()).toEqual([...result.metrics].sort());
    expect(validateCatalog([...METRIC_CATALOG.filter((metric) => !STOCK_MOVEMENTS_METRICS.some((own) => own.key === metric.key)), ...STOCK_MOVEMENTS_METRICS])).toEqual([]);
    expect(() => assertLibrary([stockMovementsReport as unknown as AnyLibraryReport])).not.toThrow();
  });
});
