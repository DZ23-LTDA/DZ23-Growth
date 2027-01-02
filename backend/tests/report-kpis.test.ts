import { describe, expect, it, vi } from 'vitest';

import { GOODS_MARGIN_NOTE } from '../shared/src/report-metric-texts.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { INDICATORS_METRICS } from '../api/src/reports/catalog/metrics/indicadores.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { assertLibrary, metricLookupOf, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import {
  KPI_KEYS, KPIS_REPORT_KEY, createKpisReport, hundredthsToDays, hundredthsToMilli, kpiSourceFailure, kpisAccess, kpisReport,
} from '../api/src/reports/library/kpis.report.js';

import { textOfExport } from './helpers/report-export-text.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { AnyLibraryReport, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { KpisReader, KpisReceivablesQuery, KpisSettlementsQuery } from '../api/src/reports/library/kpis.reader.js';
import type { KpiRow, KpiSources } from '../api/src/reports/library/kpis.report.js';
import type { Period } from '../api/src/reports/types.js';

/*
 * F6-C6 (REQ-F6-008, REQ-F6-025, REQ-F6-038, REQ-F6-034): indicadores com fórmula fechada, base e fonte declaradas. Fontes
 * falsas (as mesmas formas que os relatórios da C2, C3 e C5 devolvem) e leitor falso do financeiro com o cenário fechado do
 * plano; a soma de verdade no Postgres está em `f6-relatorio-indicadores.integration.test.ts`.
 *
 * Cenário fechado (empresa A, 2026-12-01..2026-12-21): faturamento 62000 em 2 vendas; CMV 3300; títulos a receber com
 * vencimento no período 100000, dos quais vencidos e em aberto 15000; baixas a receber 30000 em 10 dias e 70000 em 40 dias;
 * baixas a pagar 20000 em 15 dias e 20000 em 45 dias. Esperado: ticket médio 31000; margem bruta gerencial 9468 bp
 * (58700 ÷ 62000 = 94,677 %); inadimplência 1500 bp; PMR 31; PMP 30.
 */

const fakeTx = {} as unknown as DatabaseTransaction;
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');
const CATALOG = [...METRIC_CATALOG, ...INDICATORS_METRICS.filter((metric) => !METRIC_CATALOG.some((existing) => existing.key === metric.key))];
const LOOKUP = metricLookupOf(CATALOG);
const UNIT_1 = 'c0000000-0000-4000-8000-0000000000c1';

const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const access = (grants: EffectiveAccess['grants'], scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner: false, grants, scopes,
});
const view = (resource: EffectiveAccess['grants'][number]['resource'], ownOnly = false) => ({ resource, actions: ['view' as const], ownOnly });
/** Financeiro: relatórios, contas a receber e a pagar, vendas e caixa; SEM estoque. */
const FINANCEIRO = access([view('reports'), view('finance_receivables'), view('finance_payables'), view('bank_accounts'), view('sales'), view('pos'), view('contracts')]);
/** Gerente com tudo o que os indicadores leem, inclusive custo do estoque (estoque: editar revela custo, R-F5-08). */
const GERENTE = access([view('reports'), view('finance_receivables'), view('finance_payables'), view('sales'), view('pos'), view('contracts'),
  { resource: 'inventory', actions: ['view', 'edit'], ownOnly: false }]);
/** Financeiro restrito ao centro de custo CC1. */
const FINANCEIRO_CC = access([view('reports'), view('finance_receivables'), view('finance_payables')], { bankAccountIds: 'all', costCenterIds: ['cc1'] });
/** Sem relatórios: os indicadores não abrem (o mesmo 404 da biblioteca). */
const SEM_RELATORIOS = access([view('finance_receivables'), view('sales')]);
/** Só relatórios, sem nenhuma fonte dos indicadores. */
const SO_RELATORIOS = access([view('reports')]);
/** Estoque sem custo (vendedor): giro e margem não aparecem. */
const ESTOQUE_SEM_CUSTO = access([view('reports'), view('inventory'), view('sales'), view('pos')]);

const inScenario = (period: Period) => period.from === '2026-12-01';

type Calls = Record<'sales' | 'cmv' | 'goods' | 'taxes' | 'contracts' | 'turnover' | 'receivables' | 'settlements' | 'bothSettlements' | 'units', number>;

