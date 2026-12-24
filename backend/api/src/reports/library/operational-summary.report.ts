import { z } from 'zod';

import { decideAccess } from '../../access-control/access-policy.js';
import { METRIC_CATALOG } from '../catalog/index.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema } from '../engine/index.js';
import { bpToPercentString, centsToDecimalString } from '../export/cells.js';
import { postgresOperationalSummaryReader } from '../indicators/operational-summary.reader.js';
import {
  OPERATIONAL_BLOCKS, OPERATIONAL_BLOCK_SOURCES, OPERATIONAL_SOURCE_TARGETS, operationalIndicators, summarizeOperational,
} from '../indicators/operational-summary.service.js';
import { postgresOperationalRawReader } from '../reconciliation/operational-raw.reader.js';
import { operationalConference } from './operational-conference.js';
import { postgresOperationalListsReader } from './operational-lists.reader.js';

import type { OperationalBlockKey, OperationalIndicator } from '../indicators/operational-summary.service.js';
import type { ReconciliationLine } from '../types.js';
import type { LongPeriodReport, OperationalListsOptions } from './operational-lists.report.js';

/*
 * FIX-L1 (R-F6-33): a "Visão consolidada" da antiga página (o CSV `kpis-consolidados.csv`) como relatório do servidor. É o resumo
 * operacional escrito em linhas: os números vêm de `summarizeOperational`, nada é somado aqui.
 *
 * `Valor` é o texto que a tela mostra ("R$ 300,00", "66,67 %"); as colunas ao lado trazem o mesmo número como número, para conta na
 * planilha. Fonte sem acesso não vira zero: a área não aparece e entra em "Sem acesso pelo seu perfil".
 */

export const OPERATIONAL_SUMMARY_REPORT_KEY = 'resumo_operacional';
const TITLE = 'Resumo da empresa';

/** As áreas na ordem e com o nome dos cartões da tela. */
const AREAS: ReadonlyArray<readonly [OperationalBlockKey, string]> = Object.freeze([
  ['financeiro', 'Financeiro'], ['crm', 'Funil de vendas'], ['caixa', 'Caixa (PDV)'], ['clientes', 'Clientes'], ['tarefas', 'Tarefas'],
  ['produtos', 'Produtos e serviços'], ['conversas', 'Atendimentos'],
] as const);

export const operationalSummaryFiltersSchema = reportFiltersSchema({
  /** Áreas da tela, separadas por vírgula; vazio = todas. */
  blocos: z.preprocess(
    (value) => (value === undefined || value === '' ? [...OPERATIONAL_BLOCKS] : typeof value === 'string' ? value.split(',').map((item) => item.trim()) : value),
    z.array(z.enum(OPERATIONAL_BLOCKS, { error: 'Filtro blocos: use os nomes das áreas do resumo.' })).min(1).max(OPERATIONAL_BLOCKS.length),
  ),
});
type Filters = z.output<typeof operationalSummaryFiltersSchema>;

export interface OperationalSummaryRow {
  area: string;
  indicador: string;
  valor: string;
  valorCents: number | null;
  quantidade: number | null;
  percentualBp: number | null;
}

/** Ponto de milhar num decimal já em texto ("1234567,89" → "1.234.567,89"). */
function thousands(decimal: string): string {
  const [whole = '', fraction] = decimal.split(',');
  const grouped = whole.replace(/\B(?=(?:\d{3})+$)/gu, '.');
  return fraction === undefined ? grouped : `${grouped},${fraction}`;
}

/** O valor como a tela o escreve. */
function shownValue({ kind, value }: OperationalIndicator): string {
  if (value === null) return 'sem base';
  if (kind === 'inteiro') return thousands(String(value));
  if (kind === 'pontos_base') return `${thousands(bpToPercentString(value, ','))} %`;
  const amount = thousands(centsToDecimalString(value, ','));
  return amount.startsWith('-') ? `-R$ ${amount.slice(1)}` : `R$ ${amount}`;
}

export function createOperationalSummaryReport(options: OperationalListsOptions = {}): LongPeriodReport<Filters, OperationalSummaryRow> {
  const reader = options.reader ?? postgresOperationalListsReader;
  const summaryReader = options.summaryReader ?? postgresOperationalSummaryReader;
  const rawReader = options.rawReader ?? postgresOperationalRawReader;
  const lookup = options.metricLookup ?? metricLookupOf(METRIC_CATALOG);
  return {
    key: OPERATIONAL_SUMMARY_REPORT_KEY,
    title: TITLE,
    // Financeiro é do núcleo (sempre ligado): o resumo aparece para todo ramo e cada área se esconde sozinha, como em "Indicadores".
    module: 'finance',
    longPeriod: true,
    filters: operationalSummaryFiltersSchema,
    access: (actorId, access) => (OPERATIONAL_SOURCE_TARGETS.some((target) => decideAccess(actorId, access, target).allowed)
      ? { allowed: true } : { allowed: false, code: 'ACCESS_ACTION_DENIED' }),
    async run(ctx, filters) {
      const disabled = await reader.disabledModules(ctx.tx, { tenantId: ctx.tenantId, companyId: ctx.companyId });
      const enabledBlocks = new Set(filters.blocos.filter((block) => OPERATIONAL_BLOCK_SOURCES[block].modules.some((moduleId) => !disabled.has(moduleId))));
      const summary = await summarizeOperational({ ctx, period: filters.period, enabledBlocks, reader: summaryReader });
      const reconciliation: ReconciliationLine[] = [];
      // Uma área por vez: é uma conexão só.
      for (const [block, area] of AREAS) reconciliation.push(...await operationalConference({ ctx, period: filters.period, block, area, blocks: summary.blocks, reader: rawReader }));
      return buildReportResult(ctx, {
        reportKey: OPERATIONAL_SUMMARY_REPORT_KEY,
        title: TITLE,
        period: filters.period,
        columns: [
          { key: 'area', label: 'Área', kind: 'texto' }, { key: 'indicador', label: 'Indicador', kind: 'texto' }, { key: 'valor', label: 'Valor', kind: 'texto' },
          { key: 'valorCents', label: 'Valor (R$)', kind: 'centavos' }, { key: 'quantidade', label: 'Quantidade', kind: 'inteiro' }, { key: 'percentualBp', label: 'Percentual', kind: 'pontos_base' },
        ],
        rows: AREAS.flatMap(([block, area]) => operationalIndicators(summary.blocks, block).map((indicator): OperationalSummaryRow => ({
          area,
          indicador: indicator.label,
          valor: shownValue(indicator),
          valorCents: indicator.kind === 'centavos' ? indicator.value : null,
          quantidade: indicator.kind === 'inteiro' ? indicator.value : null,
          percentualBp: indicator.kind === 'pontos_base' ? indicator.value : null,
        }))),
        page: null,
        // Cada linha já é o total do indicador: repetir a lista de totais só duplicaria os números (como em "Indicadores").
        totals: {},
        reconciliation,
        metrics: summary.metrics,
        partial: summary.partial,
        restricted: summary.restricted,
        limitations: summary.limitations,
      }, lookup);
    },
  };
}

/** O resumo com os leitores reais (linha da junção em `reports/library/index.ts`). */
export const operationalSummaryReport = createOperationalSummaryReport();
