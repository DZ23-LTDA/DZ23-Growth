import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { CMV_METRICS } from '../api/src/reports/catalog/metrics/cmv.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { assertLibrary, metricLookupOf, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { CMV_ORIGIN_MOVEMENT_TYPES, postgresCmvReader } from '../api/src/reports/library/cmv.reader.js';
import { CMV_REPORT_KEY, cmvReport, createCmvReport } from '../api/src/reports/library/cmv.report.js';

import type { SQL } from 'drizzle-orm';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor, ReportReadInput } from '../api/src/reports/engine/index.js';
import type { CmvFact, CmvReader, CmvReaderQuery } from '../api/src/reports/library/cmv.reader.js';
import type { ReportRunContext } from '../api/src/reports/types.js';

/*
 * F6-C2 (REQ-F6-006, REQ-F6-034, REQ-F6-025): relatório de CMV — composição, acesso (estoque: ver E ver custo), filtros,
 * conferência com o evento contábil e comparação, com um leitor falso que devolve os fatos do cenário da ADR-0007. A soma de
 * verdade no Postgres (razão gravado pelo serviço do razão, eventos gravados na mesma transação, ajuste e transferência
 * fora, unidade, isolamento) está em `f6-relatorio-cmv.integration.test.ts`.
 *
 * Cenário da ADR-0007 (produto P, empresa A): entra 10,000 por R$ 100,00 (10000); entra 10,000 por R$ 120,00 (12000) →
 * 20,000 / 22000; venda de Vendas 5,000 → saída 5500 → 15,000 / 16500; venda do PDV 1,000 → 1100 (16500 × 1 ÷ 15) →
 * 14,000 / 15400; estorno da venda de Vendas → +5500 → 19,000 / 20900; consumo da OS 2,000 → 2200 (20900 × 2 ÷ 19) →
 * 17,000 / 18700. CMV = 5500 + 1100 + 2200 − 5500 = 3300; por origem: venda 0, pdv 1100, ordem_servico 2200.
 */

const P = 'b0000000-0000-4000-8000-0000000000a1';
const D1 = 'd0000000-0000-4000-8000-0000000000d1';
const UNIT_1 = 'c0000000-0000-4000-8000-0000000000c1';
const ACTOR = 'u-estoquista';

const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const access = (grants: EffectiveAccess['grants']): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
/** Estoquista que edita estoque: vê custo (R-F5-08). */
const STOCK_KEEPER = access([{ resource: 'inventory', actions: ['view', 'edit'], ownOnly: false }]);
/** Comprador que também vê estoque: compras: ver revela custo. */
const BUYER_WITH_STOCK = access([{ resource: 'inventory', actions: ['view'], ownOnly: false }, { resource: 'purchases', actions: ['view'], ownOnly: false }]);
/** Vendedor: vê estoque (quantidade), mas não vê custo. */
const SELLER = access([{ resource: 'inventory', actions: ['view'], ownOnly: false }, { resource: 'sales', actions: ['view', 'create'], ownOnly: true }]);
/** Vê custo pelas compras, mas não vê estoque. */
const BUYER_ONLY = access([{ resource: 'purchases', actions: ['view'], ownOnly: false }]);

const fact = (key: string, outflowCents: number, reversalCents: number): CmvFact => ({ key, outflowCents, reversalCents });

/** Leitor falso: os fatos do cenário no período atual; nada no período anterior (antes de 01/12). */
function scenarioReader(options: { eventsCmvCents?: number } = {}): CmvReader & { queries: CmvReaderQuery[] } {
  const queries: CmvReaderQuery[] = [];
  const inScenario = (q: CmvReaderQuery) => q.end.getTime() > Date.parse('2026-12-02T03:00:00.000Z');
  return {
    queries,
    async movements(_tx, q) {
      queries.push(q);
      if (!inScenario(q)) return [];
      const byOrigin: Record<string, CmvFact> = { venda: fact('venda', 5500, 5500), pdv: fact('pdv', 1100, 0), ordem_servico: fact('ordem_servico', 2200, 0) };
      const chosen = q.origins.map((origin) => byOrigin[origin]!);
      const outflow = chosen.reduce((sum, item) => sum + item.outflowCents, 0);
      const reversal = chosen.reduce((sum, item) => sum + item.reversalCents, 0);
      if (q.groupBy === 'origem') return chosen;
      if (q.groupBy === 'produto') return [fact(P, outflow, reversal)];
      if (q.groupBy === 'mes') return [fact('2026-12', outflow, reversal)];
      return [fact('', outflow, reversal)];
    },
    async accountingEventsCmv(_tx, q) {
      queries.push(q);
      return inScenario(q) ? (options.eventsCmvCents ?? 3300) : 0;
    },
    async labels(_tx, q, keys) {
      queries.push(q);
      return new Map(keys.filter((key) => key === P).map((key) => [key, 'Produto P SINTETICO']));
    },
  };
}

