import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { PURCHASES_METRICS } from '../api/src/reports/catalog/metrics/compras.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { assertLibrary, runReport, reportScopeOf } from '../api/src/reports/engine/index.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import { postgresPurchasesReader } from '../api/src/reports/library/purchases.reader.js';
import { createPurchasesReport, openAmountCents, purchasesReport, PURCHASES_REPORT_KEY } from '../api/src/reports/library/purchases.report.js';

import type { SQL } from 'drizzle-orm';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor, ReportReadInput } from '../api/src/reports/engine/index.js';
import type {
  PurchasesAmountFact,
  PurchasesOpenLineFact,
  PurchasesOrderFact,
  PurchasesReader,
  PurchasesReaderQuery,
} from '../api/src/reports/library/purchases.reader.js';
import type { ReportRunContext } from '../api/src/reports/types.js';

/*
 * F6-C1 (REQ-F6-004, REQ-F6-034, REQ-F6-023): relatório de compras — composição, acesso, filtros, conferência e
 * comparação, com um leitor falso que devolve os fatos do cenário SINTETICO do plano. A soma de verdade no Postgres
 * (pedido cancelado, unidade, "só os seus", fuso, isolamento) está em `f6-relatorio-compras.integration.test.ts`.
 *
 * JUNCAO-W2: o relatório roda PELO MOTOR da B2 (`runReport`): o motor resolve período, comparação e página no fuso da
 * empresa, chama `run` (e de novo no período de comparação, no mesmo `tx`) e confere o envelope (`assertReportResult`).
 * Executor de leitura falso (sem banco): entrega o `tx` falso e o instante do retrato.
 *
 * Cenário SINTETICO (empresa A, "Fornecedor SINTETICO A", período 2026-12-01..2026-12-21): pedido emitido em 02/12 com
 * P1 10 un × R$ 50,00 (50000) e P2 5 un × R$ 100,00 (50000) = 100000, aprovado; recebimento R1 em 03/12 de P1 10 un =
 * 50000; recebimento R2 em 23/12 de P2 (fora do período); devolução em 10/12 de P1 2 un = 10000 (custo da entrada).
 * Esperado: pedidos 1, valor 100000, entradas 50000, devolvido 10000, entradas líquidas 40000, em aberto 50000.
 */

const SUPPLIER = 'a0000000-0000-4000-8000-00000000000a';
const P1 = 'b0000000-0000-4000-8000-0000000000a1';
const P2 = 'b0000000-0000-4000-8000-0000000000a2';
const ACTOR = 'u-comprador';

const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const access = (grants: EffectiveAccess['grants']): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const BUYER = access([{ resource: 'purchases', actions: ['view'], ownOnly: false }]);
const OWN_ONLY_BUYER = access([{ resource: 'purchases', actions: ['view'], ownOnly: true }]);
const NO_PURCHASES = access([{ resource: 'sales', actions: ['view'], ownOnly: false }, { resource: 'reports', actions: ['view'], ownOnly: false }]);

