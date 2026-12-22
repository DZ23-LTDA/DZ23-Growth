import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import {
  buildReportResult, metricLookupOf, pageOf, reportFiltersSchema, reportScopeOf, runReport, sortRowsStable, withComparison,
} from '../api/src/reports/engine/index.js';

import type { MetricDefinition, PeriodBasis } from '../shared/src/report-metric.types.js';
import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor, ReportReadInput, ReportScope } from '../api/src/reports/engine/index.js';
import type { LibraryReport, ReportResult, ReportRunContext } from '../api/src/reports/types.js';

/*
 * F6-B2 (REQ-F6-023, REQ-F6-024, REQ-F6-030, REQ-F6-031, REQ-F6-055): o motor com um relatório de teste em memória
 * (`sintetico_teste`) e um catálogo de teste. Valores fechados à mão (dez 12000 × nov 10000 → 2000 / 2000 bp).
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');

const metric = (key: string, label: string, extra: Partial<MetricDefinition> = {}): MetricDefinition => ({
  key, label, unit: 'centavos', basis: 'emissao', origin: { tables: ['tabela_sintetica'], columns: ['valor_cents'] }, formula: 'Σ valor SINTETICO',
  refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma conhecida.'], revealedBy: [{ resource: 'reports', action: 'view' }], estimate: false, domain: 'teste', ...extra,
});
const CATALOGO = [
  metric('sintetico_valor', 'Valor SINTETICO'),
  metric('sintetico_resultado', 'Resultado SINTETICO', { basis: 'competencia', allowedBases: ['competencia', 'caixa'] }),
];
const lookup = metricLookupOf(CATALOGO);

type Linha = { id: string; dia: string; valorCents: number };
const filtros = reportFiltersSchema({ cliente: z.string().max(40).optional() });
type Filtros = z.infer<typeof filtros>;

const DADOS: Linha[] = [
  { id: 'b', dia: '2026-12-10', valorCents: 5_000 },
  { id: 'a', dia: '2026-12-10', valorCents: 4_000 },
  { id: 'c', dia: '2026-12-05', valorCents: 3_000 },
  { id: 'n1', dia: '2026-11-15', valorCents: 10_000 },
  { id: 'y1', dia: '2025-12-05', valorCents: 7_000 },
];

/** Embaralha com semente (cada chamada devolve uma ordem diferente da fonte). */
function embaralhador(seed = 20261221) {
  let state = seed;
  return (rows: readonly Linha[]): Linha[] => {
    const copy = [...rows];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      const other = state % (index + 1);
      [copy[index], copy[other]] = [copy[other]!, copy[index]!];
    }
    return copy;
  };
}

type Variante = {
  metrics?: string[]; metricBases?: Record<string, PeriodBasis>; nullTotalAntesDe?: string;
  mexer?: (result: ReportResult<Linha>) => ReportResult<Linha>;
};

function relatorio(variante: Variante = {}) {
  const runs: Array<{ ctx: ReportRunContext; filters: Filtros }> = [];
  const embaralhar = embaralhador();
  const report: LibraryReport<Filtros, Linha> = {
    key: 'sintetico_teste', title: 'Relatório SINTETICO', module: 'reports',
    access: (actorId, access) => decideAccess(actorId, access, { resource: 'reports', action: 'view' }),
    filters: filtros,
    async run(ctx, filters) {
      runs.push({ ctx, filters });
      const noPeriodo = embaralhar(DADOS).filter((row) => row.dia >= filters.period.from && row.dia <= filters.period.to);
      const ordenadas = sortRowsStable(noPeriodo, [{ key: 'dia', direction: 'desc' }], 'id');
      const { rows, page } = pageOf(ordenadas, filters);
      const total = noPeriodo.reduce((sum, row) => sum + row.valorCents, 0);
      const semBase = variante.nullTotalAntesDe !== undefined && filters.period.from < variante.nullTotalAntesDe;
      const result = buildReportResult(ctx, {
        reportKey: 'sintetico_teste', title: 'Relatório SINTETICO', period: filters.period,
        columns: [{ key: 'dia', label: 'Dia', kind: 'data' }, { key: 'valorCents', label: 'Valor', kind: 'centavos', metricKey: 'sintetico_valor' }],
        rows, page, totals: { valor: semBase ? null : total },
        reconciliation: [{ label: 'Total × fonte SINTETICO', reportCents: total, sourceCents: total, differenceCents: 0, source: 'tabela_sintetica' }],
        metrics: variante.metrics ?? ['sintetico_valor'], ...(variante.metricBases ? { metricBases: variante.metricBases } : {}), limitations: ['Dados SINTETICOS.'],
      }, lookup);
      return variante.mexer ? variante.mexer(result) : result;
    },
  };
  return { report, runs };
}