function scenario(overrides: Partial<{
  faturamentoCents: number; devolucoesCents: number; vendas: number; ticketMedioCents: number | null; cmvCents: number; salesPartial: boolean; salesRestricted: string[];
  units: string[]; turnover: { turns: string | null; coverageDays: string | null } | null; recurringCents: number;
  dueCents: number; overdueOpenCents: number; receivable: Array<{ days: number; valueCents: number }>; payable: Array<{ days: number; valueCents: number }>;
  advanceCents: number; goodsRevenueCents: number; goodsCostCents: number; uncostedCents: number; leftOutCostCents: number; missing: string[]; approximateKits: string[]; taxCents: number; uncostedTaxCents: number; salesWithoutNote: number;
}> = {}): { sources: KpiSources; calls: Calls; queries: Array<KpisReceivablesQuery | KpisSettlementsQuery> } {
  const calls: Calls = { sales: 0, cmv: 0, goods: 0, taxes: 0, contracts: 0, turnover: 0, receivables: 0, settlements: 0, bothSettlements: 0, units: 0 };
  const queries: Array<KpisReceivablesQuery | KpisSettlementsQuery> = [];
  const o = {
    faturamentoCents: 62000, devolucoesCents: 0, vendas: 2, ticketMedioCents: 31000 as number | null, cmvCents: 3300, salesPartial: false, salesRestricted: [] as string[], units: [] as string[],
    turnover: { turns: '0.28', coverageDays: '150.82' } as { turns: string | null; coverageDays: string | null } | null, recurringCents: 71333,
    dueCents: 100000, overdueOpenCents: 15000, receivable: [{ days: 10, valueCents: 30000 }, { days: 40, valueCents: 70000 }],
    payable: [{ days: 15, valueCents: 20000 }, { days: 45, valueCents: 20000 }], advanceCents: 0, goodsRevenueCents: 10000, goodsCostCents: 6000, uncostedCents: 0, leftOutCostCents: 0, missing: [] as string[], approximateKits: [] as string[], taxCents: 0, uncostedTaxCents: 0, salesWithoutNote: 0, ...overrides,
  };
  const finance: KpisReader = {
    async receivables(_tx, query) {
      calls.receivables += 1;
      queries.push(query);
      return inScenario(query) ? { dueCents: o.dueCents, overdueOpenCents: o.overdueOpenCents } : { dueCents: 0, overdueOpenCents: 0 };
    },
    async settlements(_tx, query) {
      calls.settlements += 1;
      queries.push(query);
      if (!inScenario(query)) return { byDays: [], advanceCents: 0, advanceCount: 0, totalCents: 0 };
      const byDays = query.direction === 'receber' ? o.receivable : o.payable;
      const totalCents = byDays.reduce((sum, item) => sum + item.valueCents, 0) + o.advanceCents;
      return { byDays: byDays.map((item) => ({ ...item })), advanceCents: o.advanceCents, advanceCount: o.advanceCents > 0 ? 1 : 0, totalCents };
    },
  };
  const sources: KpiSources = {
    async companyUnitIds() {
      calls.units += 1;
      return [...o.units];
    },
    async sales(_ctx, period) {
      calls.sales += 1;
      const on = inScenario(period);
      return {
        totals: { faturamentoCents: on ? o.faturamentoCents : 40000, faturamentoLiquidoCents: on ? o.faturamentoCents - o.devolucoesCents : 40000, vendas: on ? o.vendas : 1, ticketMedioCents: on ? o.ticketMedioCents : 40000 },
        partial: o.salesPartial, restricted: [...o.salesRestricted],
      };
    },
    async cmv(_ctx, period) {
      calls.cmv += 1;
      return { totals: { cmvCents: inScenario(period) ? o.cmvCents : 0 }, partial: false, restricted: [] };
    },
    async goods(_ctx, period) {
      calls.goods += 1;
      return inScenario(period) ? { revenueCents: o.goodsRevenueCents, costCents: o.goodsCostCents, uncostedCents: o.uncostedCents, uncostedTaxCents: o.uncostedTaxCents, leftOutCostCents: o.leftOutCostCents, missing: o.missing, approximateKits: o.approximateKits } : { revenueCents: 0, costCents: 0, uncostedCents: 0, uncostedTaxCents: 0, leftOutCostCents: 0, missing: [], approximateKits: [] };
    },
    async taxes(_ctx, period) {
      calls.taxes += 1;
      return inScenario(period) ? { months: [], cents: o.taxCents, salesWithoutNote: o.salesWithoutNote } : { months: [], cents: 0, salesWithoutNote: 0 };
    },
    async contracts(_ctx, period) {
      calls.contracts += 1;
      return { totals: { receitaRecorrenteMensalCents: inScenario(period) ? o.recurringCents : 68333 }, partial: false, restricted: [] };
    },
    async turnover() {
      calls.turnover += 1;
      return o.turnover;
    },
    finance,
  };
  return { sources, calls, queries };
}

/** O mesmo cenário com a leitura conjunta das baixas (FIX-PERF-2), como o leitor de verdade; ela conta à parte da leitura de uma direção. */
function jointScenario() {
  const base = scenario({ advanceCents: 5000 });
  const { settlements } = scenario({ advanceCents: 5000 }).sources.finance;
  const joint: KpisReader = {
    ...base.sources.finance,
    async bothSettlements(tx, query) {
      base.calls.bothSettlements += 1;
      return { receber: await settlements(tx, { ...query, direction: 'receber' }), pagar: await settlements(tx, { ...query, direction: 'pagar' }) };
    },
  };
  const directions = () => base.queries.flatMap((query) => ('direction' in query ? [query.direction] : []));
  return { ...base, sources: { ...base.sources, finance: joint }, directions };
}

type Viewer = { access?: EffectiveAccess; units?: string[]; actorId?: string };

async function execute(sources: KpiSources, query: Record<string, unknown> = {}, viewer: Viewer = {}) {
  const executor: ReportReadExecutor = { async run(_input, work) { return work({ tx: fakeTx, dataAsOf: AS_OF }); } };
  const report = createKpisReport({ sources, metricLookup: LOOKUP });
  const scope = reportScopeOf({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', actorId: viewer.actorId ?? 'u-teste', access: viewer.access ?? OWNER,
    memberBusinessUnitIds: viewer.units ?? [], timeZone: 'America/Sao_Paulo', now: NOW,
  });
  return runReport(report, scope, query, { executor, now: () => NOW, metricLookup: LOOKUP });
}