/** Leitor falso: os fatos do cenário no período atual; nada no período anterior (antes de 01/12). */
function scenarioReader(options: { ledgerNetCents?: number } = {}): PurchasesReader & { queries: PurchasesReaderQuery[] } {
  const queries: PurchasesReaderQuery[] = [];
  const inScenario = (q: PurchasesReaderQuery) => q.end.getTime() > Date.parse('2026-12-02T03:00:00.000Z');
  const byGroup = <T>(q: PurchasesReaderQuery, total: T[], supplier: T[], product: T[], month: T[]): T[] => {
    queries.push(q);
    if (!inScenario(q)) return [];
    return q.groupBy === 'total' ? total : q.groupBy === 'fornecedor' ? supplier : q.groupBy === 'produto' ? product : month;
  };
  const entriesInPeriod = (q: PurchasesReaderQuery) => q.start.getTime() <= Date.parse('2026-12-03T15:00:00.000Z');
  return {
    queries,
    async orders(_tx, q): Promise<PurchasesOrderFact[]> {
      return byGroup(q,
        [{ key: '', ordersIssued: 1, orderValueCents: 100000 }],
        [{ key: SUPPLIER, ordersIssued: 1, orderValueCents: 100000 }],
        [{ key: P1, ordersIssued: 1, orderValueCents: 50000 }, { key: P2, ordersIssued: 1, orderValueCents: 50000 }],
        [{ key: '2026-12', ordersIssued: 1, orderValueCents: 100000 }]);
    },
    async entries(_tx, q): Promise<PurchasesAmountFact[]> {
      if (!entriesInPeriod(q)) return [];
      return byGroup(q, [{ key: '', cents: 50000 }], [{ key: SUPPLIER, cents: 50000 }], [{ key: P1, cents: 50000 }], [{ key: '2026-12', cents: 50000 }]);
    },
    async returns(_tx, q): Promise<PurchasesAmountFact[]> {
      return byGroup(q, [{ key: '', cents: 10000 }], [{ key: SUPPLIER, cents: 10000 }], [{ key: P1, cents: 10000 }], [{ key: '2026-12', cents: 10000 }]);
    },
    async openLines(_tx, q): Promise<PurchasesOpenLineFact[]> {
      const lines = (key1: string, key2: string): PurchasesOpenLineFact[] => [
        { key: key1, lineTotalCents: 50000, qtyMilli: 10000, receivedQtyMilli: 10000 },
        { key: key2, lineTotalCents: 50000, qtyMilli: 5000, receivedQtyMilli: 0 },
      ];
      return byGroup(q, lines('', ''), lines(SUPPLIER, SUPPLIER), lines(P1, P2), []);
    },
    async ledgerNet(_tx, q): Promise<number> {
      queries.push(q);
      return inScenario(q) ? (options.ledgerNetCents ?? 40000) : 0;
    },
    async labels(_tx, q, keys): Promise<Map<string, string>> {
      queries.push(q);
      const names = new Map<string, string>([[SUPPLIER, 'Fornecedor SINTETICO A'], [P1, 'Parafuso SINTETICO'], [P2, 'Porca SINTETICO']]);
      return new Map(keys.filter((key) => names.has(key)).map((key) => [key, names.get(key)!]));
    },
  };
}

const fakeTx = {} as unknown as DatabaseTransaction;
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');
const UNIT_1 = 'c0000000-0000-4000-8000-0000000000c1';

/** Quem vê: o acesso e as unidades do vínculo (o dono vê todas; os demais, a lista — vazia = só sem unidade). */
type Viewer = { access?: EffectiveAccess; units?: string[] };

/** Executa pelo motor (a mesma função da rota `GET /api/reports/library/compras`), com o executor falso. */
async function execute(reader: PurchasesReader, query: Record<string, unknown> = {}, viewer: Viewer = {}) {
  const calls: ReportReadInput[] = [];
  const contexts: ReportRunContext[] = [];
  const executor: ReportReadExecutor = {
    async run(input, work) {
      calls.push(input);
      return work({ tx: fakeTx, dataAsOf: AS_OF });
    },
  };
  const report = createPurchasesReport(reader);
  const spied = { ...report, run: (ctx: ReportRunContext, filters: Parameters<typeof report.run>[1]) => { contexts.push(ctx); return report.run(ctx, filters); } };
  const scope = reportScopeOf({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', actorId: ACTOR, access: viewer.access ?? OWNER,
    memberBusinessUnitIds: viewer.units ?? [], timeZone: 'America/Sao_Paulo', now: NOW,
  });
  const result = await runReport(spied, scope, query, { executor, now: () => NOW });
  return Object.assign(result, { calls, contexts });
}