const fakeTx = {} as unknown as DatabaseTransaction;
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');
const LOOKUP = metricLookupOf([...METRIC_CATALOG, ...CMV_METRICS]);

type Viewer = { access?: EffectiveAccess; units?: string[] };

/** Executa pelo motor (a mesma função da rota `GET /api/reports/library/cmv`), com o executor falso. */
async function execute(reader: CmvReader, query: Record<string, unknown> = {}, viewer: Viewer = {}) {
  const calls: ReportReadInput[] = [];
  const contexts: ReportRunContext[] = [];
  const executor: ReportReadExecutor = {
    async run(input, work) {
      calls.push(input);
      return work({ tx: fakeTx, dataAsOf: AS_OF });
    },
  };
  const report = createCmvReport({ reader });
  const spied = { ...report, run: (ctx: ReportRunContext, filters: Parameters<typeof report.run>[1]) => { contexts.push(ctx); return report.run(ctx, filters); } };
  const scope = reportScopeOf({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', actorId: ACTOR, access: viewer.access ?? OWNER,
    memberBusinessUnitIds: viewer.units ?? [], timeZone: 'America/Sao_Paulo', now: NOW,
  });
  const result = await runReport(spied, scope, query, { executor, now: () => NOW, metricLookup: LOOKUP });
  return Object.assign(result, { calls, contexts });
}