const rowOf = (rows: KpiRow[], key: string): KpiRow => {
  const row = rows.find((item) => item.indicador === key);
  if (!row) throw new Error(`linha ${key} ausente`);
  return row;
};

describe('F6-C6: indicadores (KPIs) com fórmula fechada', () => {
  it('chave, título, módulo e as métricas novas passam no validateCatalog com o catálogo inteiro', () => {
    const report = createKpisReport({ sources: scenario().sources });
    expect(report.key).toBe(KPIS_REPORT_KEY);
    expect(report.key).toBe('indicadores');
    expect(report.title).toBe('Indicadores');
    expect(report.module).toBe('finance');
    expect(() => assertLibrary([report])).not.toThrow();
    expect(() => assertLibrary([report, kpisReport])).toThrow(/REPORT_LIBRARY_DUPLICATE/u);
    expect(validateCatalog(CATALOG)).toEqual([]);
    expect(KPI_KEYS).toEqual(['ticket_medio', 'margem_bruta_gerencial_bp', 'margem_mercadoria_bp', 'inadimplencia_bp', 'pmr_dias', 'pmp_dias', 'giro_estoque', 'cobertura_dias',
      'contratos_receita_recorrente_mensal']);
  });

  it('PEND-218: item vendido sem custo lançado: a margem sai com o aviso de quantos itens e quais; sem nenhum, sem aviso', async () => {
    const text = async (missing: string[]) => (await execute(scenario({ missing }).sources)).limitations.join(' ');
    expect(await text(['Cadeira SINTETICA', 'Mesa SINTETICA'])).toContain('Margem da mercadoria: faltam custos de 2 itens. O que foi vendido deles sem custo lançado ficou fora da conta: Cadeira SINTETICA; Mesa SINTETICA.');
    expect(await text(['Cadeira SINTETICA'])).toContain('Margem da mercadoria: falta o custo de 1 item.');
    expect(await text(Array.from({ length: 52 }, (_, index) => `Item ${index + 1}`))).toMatch(/faltam custos de 52 itens.*Item 50; e mais 2\./u);
    expect(await text([])).not.toMatch(/falta.* cust/u);
    const none = await execute(scenario({ goodsRevenueCents: 0, goodsCostCents: 0, missing: ['Cadeira SINTETICA'] }).sources);
    expect(rowOf(none.rows, 'margem_mercadoria_bp')).toMatchObject({ valorPontosBase: null, situacao: 'sem_base' });
  });

  it('PEND-330: com custo só em parte dos itens, a margem gerencial é a da parte com custo, e o aviso diz quanto da venda ficou de fora', async () => {
    // 62000 de venda, 20000 sem custo: 42000 com custo de 3300 → 38700 ÷ 42000 = 92,14 %.
    const result = await execute(scenario({ uncostedCents: 20000, missing: ['Cadeira SINTETICA'] }).sources);
    expect(result.totals).toMatchObject({ margem_bruta_gerencial_bp: 9214, margem_mercadoria_bp: 4000, ticket_medio: 31000 });
    expect(result.notices).toHaveLength(1);
    expect(result.notices![0]!.replace(/\u00a0/gu, ' ')).toBe('Margens calculadas só com a parte da venda que tem custo. R$ 200,00 vendidos (32,26 % do faturamento líquido) ficaram de fora, porque falta o custo desses itens. A lista dos itens está nas limitações do relatório.');
    // Tudo sem custo: sem base. Só a devolução de item sem custo: o que voltou também não desconta.
    expect((await execute(scenario({ uncostedCents: 62000, missing: ['Cadeira SINTETICA'] }).sources)).totals.margem_bruta_gerencial_bp).toBeNull();
    // Kit com um componente sem custo: o custo dos outros componentes (13,00) sai com a venda dele: (420,00 - 20,00) / 420,00.
    expect((await execute(scenario({ uncostedCents: 20000, leftOutCostCents: 1300, missing: ['Cadeira SINTETICA'] }).sources)).totals.margem_bruta_gerencial_bp).toBe(9524);
    // O imposto do que ficou de fora sai junto: 62.000 − 8.000 de imposto − (20.000 − 3.000) = 37.000; (37.000 − 3.300) ÷ 37.000.
    expect((await execute(scenario({ uncostedCents: 20000, taxCents: 8000, uncostedTaxCents: 3000, missing: ['Cadeira SINTETICA'] }).sources)).totals.margem_bruta_gerencial_bp).toBe(9108);
    expect((await execute(scenario({ uncostedCents: 20000, leftOutCostCents: 3300, missing: ['Cadeira SINTETICA'] }).sources)).totals.margem_bruta_gerencial_bp, 'nada com custo').toBeNull();
    const back = await execute(scenario({ devolucoesCents: 12000, uncostedCents: -12000 }).sources);
    expect(back.totals.margem_bruta_gerencial_bp).toBe(9468);
    expect(back.notices!.join(' ')).toMatch(/Ficaram de fora R\$\s120,00 devolvidos de itens sem custo/u);
    expect((await execute(scenario().sources)).notices).toBeUndefined();
  });

  it('PEND-330: kit do caixa vendido antes de a composição ser gravada: o aviso ao lado do número diz que a margem é aproximada e quais são os kits', async () => {
    const notices = async (approximateKits: string[]) => (await execute(scenario({ approximateKits }).sources)).notices;
    expect(await notices([])).toBeUndefined();
    expect(await notices(['Kit Festa SINTETICO'])).toEqual(['Margem aproximada: o kit Kit Festa SINTETICO foi vendido no caixa antes de o sistema guardar a composição do kit na venda. Para ele, vale a composição de hoje.']);
    expect((await notices(['Kit Festa SINTETICO', 'Kit Praia SINTETICO']))![0]).toMatch(/os kits Kit Festa SINTETICO; Kit Praia SINTETICO foram vendidos no caixa/u);
  });

  it.each(['csv', 'xlsx', 'pdf'])('PEND-330: o arquivo %s leva a margem da parte com custo e quanto da venda ficou de fora', async (format) => {
    const service = new ReportExportService({
      backend: new InMemoryReportExportBackend(), clock: () => NOW, metricLookup: LOOKUP,
      reports: [createKpisReport({ sources: scenario({ uncostedCents: 20000, missing: ['Cadeira SINTETICA'] }).sources, metricLookup: LOOKUP }) as unknown as AnyLibraryReport],
      storage: { putObject: async () => undefined, deleteObject: async () => undefined, createSignedDownloadUrl: async () => 'https://armazenamento.sintetico.test/' },
      executor: { run: async (_input, work) => work({ tx: fakeTx, dataAsOf: AS_OF }) },
    });
    const scope = reportScopeOf({ tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', actorId: 'u-teste', access: OWNER, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW });
    const sink = { record: async () => undefined, recordInTransaction: async () => undefined };
    const { file } = await service.exportNow({ scope, audit: { sink, request: { id: 'req-SINTETICO' } } }, { kind: 'biblioteca', reportKey: 'indicadores' }, { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21' }, format);
    const text = (await textOfExport[format]!(file.body)).replace(/\s+/gu, ' ');
    expect(text).toMatch(/92[,.]14|0\.9214/u);
    expect(text).toContain('R$ 200,00 vendidos (32,26 % do faturamento líquido) ficaram de fora');
  });

  it('ticket médio → 31000 (faturamento 62000 ÷ 2 vendas, do relatório de vendas da C5)', async () => {
    const result = await execute(scenario().sources);
    expect(result.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    expect(result.totals.ticket_medio).toBe(31000);
    expect(rowOf(result.rows, 'ticket_medio')).toMatchObject({ valorCentavos: 31000, situacao: 'calculado', unidade: 'centavos' });
  });

  it('margem bruta gerencial → 9468 bp (58700 ÷ 62000 = 94,677 %), composta: faturamento por emissão e CMV por movimento', async () => {
    const result = await execute(scenario().sources);
    expect(result.totals.margem_bruta_gerencial_bp).toBe(9468);
    expect(rowOf(result.rows, 'margem_bruta_gerencial_bp')).toMatchObject({ valorPontosBase: 9468, situacao: 'calculado', unidade: 'pontos_base' });
    expect(result.metricBases.margem_bruta_gerencial_bp).toBe('composta');
    expect(result.metricBases.faturamento_liquido_devolucoes).toBe('emissao');
    expect(result.metricBases.cmv).toBe('movimento');
  });

  it('FIX-REV-A (M3): a margem usa o faturamento líquido de devoluções (62000 − 12000 = 50000; 46700 ÷ 50000 = 93,40 %); líquido ≤ 0 → sem base', async () => {
    expect((await execute(scenario({ devolucoesCents: 12000 }).sources)).totals.margem_bruta_gerencial_bp).toBe(9340);
    const none = await execute(scenario({ devolucoesCents: 62000 }).sources);
    expect(none.totals.margem_bruta_gerencial_bp).toBeNull();
    expect(rowOf(none.rows, 'margem_bruta_gerencial_bp').situacao).toBe('sem_base');
  });

  it('PEND-218: a margem da mercadoria sai ao lado da gerencial, que não muda: 10000 de mercadoria com custo 6000 → 40 %, mesmo com serviço na receita', async () => {
    // A mesma empresa: 10000 de mercadoria (custo 6000) e 10000 de serviço. A gerencial soma o serviço e dá 70 %.
    const result = await execute(scenario({ faturamentoCents: 20000, cmvCents: 6000 }).sources);
    expect(result.totals).toMatchObject({ margem_bruta_gerencial_bp: 7000, margem_mercadoria_bp: 4000 });
    expect(rowOf(result.rows, 'margem_mercadoria_bp')).toMatchObject({ rotulo: 'Margem da mercadoria', valorPontosBase: 4000, situacao: 'calculado', metricas: ['margem_mercadoria_bp', 'vendas_itens_faturamento', 'devolucoes_vendas', 'cmv'] });
    expect(result.metricBases.margem_mercadoria_bp).toBe('composta');
    expect(result.limitations).toContain(GOODS_MARGIN_NOTE);
  });

  it('a margem bruta gerencial sai da receita líquida de ICMS, PIS e Cofins da venda', async () => {
    // Compra que entrou no estoque por 744,15 e saiu por 1.500,00, com ICMS 270,00, PIS 20,30 e Cofins 93,48: 1.116,22 de receita líquida, 372,07 de margem.
    const sold = { faturamentoCents: 150_000, cmvCents: 74_415, taxCents: 38_378 };
    const result = await execute(scenario(sold).sources);
    expect(result.totals).toMatchObject({ margem_bruta_gerencial_bp: 3_333, ticket_medio: 31_000 });
    expect(result.limitations.join(' ')).not.toMatch(/sem nota autorizada/u);
    expect((await execute(scenario({ ...sold, taxCents: 0 }).sources)).totals.margem_bruta_gerencial_bp).toBe(5_039);
    // Imposto do tamanho da venda: não sobra receita para servir de base.
    expect(rowOf((await execute(scenario({ ...sold, taxCents: 150_000 }).sources)).rows, 'margem_bruta_gerencial_bp').situacao).toBe('sem_base');
  });

  it('venda sem nota: a margem sai com o aviso de quantas ficaram sem o imposto descontado', async () => {
    const text = async (salesWithoutNote: number) => (await execute(scenario({ salesWithoutNote }).sources)).limitations.join(' ');
    expect(await text(1)).toContain('1 venda do período está sem nota autorizada: o ICMS, o PIS e a Cofins dela não foram descontados da margem.');
    expect(await text(3)).toContain('3 vendas do período estão sem nota autorizada: o ICMS, o PIS e a Cofins delas não foram descontados da margem.');
  });

  it('imposto que não pôde ser lido: a margem bruta gerencial fica indisponível, nunca com o valor cheio', async () => {
    const report = vi.spyOn(kpiSourceFailure, 'report').mockImplementation(() => undefined);
    const failed = await execute({ ...scenario().sources, taxes: async () => { throw new Error('SINTETICO'); } });
    expect(failed.totals).toMatchObject({ margem_bruta_gerencial_bp: null, margem_mercadoria_bp: 4_000, ticket_medio: 31_000 });
    expect(rowOf(failed.rows, 'margem_bruta_gerencial_bp').situacao).toBe('indisponivel');
    expect(failed.limitations.join(' ')).toMatch(/Margem bruta gerencial indisponível/u);
    expect(report).toHaveBeenCalledTimes(1);
    report.mockRestore();
  });

  it('PEND-218: só serviço, ou só devolução, não tem margem de mercadoria (sem base, nunca 0); custo maior que a venda fica negativo', async () => {
    for (const goodsRevenueCents of [0, -500]) expect(rowOf((await execute(scenario({ goodsRevenueCents }).sources)).rows, 'margem_mercadoria_bp')).toMatchObject({ valorPontosBase: null, situacao: 'sem_base' });
    expect((await execute(scenario({ goodsRevenueCents: 5000 }).sources)).totals.margem_mercadoria_bp).toBe(-2000);
  });

  it('PEND-218: segue o acesso da margem gerencial, e a fonte que a pessoa não vê nem é lida; fonte que falha não derruba as outras', async () => {
    const hidden = scenario();
    const financeiro = await execute(hidden.sources, {}, { access: FINANCEIRO });
    expect(rowOf(financeiro.rows, 'margem_mercadoria_bp')).toMatchObject({ situacao: 'sem_acesso', fontesSemAcesso: ['inventory'] });
    const partial = scenario({ units: [UNIT_1] });
    expect(rowOf((await execute(partial.sources, {}, { access: GERENTE, units: [] })).rows, 'margem_mercadoria_bp').situacao).toBe('parcial_pelo_acesso');
    expect([hidden.calls.goods, partial.calls.goods, hidden.calls.taxes, partial.calls.taxes]).toEqual([0, 0, 0, 0]);
    const report = vi.spyOn(kpiSourceFailure, 'report').mockImplementation(() => undefined);
    const { sources } = scenario();
    const failed = await execute({ ...sources, goods: async () => { throw new Error('SINTETICO'); } });
    // PEND-330: sem saber o que ficou sem custo, a gerencial também não vale.
    expect(failed.totals).toMatchObject({ margem_bruta_gerencial_bp: null, margem_mercadoria_bp: null, ticket_medio: 31000 });
    expect(rowOf(failed.rows, 'margem_mercadoria_bp').situacao).toBe('indisponivel');
    expect(failed.limitations.join(' ')).toMatch(/Margem indisponível: a soma por item falhou/u);
    expect(report).toHaveBeenCalledTimes(1);
    report.mockRestore();
  });

  it('inadimplência → 1500 bp (15000 em aberto vencido ÷ 100000 com vencimento no período), posição no fim do período', async () => {
    const { sources, queries } = scenario();
    const result = await execute(sources);
    expect(result.totals.inadimplencia_bp).toBe(1500);
    expect(result.metricBases.inadimplencia_bp).toBe('posicao');
    expect(queries.find((query) => 'positionDate' in query)).toMatchObject({ from: '2026-12-01', to: '2026-12-21', positionDate: '2026-12-21' });
  });

  it('PMR → 31 (30000 em 10 dias e 70000 em 40 dias) e PMP → 30 (20000 em 15 dias e 20000 em 45 dias), base caixa', async () => {
    const result = await execute(scenario().sources);
    expect(result.totals.pmr_dias).toBe(31);
    expect(result.totals.pmp_dias).toBe(30);
    expect(rowOf(result.rows, 'pmr_dias')).toMatchObject({ valorDias: 31, situacao: 'calculado' });
    expect(rowOf(result.rows, 'pmp_dias')).toMatchObject({ valorDias: 30, situacao: 'calculado' });
    expect(result.metricBases.pmr_dias).toBe('caixa');
    expect(result.metricBases.pmp_dias).toBe('caixa');
  });

  it('giro e cobertura pelo adaptador da F5-B7: "0.28" → 280 milésimos; "150.82" dias → 151 (NBR 5891); receita recorrente mensal da C3', async () => {
    const result = await execute(scenario().sources);
    expect(result.totals.giro_estoque).toBe(280);
    expect(result.totals.cobertura_dias).toBe(151);
    expect(result.totals.contratos_receita_recorrente_mensal).toBe(71333);
    expect(rowOf(result.rows, 'giro_estoque')).toMatchObject({ valorMilesimos: 280, unidade: 'milesimos' });
  });

  it('conversões puras: centésimos em texto → milésimos e → dias inteiros pela NBR 5891 (meio-par)', () => {
    expect(hundredthsToMilli('0.28')).toBe(280);
    expect(hundredthsToMilli('12.05')).toBe(12050);
    expect(hundredthsToMilli('0.00')).toBe(0);
    expect(hundredthsToDays('150.82')).toBe(151);
    expect(hundredthsToDays('12.50')).toBe(12);
    expect(hundredthsToDays('13.50')).toBe(14);
    expect(hundredthsToDays('12.49')).toBe(12);
    expect(() => hundredthsToMilli('1.2')).toThrow(/REPORT_KPIS_NUMBER_INVALID/u);
    expect(() => hundredthsToDays('abc')).toThrow(/REPORT_KPIS_NUMBER_INVALID/u);
    expect(() => hundredthsToDays('-1.00')).toThrow(/REPORT_KPIS_NUMBER_INVALID/u);
  });

  it('sem vendas a margem é sem base (null), o ticket também; nunca 0 nem infinito', async () => {
    const result = await execute(scenario({ faturamentoCents: 0, vendas: 0, ticketMedioCents: null, cmvCents: 0 }).sources);
    expect(result.totals.margem_bruta_gerencial_bp).toBeNull();
    expect(result.totals.ticket_medio).toBeNull();
    expect(rowOf(result.rows, 'margem_bruta_gerencial_bp')).toMatchObject({ valorPontosBase: null, situacao: 'sem_base' });
    expect(result.restricted).not.toContain('margem_bruta_gerencial_bp');
  });

  it('sem título com vencimento e sem baixa no período: inadimplência, PMR e PMP sem base (null)', async () => {
    const result = await execute(scenario({ dueCents: 0, overdueOpenCents: 0, receivable: [], payable: [] }).sources);
    expect(result.totals).toMatchObject({ inadimplencia_bp: null, pmr_dias: null, pmp_dias: null });
    expect(rowOf(result.rows, 'pmr_dias').situacao).toBe('sem_base');
  });

  it('financeiro sem inventory vê margem null e restricted inventory (giro e cobertura também); os do financeiro aparecem', async () => {
    const { sources, calls } = scenario();
    const result = await execute(sources, {}, { access: FINANCEIRO });
    expect(result.totals).toMatchObject({ margem_bruta_gerencial_bp: null, giro_estoque: null, cobertura_dias: null, ticket_medio: 31000, inadimplencia_bp: 1500,
      pmr_dias: 31, pmp_dias: 30, contratos_receita_recorrente_mensal: 71333 });
    expect(result.restricted).toEqual(expect.arrayContaining(['margem_bruta_gerencial_bp', 'giro_estoque', 'cobertura_dias', 'inventory']));
    expect(rowOf(result.rows, 'margem_bruta_gerencial_bp')).toMatchObject({ situacao: 'sem_acesso', fontesSemAcesso: ['inventory'] });
    // A fonte que a pessoa não vê nem é lida.
    expect(calls.cmv).toBe(0);
    expect(calls.turnover).toBe(0);
  });

  it('estoque sem custo (vendedor com relatórios): margem e giro restritos pelo custo', async () => {
    const result = await execute(scenario().sources, {}, { access: ESTOQUE_SEM_CUSTO });
    expect(result.totals.margem_bruta_gerencial_bp).toBeNull();
    expect(result.totals.giro_estoque).toBeNull();
    expect(result.restricted).toEqual(expect.arrayContaining(['inventory_cost', 'margem_bruta_gerencial_bp', 'giro_estoque']));
    expect(result.totals.ticket_medio).toBe(31000);
    expect(result.totals.inadimplencia_bp).toBeNull();
    expect(result.restricted).toEqual(expect.arrayContaining(['finance_receivables', 'finance_payables']));
  });

  it('FIX-F6-RISCO: estoque "só os seus" (mesmo com custo) não lê o CMV nem o giro da empresa inteira: sem_acesso', async () => {
    const { sources, calls } = scenario();
    const soMeus = access([view('reports'), view('sales'), view('pos'), { resource: 'inventory', actions: ['view', 'edit'], ownOnly: true }]);
    const result = await execute(sources, {}, { access: soMeus });
    expect(result.totals).toMatchObject({ margem_bruta_gerencial_bp: null, giro_estoque: null, cobertura_dias: null, ticket_medio: 31000 });
    for (const chave of ['margem_bruta_gerencial_bp', 'giro_estoque', 'cobertura_dias'] as const) expect(rowOf(result.rows, chave)).toMatchObject({ situacao: 'sem_acesso', fontesSemAcesso: ['inventory'] });
    expect([calls.cmv, calls.turnover]).toEqual([0, 0]);
  });

  it('vendas parciais ("só os seus" ou sem o caixa): ticket e margem saem null com o motivo, partial', async () => {
    const result = await execute(scenario({ salesPartial: true, salesRestricted: ['canal_pdv'] }).sources, {}, { access: GERENTE });
    expect(result.totals.ticket_medio).toBeNull();
    expect(result.totals.margem_bruta_gerencial_bp).toBeNull();
    expect(rowOf(result.rows, 'ticket_medio').situacao).toBe('parcial_pelo_acesso');
    expect(result.partial).toBe(true);
    expect(result.limitations.join(' ')).toMatch(/visão completa/u);
  });

  it('membro sem todas as unidades: margem, giro e cobertura null (o CMV dele não é o da empresa inteira)', async () => {
    const { sources } = scenario({ units: [UNIT_1] });
    const result = await execute(sources, {}, { access: GERENTE, units: [] });
    expect(result.totals.margem_bruta_gerencial_bp).toBeNull();
    expect(result.totals.giro_estoque).toBeNull();
    expect(rowOf(result.rows, 'giro_estoque').situacao).toBe('parcial_pelo_acesso');
    expect(result.totals.ticket_medio).toBe(31000);
  });

  it('gerente com todas as unidades e custo vê margem 9468, giro e cobertura', async () => {
    const result = await execute(scenario({ units: [UNIT_1] }).sources, {}, { access: GERENTE, units: [UNIT_1] });
    expect(result.totals).toMatchObject({ margem_bruta_gerencial_bp: 9468, giro_estoque: 280, cobertura_dias: 151 });
    expect(result.restricted).toEqual([]);
    expect(result.partial).toBe(false);
  });

  it('financeiro restrito a centro de custo: inadimplência, PMR e PMP null (parcial), nada lido do financeiro', async () => {
    const { sources, calls } = scenario();
    const result = await execute(sources, {}, { access: FINANCEIRO_CC });
    expect(result.totals).toMatchObject({ inadimplencia_bp: null, pmr_dias: null, pmp_dias: null });
    expect(rowOf(result.rows, 'inadimplencia_bp').situacao).toBe('parcial_pelo_acesso');
    expect(result.restricted).toEqual(expect.arrayContaining(['inadimplencia_bp', 'pmr_dias', 'pmp_dias']));
    expect(calls.receivables + calls.settlements).toBe(0);
    expect(result.partial).toBe(true);
  });

  describe('leitura conjunta de PMR e PMP: só para quem vê as duas direções inteiras', () => {
    const checkedLabels = (lines: ReadonlyArray<{ label: string }>) => lines.map((line) => line.label.split(' do período')[0]);

    it('quem vê as duas: uma leitura conjunta, nenhuma separada, e o mesmo resultado das leituras separadas', async () => {
      const { sources, calls, directions } = jointScenario();
      const result = await execute(sources, {}, { access: FINANCEIRO });
      expect(result.totals).toMatchObject({ pmr_dias: 31, pmp_dias: 30 });
      expect([calls.bothSettlements, calls.settlements, directions()]).toEqual([1, 0, []]);
      const apart = await execute(scenario({ advanceCents: 5000 }).sources, {}, { access: FINANCEIRO });
      expect(result).toEqual(apart);
    });

    it('só contas a receber: PMR aparece, PMP negado, e nada de contas a pagar é lido', async () => {
      const { sources, calls, directions } = jointScenario();
      const result = await execute(sources, {}, { access: access([view('reports'), view('finance_receivables')]) });
      expect(result.totals).toMatchObject({ pmr_dias: 31, inadimplencia_bp: 1500, pmp_dias: null });
      expect(rowOf(result.rows, 'pmp_dias')).toMatchObject({ valorDias: null, situacao: 'sem_acesso', fontesSemAcesso: ['finance_payables'] });
      expect(result.restricted).toEqual(expect.arrayContaining(['pmp_dias', 'finance_payables']));
      expect(result.restricted).not.toContain('pmr_dias');
      expect([calls.bothSettlements, directions()]).toEqual([0, ['receber']]);
      expect(checkedLabels(result.reconciliation)).toEqual(['Baixas a receber']);
      expect(result.limitations.join(' ')).not.toMatch(/baixa\(s\) a pagar/u);
    });

    it('só contas a pagar: PMP aparece, PMR e inadimplência negados, e nada de contas a receber é lido', async () => {
      const { sources, calls, directions } = jointScenario();
      const result = await execute(sources, {}, { access: access([view('reports'), view('finance_payables')]) });
      expect(result.totals).toMatchObject({ pmr_dias: null, inadimplencia_bp: null, pmp_dias: 30 });
      expect(rowOf(result.rows, 'pmr_dias')).toMatchObject({ valorDias: null, situacao: 'sem_acesso', fontesSemAcesso: ['finance_receivables'] });
      expect(result.restricted).toEqual(expect.arrayContaining(['pmr_dias', 'inadimplencia_bp', 'finance_receivables']));
      expect(result.restricted).not.toContain('pmp_dias');
      expect([calls.bothSettlements, calls.receivables, directions()]).toEqual([0, 0, ['pagar']]);
      expect(checkedLabels(result.reconciliation)).toEqual(['Baixas a pagar']);
      expect(result.limitations.join(' ')).not.toMatch(/baixa\(s\) a receber/u);
    });

    it('"só os seus" em uma das direções: ela sai parcial e sem leitura; a outra é lida sozinha', async () => {
      for (const [mine, free, hidden, shown, direction] of [['finance_payables', 'finance_receivables', 'pmp_dias', 'pmr_dias', 'receber'], ['finance_receivables', 'finance_payables', 'pmr_dias', 'pmp_dias', 'pagar']] as const) {
        const { sources, calls, directions } = jointScenario();
        const result = await execute(sources, {}, { access: access([view('reports'), view(free), view(mine, true)]) });
        expect(rowOf(result.rows, hidden)).toMatchObject({ valorDias: null, situacao: 'parcial_pelo_acesso' });
        expect(rowOf(result.rows, shown).situacao).toBe('calculado');
        expect([calls.bothSettlements, directions()]).toEqual([0, [direction]]);
      }
    });

    it('restrito a centro de custo ou a conta bancária: nenhuma leitura de baixas, conjunta ou separada', async () => {
      const grants = [view('reports'), view('finance_receivables'), view('finance_payables')];
      for (const scopes of [{ bankAccountIds: 'all', costCenterIds: ['cc1'] }, { bankAccountIds: ['b1'], costCenterIds: 'all' }] satisfies Array<EffectiveAccess['scopes']>) {
        const { sources, calls } = jointScenario();
        const result = await execute(sources, {}, { access: access(grants, scopes) });
        expect(result.totals).toMatchObject({ pmr_dias: null, pmp_dias: null, inadimplencia_bp: null });
        expect([calls.bothSettlements, calls.settlements, calls.receivables]).toEqual([0, 0, 0]);
      }
    });
  });

  it('giro indisponível na F5-B7 (contagem cega, razão sem fechar): null com situação indisponível', async () => {
    const result = await execute(scenario({ turnover: null }).sources);
    expect(result.totals.giro_estoque).toBeNull();
    expect(rowOf(result.rows, 'giro_estoque').situacao).toBe('indisponivel');
  });

  it('cada indicador traz as chaves das métricas usadas (todas no catálogo, a do próprio indicador primeiro)', async () => {
    const result = await execute(scenario().sources);
    expect(result.rows.map((row) => row.indicador)).toEqual([...KPI_KEYS]);
    expect(rowOf(result.rows, 'ticket_medio').metricas).toEqual(['ticket_medio', 'faturamento', 'devolucoes_vendas', 'faturamento_liquido_devolucoes', 'vendas_quantidade']);
    expect(rowOf(result.rows, 'margem_bruta_gerencial_bp').metricas).toEqual(['margem_bruta_gerencial_bp', 'faturamento_liquido_devolucoes', 'cmv']);
    expect(rowOf(result.rows, 'inadimplencia_bp').metricas).toEqual(['inadimplencia_bp']);
    expect(rowOf(result.rows, 'pmr_dias').metricas).toEqual(['pmr_dias']);
    expect(rowOf(result.rows, 'contratos_receita_recorrente_mensal').metricas).toEqual(['contratos_receita_recorrente_mensal']);
    for (const row of result.rows) {
      expect(row.metricas[0]).toBe(row.indicador);
      for (const key of row.metricas) {
        expect(result.metrics).toContain(key);
        expect(() => LOOKUP(key)).not.toThrow();
      }
    }
  });

  it('conferência: só com fonte independente (FIX-REV-A, B6: faturamento e CMV deixaram de se comparar com eles mesmos); baixas da base do PMR/PMP × soma direta (com o adiantamento)', async () => {
    const result = await execute(scenario({ advanceCents: 5000 }).sources);
    const lines = result.reconciliation.map((line) => [line.label, line.reportCents, line.sourceCents, line.differenceCents]);
    expect(lines).toEqual([
      ['Baixas a receber do período (base do PMR + adiantamentos) × soma direta das baixas', 105000, 105000, 0],
      ['Baixas a pagar do período (base do PMP + adiantamentos) × soma direta das baixas', 45000, 45000, 0],
    ]);
    expect(result.limitations.join(' ')).toMatch(/adiantamento/u);
    expect(result.totals.pmr_dias).toBe(31);
  });

  it('comparação com o período anterior: margem sem base em nov (sem CMV) entra pela comparação do motor; nada vira 0', async () => {
    const result = await execute(scenario().sources, { comparison: 'periodo_anterior' });
    expect(result.comparison.mode).toBe('periodo_anterior');
    expect(result.totalsComparison?.ticket_medio).toMatchObject({ currentCents: 31000, previousCents: 40000, deltaCents: -9000 });
    // Nov: sem baixa nem vencimento → null; fica fora da comparação.
    expect(result.totalsComparison?.pmr_dias).toBeUndefined();
  });

  it('acesso: sem relatórios → ACCESS_ACTION_DENIED (404 da biblioteca); só relatórios sem nenhuma fonte → ACCESS_ACTION_DENIED; financeiro abre', () => {
    expect(kpisAccess('u', SEM_RELATORIOS)).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    expect(kpisAccess('u', SO_RELATORIOS)).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    expect(kpisAccess('u', FINANCEIRO)).toEqual({ allowed: true });
    expect(kpisAccess('u', OWNER)).toEqual({ allowed: true });
  });

  it('período longo demais (mais de 366 dias) é recusado antes de ler', async () => {
    const { sources, calls } = scenario();
    await expect(execute(sources, { preset: 'personalizado', from: '2025-01-01', to: '2026-12-21' })).rejects.toMatchObject({ code: 'REPORT_PERIOD_TOO_LONG' });
    expect(calls.sales + calls.receivables).toBe(0);
  });

  it('nenhum rótulo de indicador usa "lucro": margem não é lucro', () => {
    for (const metric of INDICATORS_METRICS) expect(metric.label).not.toMatch(/lucro/iu);
    expect(INDICATORS_METRICS.find((metric) => metric.key === 'margem_bruta_gerencial_bp')?.label).toBe('Margem bruta gerencial');
  });
});