describe('F6-C1: relatório de compras', () => {
  it('chave, título e módulo do relatório da biblioteca', () => {
    const report = createPurchasesReport(scenarioReader());
    expect(report.key).toBe(PURCHASES_REPORT_KEY);
    expect(report.key).toBe('compras');
    expect(report.title).toBe('Compras');
    // Id do módulo de compras no catálogo de módulos (com `compras` as rotas da biblioteca não subiam).
    expect(report.module).toBe('purchases');
    expect(() => assertLibrary([report])).not.toThrow();
  });

  it('a biblioteca real tem o relatório de compras (junção) e ele roda pelo motor numa transação só', async () => {
    expect(REPORTS_LIBRARY.map((report) => report.key)).toContain('compras');
    expect(REPORTS_LIBRARY).toContain(purchasesReport);
    const result = await execute(scenarioReader());
    expect(result.calls).toEqual([{ tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', businessUnitIds: 'all', statementTimeoutMs: 15_000 }]);
    expect(result.contexts.map((ctx) => ctx.today)).toEqual(['2026-12-21']);
  });

  it('totais do período', async () => {
    const result = await execute(scenarioReader());
    expect(result.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    expect(result.totals).toEqual({
      pedidosEmitidos: 1, valorPedidoCents: 100000, entradasCents: 50000, devolvidoCents: 10000, entradasLiquidasCents: 40000, emAbertoCents: 50000,
    });
    expect(result.reportKey).toBe('compras');
    expect(result.timeZone).toBe('America/Sao_Paulo');
    expect(result.generatedAt).toBe('2026-12-21T15:00:00.000Z');
    expect(result.dataAsOf).toBe('2026-12-21T14:59:59.000Z');
    expect(result.partial).toBe(false);
    expect(result.restricted).toEqual([]);
    expect(result.totalsComparison).toBeNull();
    expect(result.comparison).toEqual({ mode: 'nenhuma', period: null });
  });

  it('por fornecedor', async () => {
    const result = await execute(scenarioReader(), { agruparPor: 'fornecedor' });
    expect(result.rows).toEqual([{
      chave: SUPPLIER, rotulo: 'Fornecedor SINTETICO A', pedidosEmitidos: 1, valorPedidoCents: 100000, entradasCents: 50000, devolvidoCents: 10000,
      entradasLiquidasCents: 40000, emAbertoCents: 50000,
    }]);
    // Página padrão do motor (50 linhas; a C1 sozinha usava 100).
    expect(result.page).toEqual({ page: 1, pageSize: 50, total: 1 });
  });

  it('por produto', async () => {
    const result = await execute(scenarioReader(), { agruparPor: 'produto' });
    const byProduct = Object.fromEntries(result.rows.map((row) => [row.chave, row]));
    expect(byProduct[P1]).toMatchObject({ rotulo: 'Parafuso SINTETICO', entradasLiquidasCents: 40000, emAbertoCents: 0, valorPedidoCents: 50000 });
    expect(byProduct[P2]).toMatchObject({ rotulo: 'Porca SINTETICO', entradasLiquidasCents: 0, emAbertoCents: 50000, valorPedidoCents: 50000 });
    // Ordem estável: rótulo, depois a chave.
    expect(result.rows.map((row) => row.rotulo)).toEqual(['Parafuso SINTETICO', 'Porca SINTETICO']);
  });

  it('por mês: uma linha 12/2026 e o em aberto só no total (é posição no fim do período)', async () => {
    const result = await execute(scenarioReader(), { agruparPor: 'mes' });
    expect(result.rows).toEqual([{
      chave: '2026-12', rotulo: '12/2026', pedidosEmitidos: 1, valorPedidoCents: 100000, entradasCents: 50000, devolvidoCents: 10000,
      entradasLiquidasCents: 40000, emAbertoCents: null,
    }]);
    expect(result.totals.emAbertoCents).toBe(50000);
  });

  it('conferência com o razão', async () => {
    const result = await execute(scenarioReader());
    expect(result.reconciliation).toEqual([{
      label: 'Entradas de mercadoria líquidas de devoluções × razão de estoque', reportCents: 40000, sourceCents: 40000, differenceCents: 0,
      source: 'Razão de estoque (inventory_stock_movements), tipos purchase_receipt e purchase_return, no período',
    }]);
  });

  it('diferença na conferência aparece (nunca escondida)', async () => {
    const result = await execute(scenarioReader({ ledgerNetCents: 39000 }));
    expect(result.reconciliation[0]).toMatchObject({ reportCents: 40000, sourceCents: 39000, differenceCents: 1000 });
  });

  it('comparação com o período anterior sem compras (o motor relê o relatório no MESMO tx e compara)', async () => {
    const result = await execute(scenarioReader(), { comparison: 'periodo_anterior' });
    expect(result.comparison).toEqual({ mode: 'periodo_anterior', period: { from: '2026-11-10', to: '2026-11-30' } });
    expect(result.totalsComparison?.entradasLiquidasCents).toEqual({ currentCents: 40000, previousCents: 0, deltaCents: 40000, percentBp: null });
    expect(result.totalsComparison?.valorPedidoCents).toEqual({ currentCents: 100000, previousCents: 0, deltaCents: 100000, percentBp: null });
    expect(result.totalsComparison?.emAbertoCents?.percentBp).toBeNull();
    // Uma transação, duas execuções do relatório (atual e anterior) com o mesmo tx.
    expect(result.calls).toHaveLength(1);
    expect(result.contexts).toHaveLength(2);
    expect(result.contexts[0]!.tx).toBe(result.contexts[1]!.tx);
  });

  it('comparação com o ano anterior usa o mesmo período um ano antes', async () => {
    const result = await execute(scenarioReader(), { comparison: 'ano_anterior' });
    expect(result.comparison).toEqual({ mode: 'ano_anterior', period: { from: '2025-12-01', to: '2025-12-21' } });
  });

  it('métricas do catálogo, base de cada uma e limitações', async () => {
    const result = await execute(scenarioReader());
    expect(result.metrics).toEqual(['compras_pedidos_emitidos', 'compras_valor_pedido', 'compras_recebido', 'compras_devolvido', 'compras_recebido_liquido', 'compras_em_aberto']);
    expect(result.metricBases).toEqual({
      compras_pedidos_emitidos: 'emissao', compras_valor_pedido: 'emissao', compras_recebido: 'movimento', compras_devolvido: 'movimento',
      compras_recebido_liquido: 'movimento', compras_em_aberto: 'posicao',
    });
    const metricKeys = new Set(PURCHASES_METRICS.map((metric) => metric.key));
    for (const key of result.metrics) expect(metricKeys.has(key)).toBe(true);
    for (const column of result.columns) if (column.metricKey) expect(metricKeys.has(column.metricKey)).toBe(true);
    expect(result.columns.map((column) => [column.key, column.kind])).toEqual([
      ['rotulo', 'texto'], ['pedidosEmitidos', 'inteiro'], ['valorPedidoCents', 'centavos'], ['entradasCents', 'centavos'], ['devolvidoCents', 'centavos'],
      ['entradasLiquidasCents', 'centavos'], ['emAbertoCents', 'centavos'],
    ]);
    expect(result.limitations.length).toBeGreaterThan(0);
  });

  it('paginação estável: página 2 de 1 linha traz o segundo produto, e o total não muda', async () => {
    const result = await execute(scenarioReader(), { agruparPor: 'produto', page: '2', pageSize: '1' });
    expect(result.rows.map((row) => row.chave)).toEqual([P2]);
    expect(result.page).toEqual({ page: 2, pageSize: 1, total: 2 });
    expect(result.totals.entradasLiquidasCents).toBe(40000);
  });

  it('membro sem unidade: o leitor recebe lista vazia (só registros sem unidade), nunca "sem filtro"', async () => {
    const reader = scenarioReader();
    const result = await execute(reader, {}, { access: BUYER, units: [] });
    expect(result.calls[0]!.businessUnitIds).toEqual([]);
    expect(reader.queries.length).toBeGreaterThan(0);
    for (const query of reader.queries) expect(query.businessUnitIds).toEqual([]);
    expect(result.partial).toBe(true);
  });

  it('dono: o leitor recebe "todas as unidades" (null) e o resultado não é parcial', async () => {
    const reader = scenarioReader();
    const result = await execute(reader);
    expect(result.partial).toBe(false);
    for (const query of reader.queries) {
      expect(query.businessUnitIds).toBeNull();
      expect(query.ownerId).toBeNull();
    }
  });

  it('"só os seus" em compras: o leitor recorta pelo autor e o resultado é parcial', async () => {
    const reader = scenarioReader();
    const result = await execute(reader, {}, { access: OWN_ONLY_BUYER, units: [UNIT_1] });
    for (const query of reader.queries) {
      expect(query.ownerId).toBe(ACTOR);
      expect(query.businessUnitIds).toEqual([UNIT_1]);
    }
    expect(result.partial).toBe(true);
  });

  it('filtros de fornecedor, produto e depósito chegam ao leitor (também separados por vírgula na URL)', async () => {
    const reader = scenarioReader();
    await execute(reader, { fornecedorIds: `${SUPPLIER}`, produtoIds: [P1, P2], depositoIds: '' });
    expect(reader.queries[0]).toMatchObject({ supplierIds: [SUPPLIER], productIds: [P1, P2], locationIds: [] });
    const comma = scenarioReader();
    await execute(comma, { produtoIds: `${P1},${P2}` });
    expect(comma.queries[0]).toMatchObject({ productIds: [P1, P2] });
  });

  it('período: o leitor recebe os instantes do fuso da empresa (início inclusivo, fim exclusivo)', async () => {
    const reader = scenarioReader();
    await execute(reader);
    expect(reader.queries[0]!.start.toISOString()).toBe('2026-12-01T03:00:00.000Z');
    expect(reader.queries[0]!.end.toISOString()).toBe('2026-12-22T03:00:00.000Z');
    expect(reader.queries[0]!.timeZone).toBe('America/Sao_Paulo');
  });

  it('perfil sem purchases.view → 403 antes da consulta (a decisão de acesso nega; nada é lido)', () => {
    const report = createPurchasesReport(scenarioReader());
    expect(report.access(ACTOR, NO_PURCHASES)).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    expect(report.access(ACTOR, BUYER)).toEqual({ allowed: true });
    expect(report.access(ACTOR, OWN_ONLY_BUYER)).toEqual({ allowed: true });
    expect(report.access(ACTOR, OWNER)).toEqual({ allowed: true });
  });

  it('filtros inválidos: agrupamento fora da lista, página de 501, id que não é uuid, campo desconhecido e período invertido', async () => {
    await expect(execute(scenarioReader(), { agruparPor: 'cliente' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    await expect(execute(scenarioReader(), { pageSize: '501' })).rejects.toMatchObject({ code: 'REPORT_PAGE_INVALID', statusCode: 400 });
    await expect(execute(scenarioReader(), { fornecedorIds: 'nao-e-uuid' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
    await expect(execute(scenarioReader(), { cliente: 'Ana' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
    await expect(execute(scenarioReader(), { preset: 'personalizado', from: '2026-12-21', to: '2026-12-01' }))
      .rejects.toMatchObject({ code: 'REPORT_PERIOD_INVALID' });
    await expect(execute(scenarioReader(), { preset: 'personalizado', from: '2025-01-01', to: '2026-01-02' }))
      .rejects.toMatchObject({ code: 'REPORT_PERIOD_TOO_LONG' });
  });

  it('período longo: por mês com granularity=mes chega a 24 meses; por fornecedor ou produto continua limitado a 366 dias', async () => {
    const byMonth = await execute(scenarioReader(), { preset: 'personalizado', from: '2025-01-01', to: '2026-01-02', granularity: 'mes', agruparPor: 'mes' });
    expect(byMonth.period).toEqual({ from: '2025-01-01', to: '2026-01-02' });
    await expect(execute(scenarioReader(), { preset: 'personalizado', from: '2025-01-01', to: '2026-01-02', granularity: 'mes', agruparPor: 'produto' }))
      .rejects.toMatchObject({ code: 'REPORT_PERIOD_TOO_LONG' });
  });

  it('em aberto por linha: valor − parte entregue arredondada por NBR 5891 (meio-par), nunca negativo', () => {
    expect(openAmountCents({ key: '', lineTotalCents: 50000, qtyMilli: 5000, receivedQtyMilli: 0 })).toBe(50000);
    expect(openAmountCents({ key: '', lineTotalCents: 50000, qtyMilli: 10000, receivedQtyMilli: 10000 })).toBe(0);
    // 10001 × 1 ÷ 2 = 5000,5 → par 5000 entregue → 5001 em aberto.
    expect(openAmountCents({ key: '', lineTotalCents: 10001, qtyMilli: 2000, receivedQtyMilli: 1000 })).toBe(5001);
    // 10003 × 1 ÷ 2 = 5001,5 → par 5002 entregue → 5001 em aberto.
    expect(openAmountCents({ key: '', lineTotalCents: 10003, qtyMilli: 2000, receivedQtyMilli: 1000 })).toBe(5001);
    // Entregue a mais que o pedido: em aberto 0.
    expect(openAmountCents({ key: '', lineTotalCents: 3000, qtyMilli: 3000, receivedQtyMilli: 4000 })).toBe(0);
  });
});

describe('F6-C1: métricas de compras no catálogo', () => {
  it('validateCatalog sem erro com as métricas novas, sozinhas e no catálogo real (junção)', () => {
    expect(validateCatalog(PURCHASES_METRICS)).toEqual([]);
    for (const metric of PURCHASES_METRICS) expect(METRIC_CATALOG).toContain(metric);
    expect(validateCatalog(METRIC_CATALOG)).toEqual([]);
  });

  it('R-F6-03: a métrica de base movimento usa "Entradas de mercadoria" (sem "Recebido"); nenhuma métrica de compras diz "Recebido"', () => {
    const received = PURCHASES_METRICS.find((metric) => metric.key === 'compras_recebido');
    expect(received).toMatchObject({ label: 'Entradas de mercadoria', basis: 'movimento', unit: 'centavos' });
    for (const metric of PURCHASES_METRICS) expect(metric.label).not.toMatch(/receb/iu);
  });

  it('cada métrica tem uma base, origem, fórmula, atualização, limitações e é revelada por purchases.view', () => {
    expect(PURCHASES_METRICS.map((metric) => [metric.key, metric.unit, metric.basis])).toEqual([
      ['compras_pedidos_emitidos', 'contagem', 'emissao'],
      ['compras_valor_pedido', 'centavos', 'emissao'],
      ['compras_recebido', 'centavos', 'movimento'],
      ['compras_devolvido', 'centavos', 'movimento'],
      ['compras_recebido_liquido', 'centavos', 'movimento'],
      ['compras_em_aberto', 'centavos', 'posicao'],
    ]);
    for (const metric of PURCHASES_METRICS) {
      expect(metric.domain).toBe('compras');
      expect(metric.estimate).toBe(false);
      expect(metric.refresh).toBe('tempo_real_na_consulta');
      expect(metric.revealedBy).toEqual([{ resource: 'purchases', action: 'view' }]);
      expect(metric.origin.tables.length).toBeGreaterThan(0);
      expect(metric.formula.length).toBeGreaterThan(20);
      expect(metric.limitations.length).toBeGreaterThan(0);
    }
  });
});

describe('F6-C1: leitor no Postgres monta SQL só com parâmetros e com o escopo sempre em AND', () => {
  const dialect = new PgDialect();
  function capture(): { tx: DatabaseTransaction; queries: Array<{ sql: string; params: unknown[] }> } {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const tx = {
      execute: async (query: SQL) => {
        queries.push(dialect.sqlToQuery(query));
        return { rows: [] };
      },
    } as unknown as DatabaseTransaction;
    return { tx, queries };
  }
  const baseQuery = (over: Partial<PurchasesReaderQuery> = {}): PurchasesReaderQuery => ({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', timeZone: 'America/Sao_Paulo', groupBy: 'total',
    start: new Date('2026-12-01T03:00:00.000Z'), end: new Date('2026-12-22T03:00:00.000Z'),
    supplierIds: [], productIds: [], locationIds: [], businessUnitIds: null, ownerId: null, ...over,
  });
  async function allQueries(query: PurchasesReaderQuery) {
    const { tx, queries } = capture();
    await postgresPurchasesReader.orders(tx, query);
    await postgresPurchasesReader.entries(tx, query);
    await postgresPurchasesReader.returns(tx, query);
    await postgresPurchasesReader.openLines(tx, query);
    await postgresPurchasesReader.ledgerNet(tx, query);
    return queries;
  }

  it('datas, empresa e fuso vão como parâmetros ($n), nunca no texto', async () => {
    for (const query of await allQueries(baseQuery({ groupBy: 'mes' }))) {
      expect(query.sql).toMatch(/\$\d/u);
      expect(query.sql).not.toContain('2026-12');
      expect(query.sql).not.toContain('empresa-a-sintetico');
      expect(query.sql).not.toContain('America/Sao_Paulo');
      expect(query.params).toContain('empresa-a-sintetico');
    }
  });

  it('membro sem unidade (lista vazia) mantém o filtro de unidade: só registros sem unidade', async () => {
    for (const query of await allQueries(baseQuery({ businessUnitIds: [] }))) {
      expect(query.sql).toMatch(/business_unit_id IS NULL OR/u);
    }
  });

  it('dono (null) não filtra unidade', async () => {
    for (const query of await allQueries(baseQuery())) {
      expect(query.sql).not.toMatch(/business_unit_id IS NULL OR/u);
    }
  });

  it('"só os seus": o autor entra como parâmetro em todas as leituras', async () => {
    for (const query of await allQueries(baseQuery({ ownerId: 'u-comprador-sintetico' }))) {
      expect(query.sql).toMatch(/created_by\)? = \$\d/u);
      expect(query.params).toContain('u-comprador-sintetico');
      expect(query.sql).not.toContain('u-comprador-sintetico');
    }
  });

  it('filtro de fornecedor com 3 ids → 3 parâmetros', async () => {
    const ids = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000003'];
    const { tx, queries } = capture();
    await postgresPurchasesReader.orders(tx, baseQuery({ supplierIds: ids }));
    for (const id of ids) expect(queries[0]!.params).toContain(id);
    for (const id of ids) expect(queries[0]!.sql).not.toContain(id);
  });

  it('rótulos sem chave não consultam o banco', async () => {
    const { tx, queries } = capture();
    expect((await postgresPurchasesReader.labels(tx, baseQuery({ groupBy: 'fornecedor' }), [])).size).toBe(0);
    expect(queries).toHaveLength(0);
  });
});