describe('F6-C2: relatório de CMV', () => {
  it('chave, título e módulo do relatório da biblioteca (estoque)', () => {
    const report = createCmvReport({ reader: scenarioReader() });
    expect(report.key).toBe(CMV_REPORT_KEY);
    expect(report.key).toBe('cmv');
    expect(report.title).toBe('CMV — custo das mercadorias vendidas');
    expect(report.module).toBe('inventory');
    expect(() => assertLibrary([report, cmvReport])).toThrow(/REPORT_LIBRARY_DUPLICATE/u);
    expect(() => assertLibrary([report])).not.toThrow();
  });

  it('CMV do período = 3300 (5500 + 1100 + 2200 − 5500), numa transação só', async () => {
    const result = await execute(scenarioReader(), {}, { access: STOCK_KEEPER });
    expect(result.totals).toEqual({ saidasCents: 8800, estornosCents: 5500, cmvCents: 3300 });
    expect(result.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    expect(result.calls).toHaveLength(1);
    expect(result.reportKey).toBe('cmv');
  });

  it('por origem: venda 0, pdv 1100, ordem_servico 2200 (as três sempre, na ordem fixa)', async () => {
    const result = await execute(scenarioReader(), { agruparPor: 'origem' });
    expect(result.rows).toEqual([
      { chave: 'venda', rotulo: 'Vendas', saidasCents: 5500, estornosCents: 5500, cmvCents: 0 },
      { chave: 'pdv', rotulo: 'PDV (caixa)', saidasCents: 1100, estornosCents: 0, cmvCents: 1100 },
      { chave: 'ordem_servico', rotulo: 'Ordem de serviço', saidasCents: 2200, estornosCents: 0, cmvCents: 2200 },
    ]);
  });

  it('estorno abate o CMV: a venda estornada some do CMV (saída 5500 − estorno 5500 = 0)', async () => {
    const onlySales = await execute(scenarioReader(), { origem: 'venda' });
    expect(onlySales.totals).toEqual({ saidasCents: 5500, estornosCents: 5500, cmvCents: 0 });
    const withoutSales = await execute(scenarioReader(), { origem: 'pdv,ordem_servico' });
    expect(withoutSales.totals).toEqual({ saidasCents: 3300, estornosCents: 0, cmvCents: 3300 });
  });

  it('por produto e por mês', async () => {
    const byProduct = await execute(scenarioReader(), { agruparPor: 'produto' });
    expect(byProduct.rows).toEqual([{ chave: P, rotulo: 'Produto P SINTETICO', saidasCents: 8800, estornosCents: 5500, cmvCents: 3300 }]);
    const byMonth = await execute(scenarioReader(), { agruparPor: 'mes' });
    expect(byMonth.rows).toEqual([{ chave: '2026-12', rotulo: '12/2026', saidasCents: 8800, estornosCents: 5500, cmvCents: 3300 }]);
  });

  it('ajuste de inventário e transferência não entram: o leitor só recebe os 6 tipos de venda, PDV e OS', async () => {
    const reader = scenarioReader();
    await execute(reader);
    expect(CMV_ORIGIN_MOVEMENT_TYPES).toEqual({
      venda: { outflow: 'sale_output', reversal: 'sale_reversal' },
      pdv: { outflow: 'pos_sale', reversal: 'pos_reversal' },
      ordem_servico: { outflow: 'service_order_consume', reversal: 'service_order_reversal' },
    });
    for (const query of reader.queries) expect(query.origins).toEqual(['venda', 'pdv', 'ordem_servico']);
  });

  it('conferência com o AccountingEvent: diferença 0', async () => {
    const result = await execute(scenarioReader());
    expect(result.reconciliation).toHaveLength(1);
    expect(result.reconciliation[0]).toMatchObject({ reportCents: 3300, sourceCents: 3300, differenceCents: 0 });
    expect(result.reconciliation[0]!.source).toMatch(/Lançamentos contábeis do estoque/u);
  });

  it('diferença na conferência aparece (nunca escondida)', async () => {
    const result = await execute(scenarioReader({ eventsCmvCents: 1100 }));
    expect(result.reconciliation[0]).toMatchObject({ reportCents: 3300, sourceCents: 1100, differenceCents: 2200 });
  });

  it('comparação com o período anterior sem CMV (o motor relê no MESMO tx): percentual sem base', async () => {
    const reader = scenarioReader();
    const result = await execute(reader, { comparison: 'periodo_anterior' });
    expect(result.comparison.period).toEqual({ from: '2026-11-10', to: '2026-11-30' });
    expect(result.totalsComparison?.cmvCents).toEqual({ currentCents: 3300, previousCents: 0, deltaCents: 3300, percentBp: null });
    expect(result.calls).toHaveLength(1);
    expect(result.contexts).toHaveLength(2);
    expect(result.contexts[0]!.tx).toBe(result.contexts[1]!.tx);
  });

  it('métricas do catálogo, base movimento e limitações (inclusive a regra anterior de custo da FIX-PEND-78)', async () => {
    const result = await execute(scenarioReader());
    expect(result.metrics).toEqual(['cmv', 'cmv_saidas', 'cmv_estornos']);
    expect(result.metricBases).toEqual({ cmv: 'movimento', cmv_saidas: 'movimento', cmv_estornos: 'movimento' });
    expect(result.columns.map((column) => [column.key, column.kind, column.metricKey ?? null])).toEqual([
      ['rotulo', 'texto', null], ['saidasCents', 'centavos', 'cmv_saidas'], ['estornosCents', 'centavos', 'cmv_estornos'], ['cmvCents', 'centavos', 'cmv'],
    ]);
    expect(result.limitations.join(' ')).toMatch(/regra anterior/u);
    expect(result.limitations.join(' ')).toMatch(/não recalcula/u);
    expect(result.limitations.join(' ')).toMatch(/perdas, ajustes de inventário/u);
    expect(result.restricted).toEqual([]);
  });

  it('paginação estável: página 2 de 1 linha traz o PDV, e o total não muda', async () => {
    const result = await execute(scenarioReader(), { agruparPor: 'origem', page: '2', pageSize: '1' });
    expect(result.rows).toEqual([{ chave: 'pdv', rotulo: 'PDV (caixa)', saidasCents: 1100, estornosCents: 0, cmvCents: 1100 }]);
    expect(result.page).toEqual({ page: 2, pageSize: 1, total: 3 });
    expect(result.totals.cmvCents).toBe(3300);
  });

  it('membro sem unidade: o leitor recebe lista vazia (só depósitos sem unidade), nunca "sem filtro"; resultado parcial', async () => {
    const reader = scenarioReader();
    const result = await execute(reader, {}, { access: STOCK_KEEPER, units: [] });
    for (const query of reader.queries) expect(query.businessUnitIds).toEqual([]);
    expect(result.partial).toBe(true);
    expect(result.limitations.join(' ')).toMatch(/Parcial pelo seu acesso/u);
    const withUnit = scenarioReader();
    await execute(withUnit, {}, { access: STOCK_KEEPER, units: [UNIT_1] });
    for (const query of withUnit.queries) expect(query.businessUnitIds).toEqual([UNIT_1]);
  });

  it('dono: o leitor recebe "todas as unidades" (null) e o resultado não é parcial', async () => {
    const reader = scenarioReader();
    const result = await execute(reader);
    for (const query of reader.queries) expect(query.businessUnitIds).toBeNull();
    expect(result.partial).toBe(false);
  });

  it('filtros de origem, produto e depósito chegam ao leitor (também separados por vírgula na URL)', async () => {
    const reader = scenarioReader();
    await execute(reader, { origem: 'pdv', produtoIds: P, depositoIds: `${D1}` });
    for (const query of reader.queries) {
      expect(query.origins).toEqual(['pdv']);
      expect(query.productIds).toEqual([P]);
      expect(query.locationIds).toEqual([D1]);
    }
  });

  it('período: o leitor recebe os instantes do fuso da empresa (início inclusivo, fim exclusivo) e as datas do evento', async () => {
    const reader = scenarioReader();
    await execute(reader);
    expect(reader.queries[0]!.start.toISOString()).toBe('2026-12-01T03:00:00.000Z');
    expect(reader.queries[0]!.end.toISOString()).toBe('2026-12-22T03:00:00.000Z');
    expect(reader.queries[0]).toMatchObject({ from: '2026-12-01', to: '2026-12-21', timeZone: 'America/Sao_Paulo' });
  });

  it('acesso: estoque: ver E ver custo; vendedor sem custo → 403 (ACCESS_SCOPE_DENIED); sem estoque: ver → ACCESS_ACTION_DENIED', () => {
    const report = createCmvReport({ reader: scenarioReader() });
    expect(report.access(ACTOR, OWNER)).toEqual({ allowed: true });
    expect(report.access(ACTOR, STOCK_KEEPER)).toEqual({ allowed: true });
    expect(report.access(ACTOR, BUYER_WITH_STOCK)).toEqual({ allowed: true });
    // A rota da biblioteca transforma ACCESS_SCOPE_DENIED em 403 (com a ação na fonte, mas restrita) — R-F6-07.
    expect(report.access(ACTOR, SELLER)).toEqual({ allowed: false, code: 'ACCESS_SCOPE_DENIED' });
    expect(report.access(ACTOR, BUYER_ONLY)).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
  });

  it('filtros inválidos: agrupamento e origem fora da lista, id que não é uuid, campo desconhecido', async () => {
    await expect(execute(scenarioReader(), { agruparPor: 'fornecedor' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    await expect(execute(scenarioReader(), { origem: 'ajuste' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
    await expect(execute(scenarioReader(), { produtoIds: 'nao-e-uuid' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
    await expect(execute(scenarioReader(), { cliente: 'Ana' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
  });
});

describe('F6-C2: métricas de CMV no catálogo', () => {
  it('validateCatalog sem erro com as métricas novas, sozinhas e junto do catálogo real', () => {
    expect(validateCatalog(CMV_METRICS)).toEqual([]);
    expect(validateCatalog([...METRIC_CATALOG.filter((metric) => !CMV_METRICS.includes(metric)), ...CMV_METRICS])).toEqual([]);
  });

  it('"CMV" só aceita a base movimento (regra da A3): a mesma métrica em outra base é recusada', () => {
    const cmv = CMV_METRICS.find((metric) => metric.key === 'cmv')!;
    expect(cmv).toMatchObject({ basis: 'movimento', unit: 'centavos', domain: 'estoque', estimate: false });
    expect(cmv.allowedBases).toBeUndefined();
    expect(validateCatalog([{ ...cmv, basis: 'competencia' }]).join(' ')).toMatch(/CMV/u);
    for (const metric of CMV_METRICS) {
      expect(metric.basis).toBe('movimento');
      expect(metric.revealedBy).toEqual([{ resource: 'inventory', action: 'view' }]);
      expect(metric.formula.length).toBeGreaterThan(20);
      expect(metric.limitations.join(' ')).toMatch(/custo/u);
    }
    // A fórmula e a limitação do plano estão escritas.
    expect(cmv.formula).toMatch(/Σ valor das saídas por venda, PDV e OS − Σ valor dos estornos/u);
    expect(cmv.limitations.join(' ')).toMatch(/não a classificação contábil do CMV/u);
  });
});

describe('F6-C2: leitor no Postgres monta SQL só com parâmetros e com o escopo sempre em AND', () => {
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
  const baseQuery = (over: Partial<CmvReaderQuery> = {}): CmvReaderQuery => ({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', timeZone: 'America/Sao_Paulo', groupBy: 'total',
    start: new Date('2026-12-01T03:00:00.000Z'), end: new Date('2026-12-22T03:00:00.000Z'), from: '2026-12-01', to: '2026-12-21',
    origins: ['venda', 'pdv', 'ordem_servico'], productIds: [], locationIds: [], businessUnitIds: null, ...over,
  });
  async function allQueries(query: CmvReaderQuery) {
    const { tx, queries } = capture();
    await postgresCmvReader.movements(tx, query);
    await postgresCmvReader.accountingEventsCmv(tx, query);
    return queries;
  }

  it('datas, empresa, fuso e tipos de movimento vão como parâmetros ($n), nunca no texto', async () => {
    for (const query of await allQueries(baseQuery({ groupBy: 'mes' }))) {
      expect(query.sql).toMatch(/\$\d/u);
      expect(query.sql).not.toContain('2026-12');
      expect(query.sql).not.toContain('empresa-a-sintetico');
      expect(query.sql).not.toContain('America/Sao_Paulo');
      expect(query.sql).not.toContain('sale_output');
      expect(query.params).toContain('empresa-a-sintetico');
      for (const type of ['sale_output', 'sale_reversal', 'pos_sale', 'pos_reversal', 'service_order_consume', 'service_order_reversal']) expect(query.params).toContain(type);
      for (const type of ['adjustment', 'count_adjustment', 'transfer_out', 'transfer_in', 'production_consume', 'output', 'purchase_return']) {
        expect(query.params).not.toContain(type);
      }
    }
  });

  it('origem escolhida: só os tipos dela vão ao banco', async () => {
    for (const query of await allQueries(baseQuery({ origins: ['pdv'] }))) {
      expect(query.params).toContain('pos_sale');
      expect(query.params).toContain('pos_reversal');
      expect(query.params).not.toContain('sale_output');
      expect(query.params).not.toContain('service_order_consume');
    }
  });

  it('membro sem unidade (lista vazia) mantém o filtro de unidade do depósito: só depósitos sem unidade', async () => {
    for (const query of await allQueries(baseQuery({ businessUnitIds: [] }))) expect(query.sql).toMatch(/business_unit_id IS NULL OR/u);
  });

  it('dono (null) não filtra unidade', async () => {
    for (const query of await allQueries(baseQuery())) expect(query.sql).not.toMatch(/business_unit_id IS NULL OR/u);
  });

  it('filtros de produto e depósito com ids → parâmetros', async () => {
    const ids = [P, D1];
    for (const query of await allQueries(baseQuery({ productIds: [P], locationIds: [D1] }))) {
      for (const id of ids) {
        expect(query.params).toContain(id);
        expect(query.sql).not.toContain(id);
      }
    }
  });

  it('o evento contábil é lido só do domínio inventory, pelos tipos de CMV e de consumo da OS e seus estornos', async () => {
    const { tx, queries } = capture();
    await postgresCmvReader.accountingEventsCmv(tx, baseQuery());
    expect(queries[0]!.params).toEqual(expect.arrayContaining(['inventory', 'inventory.cogs.posted', 'inventory.service_order.consumed', 'inventory.movement.reversed']));
    expect(queries[0]!.sql).toMatch(/occurred_on/u);
  });

  it('rótulos sem chave não consultam o banco', async () => {
    const { tx, queries } = capture();
    expect((await postgresCmvReader.labels(tx, baseQuery({ groupBy: 'produto' }), [])).size).toBe(0);
    expect(queries).toHaveLength(0);
  });
});
