/**
 * F7-C2: relatórios da API v1, só leitura. Quais abrem e com que recorte é decisão da biblioteca, com perfil ∩ escopos: o relatório de vendas,
 * por exemplo, pede `reports:read` E `sales:read`. O que a pessoa vê em parte sai marcado (`partial`, `restricted`), como na tela.
 */
import { z } from 'zod';

import { COLUMN_KINDS } from '../../../reports/types.js';
import { screenInput, snakeKey } from '../serializers.js';
import { date, pageQuery } from '../spec.js';
import { onScreen, paged } from './route.js';

import type { ColumnKind, ReportResult } from '../../../reports/types.js';
import type { PublicApiRouteSpec } from '../spec.js';
import type { V1Routes } from './route.js';

const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const report = z.object({
  key: z.string(), title: z.string(), period: z.object({ from: z.string(), to: z.string() }), time_zone: z.string(), generated_at: z.string(), data_as_of: z.string(),
  columns: z.array(z.object({ key: z.string(), label: z.string(), kind: z.enum(COLUMN_KINDS as [ColumnKind, ...ColumnKind[]]) })),
  rows: z.array(z.record(z.string(), cell)).describe('Só as colunas de `columns`. Coluna `centavos` é inteiro e o nome termina em `_cents`.'),
  totals: z.record(z.string(), z.number().int().nullable()).describe('Total em dinheiro é inteiro e o nome termina em `_cents`; null = o acesso não revela ou não há base.'),
  partial: z.boolean().describe('O acesso da pessoa responsável cortou parte dos dados.'), restricted: z.array(z.string()), limitations: z.array(z.string()),
});

const tag = 'Relatórios';
export const REPORT_SPECS = {
  list: {
    method: 'GET', url: '/api/v1/reports', scope: 'reports:read', action: 'view', tag, summary: 'Relatórios que esta credencial abre', description: 'Cada relatório também pede o escopo do assunto dele (ex.: sales:read para vendas).',
    item: z.object({ key: z.string(), title: z.string(), module: z.string() }), shape: 'lista',
  },
  run: {
    method: 'GET', url: '/api/v1/reports/:key', scope: 'reports:read', action: 'view', tag, summary: 'Executa um relatório', description: 'Além destes, cada relatório aceita os próprios filtros, com o nome da tela em snake_case; filtro desconhecido é recusado.',
    query: pageQuery({
      preset: z.enum(['hoje', 'ontem', 'ultimos_7_dias', 'ultimos_30_dias', 'mes_atual', 'mes_anterior', 'trimestre_atual', 'ano_atual', 'ano_anterior', 'personalizado']).optional(), from: date.optional(), to: date.optional(),
      granularity: z.enum(['dia', 'semana', 'mes']).optional(),
    }).catchall(z.string().max(200)),
    item: report, shape: 'registro_paginado',
  },
} as const satisfies Record<string, PublicApiRouteSpec>;

/** Valor em dinheiro sempre com o sufixo da API. */
const named = (key: string, money: boolean): string => (money && !snakeKey(key).endsWith('_cents') ? `${snakeKey(key)}_cents` : snakeKey(key));

function publicReport(result: ReportResult<unknown>, metricUnit: (key: string) => string | undefined) {
  const columns = result.columns.map(({ key, label, kind }) => ({ source: key, key: named(key, kind === 'centavos'), label, kind }));
  const names = new Map(columns.map(({ source, key }) => [source, key]));
  const { reportKey: key, title, period, timeZone, generatedAt, dataAsOf, partial, limitations } = result;
  return {
    key, title, period, timeZone, generatedAt, dataAsOf, partial, limitations,
    columns: columns.map(({ source: _source, ...column }) => column),
    rows: result.rows.map((row) => Object.fromEntries(columns.map((column) => [column.key, (row as Record<string, unknown>)[column.source] ?? null]))),
    totals: Object.fromEntries(Object.entries(result.totals).map(([name, value]) => [names.get(name) ?? named(name, metricUnit(name) === 'centavos'), value])),
    restricted: result.restricted.map((name) => names.get(name) ?? named(name, metricUnit(name) === 'centavos')),
  };
}

export const reportRoutes: V1Routes = ({ reports }) => [
  { spec: REPORT_SPECS.list, read: async ({ request }) => (await onScreen(request, {}, reports.list)).items },
  {
    spec: REPORT_SPECS.run, guard: reports.guard,
    read: async ({ request, query, page }) => {
      const { key } = request.params as { key: string };
      const { report: result } = await onScreen(request, { query: { ...screenInput(query), ...paged(page) }, params: { key } }, reports.run);
      return { item: publicReport(result, reports.metricUnit), total: result.page?.total ?? 0 };
    },
  },
];