function memoria() {
  const calls: ReportReadInput[] = [];
  const tx = { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction;
  const executor: ReportReadExecutor = {
    async run(input, work) {
      calls.push(input);
      return work({ tx, dataAsOf: AS_OF });
    },
  };
  return { executor, calls, tx };
}

function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

const escopo = (key: PresetProfileKey = 'dono', units: string[] = []): ReportScope => reportScopeOf({
  tenantId: 'tenant_1', companyId: 'company-1', actorId: `${key}-1`, access: preset(key), memberBusinessUnitIds: units, timeZone: 'America/Sao_Paulo', now: NOW,
});

async function falha(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; statusCode?: number; message?: string };
  }
  throw new Error('era para falhar');
}

const PALAVRAS_EM_INGLES = /\b(the|is|was|not|already|required|invalid)\b/iu;

describe('F6-B2: runReport — página, ordem, comparação, catálogo e retrato', () => {
  it('pageSize 501 → 400 REPORT_PAGE_INVALID antes de abrir a transação (e página/tamanho fora do formato também)', async () => {
    for (const query of [{ pageSize: '501' }, { pageSize: '0' }, { pageSize: 'abc' }, { page: '0' }, { page: '1.5' }, { pageSize: ['1', '2'] }]) {
      const { executor, calls } = memoria();
      const error = await falha(runReport(relatorio().report, escopo(), query, { executor, now: () => NOW, metricLookup: lookup }));
      expect(error, JSON.stringify(query)).toMatchObject({ code: 'REPORT_PAGE_INVALID', statusCode: 400 });
      expect(error.message).not.toMatch(PALAVRAS_EM_INGLES);
      expect(calls).toHaveLength(0);
    }
    const { executor } = memoria();
    const ok = await runReport(relatorio().report, escopo(), { pageSize: '500' }, { executor, now: () => NOW, metricLookup: lookup });
    expect(ok.page).toEqual({ page: 1, pageSize: 500, total: 3 });
  });

  it('duas linhas com o mesmo instante voltam sempre na mesma ordem (desempate pelo id), página a página', async () => {
    const { report } = relatorio();
    const orders: string[][] = [];
    for (let run = 0; run < 6; run += 1) {
      const { executor } = memoria();
      const result = await runReport(report, escopo(), {}, { executor, now: () => NOW, metricLookup: lookup });
      orders.push(result.rows.map((row) => row.id));
    }
    for (const order of orders) expect(order).toEqual(['a', 'b', 'c']);
    const { executor } = memoria();
    const second = await runReport(report, escopo(), { pageSize: '2', page: '2' }, { executor, now: () => NOW, metricLookup: lookup });
    expect(second.rows.map((row) => row.id)).toEqual(['c']);
    expect(second.page).toEqual({ page: 2, pageSize: 2, total: 3 });
  });

  it('comparison=periodo_anterior: 12000 × 10000 → totalsComparison.valor = {deltaCents: 2000, percentBp: 2000}, no MESMO retrato', async () => {
    const { report, runs } = relatorio();
    const { executor, calls, tx } = memoria();
    const result = await runReport(report, escopo(), { comparison: 'periodo_anterior' }, { executor, now: () => NOW, metricLookup: lookup });
    expect(result.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    expect(result.totals).toEqual({ valor: 12_000 });
    expect(result.comparison).toEqual({ mode: 'periodo_anterior', period: { from: '2026-11-10', to: '2026-11-30' } });
    expect(result.totalsComparison).toEqual({ valor: { currentCents: 12_000, previousCents: 10_000, deltaCents: 2_000, percentBp: 2_000 } });
    expect(calls).toHaveLength(1);
    expect(runs.map((run) => run.filters.period)).toEqual([{ from: '2026-12-01', to: '2026-12-21' }, { from: '2026-11-10', to: '2026-11-30' }]);
    expect(runs.every((run) => run.ctx.tx === tx)).toBe(true);
  });

  it('comparison=ano_anterior: dez/2025 7000 → variação 5000, 7143 bp; nenhuma → sem comparação', async () => {
    const { executor } = memoria();
    const result = await runReport(relatorio().report, escopo(), { comparison: 'ano_anterior' }, { executor, now: () => NOW, metricLookup: lookup });
    expect(result.comparison).toEqual({ mode: 'ano_anterior', period: { from: '2025-12-01', to: '2025-12-21' } });
    expect(result.totalsComparison).toEqual({ valor: { currentCents: 12_000, previousCents: 7_000, deltaCents: 5_000, percentBp: 7_143 } });
    const none = await runReport(relatorio().report, escopo(), {}, { executor: memoria().executor, now: () => NOW, metricLookup: lookup });
    expect(none.comparison).toEqual({ mode: 'nenhuma', period: null });
    expect(none.totalsComparison).toBeNull();
  });

  it('total null (restrito ou sem base) não entra na comparação — nunca vira 0', async () => {
    const { executor } = memoria();
    const result = await runReport(relatorio({ nullTotalAntesDe: '2026-12-01' }).report, escopo(), { comparison: 'periodo_anterior' }, { executor, now: () => NOW, metricLookup: lookup });
    expect(result.totals).toEqual({ valor: 12_000 });
    expect(result.totalsComparison).toEqual({});
    const base = { totals: { a: 1, b: null, c: 5 } } as unknown as ReportResult<Linha>;
    const previous = { totals: { a: 0, b: 3, c: null }, period: { from: '2026-11-01', to: '2026-11-30' } } as unknown as ReportResult<unknown>;
    expect(withComparison(base, previous, 'periodo_anterior').totalsComparison).toEqual({ a: { currentCents: 1, previousCents: 0, deltaCents: 1, percentBp: null } });
  });

  it('metrics só com chaves do catálogo: chave fora → erro de programação (500 REPORT_ENGINE_CONTRACT), nenhum número sai', async () => {
    const fora = await falha(runReport(relatorio({ metrics: ['nao_existe'] }).report, escopo(), {}, { executor: memoria().executor, now: () => NOW, metricLookup: lookup }));
    expect(fora).toMatchObject({ code: 'REPORT_ENGINE_CONTRACT', statusCode: 500 });
    // Mesmo quem monta o envelope à mão (sem buildReportResult) é conferido.
    const mexido = relatorio({ mexer: (result) => ({ ...result, metrics: [...result.metrics, 'nao_existe'], metricBases: { ...result.metricBases, nao_existe: 'emissao' } }) });
    expect(await falha(runReport(mexido.report, escopo(), {}, { executor: memoria().executor, now: () => NOW, metricLookup: lookup }))).toMatchObject({ code: 'REPORT_ENGINE_CONTRACT' });
    const semBase = relatorio({ mexer: (result) => ({ ...result, metricBases: {} }) });
    expect(await falha(runReport(semBase.report, escopo(), {}, { executor: memoria().executor, now: () => NOW, metricLookup: lookup }))).toMatchObject({ code: 'REPORT_ENGINE_CONTRACT' });
  });

  it('metricBases: a base padrão da métrica; a escolhida só se permitida (R-F6-04)', async () => {
    const padrao = await runReport(relatorio().report, escopo(), {}, { executor: memoria().executor, now: () => NOW, metricLookup: lookup });
    expect(padrao.metrics).toEqual(['sintetico_valor']);
    expect(padrao.metricBases).toEqual({ sintetico_valor: 'emissao' });
    const caixa = await runReport(relatorio({ metrics: ['sintetico_valor', 'sintetico_resultado'], metricBases: { sintetico_resultado: 'caixa' } }).report, escopo(), {},
      { executor: memoria().executor, now: () => NOW, metricLookup: lookup });
    expect(caixa.metricBases).toEqual({ sintetico_valor: 'emissao', sintetico_resultado: 'caixa' });
    const proibida = relatorio({ metrics: ['sintetico_resultado'], metricBases: { sintetico_resultado: 'posicao' } });
    expect(await falha(runReport(proibida.report, escopo(), {}, { executor: memoria().executor, now: () => NOW, metricLookup: lookup }))).toMatchObject({ code: 'REPORT_ENGINE_CONTRACT' });
  });

  it('dataAsOf = instante do retrato; generatedAt = relógio; fuso, período e limitações no envelope; executor recebe escopo e tempo-limite', async () => {
    const { executor, calls } = memoria();
    const result = await runReport(relatorio().report, escopo(), {}, { executor, now: () => NOW, metricLookup: lookup });
    expect(result).toMatchObject({
      reportKey: 'sintetico_teste', dataAsOf: AS_OF.toISOString(), generatedAt: NOW.toISOString(), timeZone: 'America/Sao_Paulo',
      period: { from: '2026-12-01', to: '2026-12-21' }, partial: false, restricted: [], limitations: ['Dados SINTETICOS.'],
      reconciliation: [{ reportCents: 12_000, sourceCents: 12_000, differenceCents: 0 }],
    });
    expect(calls).toEqual([{ tenantId: 'tenant_1', companyId: 'company-1', businessUnitIds: 'all', statementTimeoutMs: 15_000 }]);
    const member = memoria();
    const { report, runs } = relatorio();
    await runReport(report, escopo('vendedor', []), {}, { executor: member.executor, now: () => NOW, metricLookup: lookup, statementTimeoutMs: 50 });
    expect(member.calls[0]).toMatchObject({ businessUnitIds: [], statementTimeoutMs: 50 });
    expect(runs[0]!.ctx.businessUnitIds).toEqual([]);
  });

  it('período: personalizado com data lixo → 422 REPORT_PERIOD_INVALID; 367 dias por dia → 422 REPORT_PERIOD_TOO_LONG; por mês passa', async () => {
    const lixo = await falha(runReport(relatorio().report, escopo(), { preset: 'personalizado', from: 'lixo', to: '2026-12-01' }, { executor: memoria().executor, now: () => NOW, metricLookup: lookup }));
    expect(lixo).toMatchObject({ code: 'REPORT_PERIOD_INVALID', statusCode: 422 });
    const longo = { preset: 'personalizado', from: '2025-01-01', to: '2026-01-02' };
    expect(await falha(runReport(relatorio().report, escopo(), longo, { executor: memoria().executor, now: () => NOW, metricLookup: lookup }))).toMatchObject({ code: 'REPORT_PERIOD_TOO_LONG', statusCode: 422 });
    const mensal = await runReport(relatorio().report, escopo(), { ...longo, granularity: 'mes' }, { executor: memoria().executor, now: () => NOW, metricLookup: lookup });
    expect(mensal.period).toEqual({ from: '2025-01-01', to: '2026-01-02' });
  });

  it('campo desconhecido, comparação ou granularidade fora da lista → 400 REPORT_QUERY_INVALID em português, sem abrir transação', async () => {
    for (const query of [{ lixo: '1' }, { comparison: 'semestre' }, { granularity: 'ano' }, { cliente: 'x'.repeat(41) }, { preset: ['mes_atual', 'hoje'] }]) {
      const { executor, calls } = memoria();
      const error = await falha(runReport(relatorio().report, escopo(), query, { executor, now: () => NOW, metricLookup: lookup }));
      expect(error, JSON.stringify(query)).toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
      expect(error.message).not.toMatch(PALAVRAS_EM_INGLES);
      expect(JSON.stringify(error.details ?? {})).not.toContain('xxxxxxxx');
      expect(calls).toHaveLength(0);
    }
    const ok = await runReport(relatorio().report, escopo(), { cliente: 'Ana SINTETICO', companyId: 'company-1' }, { executor: memoria().executor, now: () => NOW, metricLookup: lookup });
    expect(ok.totals).toEqual({ valor: 12_000 });
  });

  it('conferência com diferença errada, total fracionado ou página maior que o limite → erro de programação', async () => {
    const casos: Array<(result: ReportResult<Linha>) => ReportResult<Linha>> = [
      (result) => ({ ...result, reconciliation: [{ label: 'x', reportCents: 10, sourceCents: 7, differenceCents: 0, source: 'y' }] }),
      (result) => ({ ...result, totals: { valor: 1.5 } }),
      (result) => ({ ...result, page: { page: 1, pageSize: 501, total: 1 } }),
      (result) => ({ ...result, dataAsOf: '2026-01-01T00:00:00.000Z' }),
      (result) => ({ ...result, columns: [...result.columns, { key: 'x', label: 'X', kind: 'centavos', metricKey: 'sintetico_resultado' }] }),
    ];
    for (const mexer of casos) {
      expect(await falha(runReport(relatorio({ mexer }).report, escopo(), {}, { executor: memoria().executor, now: () => NOW, metricLookup: lookup }))).toMatchObject({ code: 'REPORT_ENGINE_CONTRACT' });
    }
  });

  it('esquema de filtros que perde os campos comuns (sem reportFiltersSchema) → erro de programação', async () => {
    const solto: LibraryReport<Filtros, Linha> = { ...relatorio().report, filters: z.object({ cliente: z.string().optional() }) as unknown as typeof filtros };
    expect(await falha(runReport(solto, escopo(), {}, { executor: memoria().executor, now: () => NOW, metricLookup: lookup }))).toMatchObject({ code: 'REPORT_ENGINE_CONTRACT' });
  });
});
