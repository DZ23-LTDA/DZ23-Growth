import pino from 'pino';

import { GOODS_MARGIN_NOTE, MARGIN_NOTE, OVERDUE_NOTE, PMR_CARD_NOTE } from '../../../../shared/src/report-metric-texts.js';
import { assertSafeCents, formatBRL } from '../../../../shared/src/money.js';
import { zonedInstant } from '../../../../shared/src/business-date.js';
import { netWeightedAverageDays, ratioBp } from '../../../../shared/src/report-compare.js';
import { assertPeriodLimit } from '../../../../shared/src/report-period.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { createLoggerOptions } from '../../core/logger.js';
import { isRestrictedVisibility, titleVisibilityFor } from '../../finance/ledger/title-visibility.js';
import { InventoryAnalyticsService } from '../../inventory/analytics/index.js';
import { canViewInventoryCost } from '../../inventory/ledger/index.js';
import { METRIC_CATALOG } from '../catalog/index.js';
import { INDICATORS_METRICS } from '../catalog/metrics/indicadores.metrics.js';
import { buildReportResult, isStatementTimeout, metricLookupOf, reportFiltersSchema, reportOwnOnly, sqlStateOf } from '../engine/index.js';
import { percentText } from '../export/cells.js';
import { restrictedNames } from '../restricted-names.js';
import { cmvBySaleDay } from './cmv.reader.js';
import { cmvAccess, nextDate } from './cmv.report.js';
import { postgresGoodsMargin } from './goods-margin.reader.js';
import { postgresSalesTaxes } from './sales-taxes.reader.js';
import { contractsFiltersSchema, createContractsReport } from './contracts.report.js';
import { postgresInventoryPositionReader } from './inventory-position.reader.js';
import { postgresKpisReader } from './kpis.reader.js';
import { postgresSalesChannelReader } from './sales-channel.reader.js';
import { RETURNS_CHECK_LABEL, createSalesReport, salesFiltersSchema } from './sales.report.js';

import type { z } from 'zod';
import type { MetricUnit } from '../../../../shared/src/report-metric.types.js';
import type { BusinessDate, Period } from '../../../../shared/src/report-period.js';
import type { AccessDecision } from '../../access-control/access-policy.js';
import type { AccessResource, EffectiveAccess } from '../../access-control/access.types.js';
import type { MetricLookup } from '../engine/index.js';
import type { LibraryReport, ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';
import type { GoodsMarginFacts } from './goods-margin.reader.js';
import type { SalesTaxesFacts } from './sales-taxes.reader.js';
import type { KpisReader, KpisSettlementsFacts } from './kpis.reader.js';

/*
 * F6-C6 (REQ-F6-008, REQ-F6-025, REQ-F6-038, REQ-F6-034; ADR-0009 §2.3; plano, decisão 9; R-F6-05): INDICADORES (KPIs) com
 * fórmula fechada, base e fonte declaradas.
 *
 * Fonte única (decisão 1): nenhum número de outra área é recalculado aqui. O relatório CHAMA os relatórios da biblioteca que
 * já existem, no MESMO `tx` (uma conexão, um retrato READ ONLY REPEATABLE READ), com o acesso de quem vê:
 *   - ticket médio e faturamento líquido = relatório de vendas por canal (C5, `createSalesReport`, venda do PDV contada uma vez);
 *   - CMV das margens = as saídas do razão de estoque, com o custo no dia da venda e o do devolvido no dia em que o financeiro lançou a nota (`cmvBySaleDay`, PEND-218);
 *   - receita recorrente mensal = relatório de contratos (C3, `createContractsReport`);
 *   - giro e cobertura = indicadores do estoque da F5-B7 (`InventoryAnalyticsService`, adaptador da C5 sobre o `tx`);
 *   - inadimplência, PMR e PMP = leitor novo do financeiro (`kpis.reader.ts`).
 * Contas: margem = ratioBp(líquido − CMV, líquido), com líquido = faturamento − devoluções (R-F6-61), sem o que foi vendido de item sem custo lançado (PEND-330); inadimplência = ratioBp(aberto vencido, total com vencimento);
 * PMR/PMP = netWeightedAverageDays das baixas do período (A3). Percentual em pontos-base, dias inteiros, NBR 5891; base 0 →
 * `null` ("sem base"), nunca 0.
 *
 * Acesso: abrir os indicadores = `reports.view` e ao menos uma fonte. Cada indicador entra só se a pessoa vê TODAS as fontes
 * dele (senão `null`, a chave do indicador e a fonte que falta em `restricted`, situação `sem_acesso`) e a visão COMPLETA
 * delas (com "só os seus", centro de custo ou conta restritos, ou sem todas as unidades: `null`, situação
 * `parcial_pelo_acesso`, `partial: true`) — um indicador da empresa feito com metade dos dados seria um número errado. A
 * fonte que a pessoa não vê nem é lida.
 *
 * Só lê: nenhuma escrita, nenhum serviço de escrita, nenhuma segunda conexão.
 */

export const KPIS_REPORT_KEY = 'indicadores';
export const KPIS_REPORT_TITLE = 'Indicadores';
/** Financeiro é do núcleo (sempre ligado): os indicadores aparecem para todo ramo; cada indicador se esconde sozinho. */
export const KPIS_REPORT_MODULE = 'finance';

export const KPI_KEYS = Object.freeze([
  'ticket_medio', 'margem_bruta_gerencial_bp', 'margem_mercadoria_bp', 'inadimplencia_bp', 'pmr_dias', 'pmp_dias', 'giro_estoque', 'cobertura_dias',
  'contratos_receita_recorrente_mensal',
] as const);
export type KpiKey = (typeof KPI_KEYS)[number];

/** Métricas do catálogo que cada indicador usa (a do próprio indicador primeiro; depois os componentes). */
const KPI_METRICS: Readonly<Record<KpiKey, readonly string[]>> = Object.freeze({
  ticket_medio: ['ticket_medio', 'faturamento', 'devolucoes_vendas', 'faturamento_liquido_devolucoes', 'vendas_quantidade'],
  margem_bruta_gerencial_bp: ['margem_bruta_gerencial_bp', 'faturamento_liquido_devolucoes', 'cmv'],
  margem_mercadoria_bp: ['margem_mercadoria_bp', 'vendas_itens_faturamento', 'devolucoes_vendas', 'cmv'],
  inadimplencia_bp: ['inadimplencia_bp'],
  pmr_dias: ['pmr_dias'],
  pmp_dias: ['pmp_dias'],
  giro_estoque: ['giro_estoque'],
  cobertura_dias: ['cobertura_dias'],
  contratos_receita_recorrente_mensal: ['contratos_receita_recorrente_mensal'],
});
const METRIC_KEYS: readonly string[] = Object.freeze([...new Set(KPI_KEYS.flatMap((key) => KPI_METRICS[key]))]);

/** Fontes que, vistas por quem abre, deixam ao menos um indicador aparecer. */
const SOURCE_RESOURCES: readonly AccessResource[] = Object.freeze(['sales', 'pos', 'inventory', 'finance_receivables', 'finance_payables', 'contracts']);
/** Nome da "fonte" do custo do estoque em `restricted` (estoque visto sem custo, R-F5-08/R-F5-20). */
const INVENTORY_COST = 'inventory_cost';

export const kpisFiltersSchema = reportFiltersSchema({});
export type KpisFilters = z.output<typeof kpisFiltersSchema>;

export type KpiSituation = 'calculado' | 'sem_base' | 'sem_acesso' | 'parcial_pelo_acesso' | 'indisponivel';

export interface KpiRow {
  indicador: KpiKey;
  rotulo: string;
  unidade: MetricUnit;
  /** O valor vai na coluna da unidade dele; as outras ficam `null`. */
  valorCentavos: number | null;
  valorPontosBase: number | null;
  valorDias: number | null;
  valorMilesimos: number | null;
  situacao: KpiSituation;
  /** Chaves do catálogo usadas pelo indicador (a dele primeiro). */
  metricas: string[];
  /** Fontes que a pessoa não vê (situação `sem_acesso`). */
  fontesSemAcesso: string[];
}

const COLUMNS: readonly ReportColumn[] = Object.freeze([
  { key: 'rotulo', label: 'Indicador', kind: 'texto' },
  { key: 'valorCentavos', label: 'Valor (R$)', kind: 'centavos' },
  { key: 'valorPontosBase', label: 'Valor (%)', kind: 'pontos_base' },
  { key: 'valorDias', label: 'Valor (dias)', kind: 'dias' },
  { key: 'valorMilesimos', label: 'Valor (vezes)', kind: 'milesimos' },
  { key: 'situacao', label: 'Situação', kind: 'texto' },
] satisfies ReportColumn[]);

/** O que uma fonte (relatório da biblioteca) devolve e os indicadores leem. */
export type KpiSourceResult = Pick<ReportResult<unknown>, 'totals' | 'partial' | 'restricted' | 'notices'> & { reconciliation?: readonly ReconciliationLine[] };

/** Giro e cobertura da empresa inteira pela F5-B7 (texto com 2 casas); `null` = indisponível (cega, razão sem fechar, recorte). */
export type KpiTurnover = { turns: string | null; coverageDays: string | null } | null;

/** As fontes dos indicadores. Padrão: os relatórios e leitores reais (`postgresKpiSources`). */
export interface KpiSources {
  /**
   * FIX-REV-A (A2): roda uma fonte separada das outras, para a falha dela não derrubar os indicadores que não a usam (no Postgres, um
   * ponto de retorno na mesma transação). Sem ela, roda direto.
   */
  isolate?<T>(ctx: ReportRunContext, work: (ctx: ReportRunContext) => Promise<T>): Promise<T>;
  companyUnitIds(ctx: ReportRunContext): Promise<string[]>;
  sales(ctx: ReportRunContext, period: Period): Promise<KpiSourceResult>;
  /** CMV da margem: o custo no dia da venda, e o do devolvido no dia em que o financeiro lançou a nota de devolução (`cmvBySaleDay`). */
  cmv(ctx: ReportRunContext, period: Period): Promise<KpiSourceResult>;
  /** PEND-218: venda e custo só da mercadoria, da empresa inteira. */
  goods(ctx: ReportRunContext, period: Period): Promise<GoodsMarginFacts>;
  /** ICMS, PIS e Cofins das vendas do período, menos os das devoluções, da empresa inteira. */
  taxes(ctx: ReportRunContext, period: Period): Promise<SalesTaxesFacts>;
  contracts(ctx: ReportRunContext, period: Period): Promise<KpiSourceResult>;
  turnover(ctx: ReportRunContext, period: Period): Promise<KpiTurnover>;
  finance: KpisReader;
}

const BASE_LIMITATIONS: readonly string[] = Object.freeze([
  'Cada indicador tem a fórmula, a base de período e a origem escritas no catálogo ("Sobre esta métrica"); nenhum é estimativa.',
  'Ticket médio e margem usam o faturamento LÍQUIDO (faturamento − devoluções do período). A margem ainda tira o ICMS, o PIS e a Cofins das notas de venda.',
  MARGIN_NOTE,
  GOODS_MARGIN_NOTE,
  'Margem bruta GERENCIAL (não contábil), composta: faturamento líquido e CMV, sem o que foi vendido de item sem custo lançado (o relatório avisa quanto). O custo conta no dia da venda, mesmo que a mercadoria tenha saído do estoque em outro dia, e o do que o cliente devolveu, no dia em que o financeiro lançou a devolução; peça de ordem de serviço ainda não faturada espera a venda. Margem não é lucro (o lucro é o resultado da DRE gerencial).',
  'A nota de devolução tira o valor do faturamento, mas não devolve a mercadoria ao estoque: o CMV só diminui quando a volta foi registrada no estoque. Nas margens, o custo do que voltou sai no dia em que o financeiro lançou a devolução, junto com o valor dela, qualquer que seja o dia em que a volta foi registrada: com o mês fechado, é o primeiro dia aberto. Nota de devolução cancelada: a venda e o custo voltam juntos.',
  'Faturamento e devoluções são conferidos no relatório de vendas por canal, e o CMV, no relatório de CMV; a conferência diária refaz a margem venda por venda, com as notas de devolução e o que saiu do estoque em cada venda.',
  'Inadimplência é a posição no fim do período (ou hoje, se o período ainda não acabou); PMR e PMP são das baixas pagas no período, só as com dinheiro de fato (devolução, retenção e outras baixas sem dinheiro ficam fora).',
  `Inadimplência: só as parcelas que vencem dentro do período. ${OVERDUE_NOTE}`,
  PMR_CARD_NOTE,
  'Um indicador só aparece com a visão completa das fontes dele; sem acesso a uma fonte, ou com acesso parcial, ele sai vazio com o motivo.',
  'Relatório da empresa ativa; outras empresas do grupo ficam de fora.',
]);
const SALES_PARTIAL = 'Parcial pelo seu acesso: ticket médio e margem só aparecem com a visão completa de vendas e do caixa (sem "só os seus" e com todas as unidades).';
const SALES_TIMEOUT = 'Ticket médio e margem indisponíveis: a soma das vendas passou do tempo-limite. Escolha um período menor. Os outros indicadores não dependem dela.';
const SALES_FAILED = 'Ticket médio e margem indisponíveis: a soma das vendas falhou. Tente de novo; se continuar, avise o suporte. Os outros indicadores não dependem dela.';
const CMV_TIMEOUT = 'Margem indisponível: a soma do CMV passou do tempo-limite. Escolha um período menor.';
const CMV_FAILED = 'Margem indisponível: a soma do CMV falhou. Tente de novo; se continuar, avise o suporte.';
const GOODS_TIMEOUT = 'Margem indisponível: a soma por item passou do tempo-limite. Escolha um período menor.';
const GOODS_FAILED = 'Margem indisponível: a soma por item falhou. Tente de novo; se continuar, avise o suporte.';
const TAXES_TIMEOUT = 'Margem bruta gerencial indisponível: a soma dos impostos das notas passou do tempo-limite. Escolha um período menor.';
const TAXES_FAILED = 'Margem bruta gerencial indisponível: a soma dos impostos das notas falhou. Tente de novo; se continuar, avise o suporte.';
const UNITS_PARTIAL = 'Parcial pelo seu acesso: margem, giro e cobertura só aparecem para quem vê os depósitos de todas as unidades.';
const RECEIVABLES_PARTIAL = 'Parcial pelo seu acesso: inadimplência e PMR só aparecem para quem vê as contas a receber da empresa inteira (sem "só os seus" e sem centro de custo ou conta restritos).';
const PAYABLES_PARTIAL = 'Parcial pelo seu acesso: o PMP só aparece para quem vê as contas a pagar da empresa inteira (sem "só os seus" e sem centro de custo ou conta restritos).';
const CONTRACTS_PARTIAL = 'Parcial pelo seu acesso: a receita recorrente mensal só aparece para quem vê os contratos da empresa inteira (sem "só os seus").';
const STOCK_FUTURE = 'Giro e cobertura: o período termina depois de hoje (o dia ainda não aconteceu); escolha um fim até hoje para vê-los.';
const STOCK_UNAVAILABLE = 'Giro e cobertura indisponíveis pelas regras do estoque: contagem cega em andamento ou razão que não fecha no período.';
const NO_ACCESS = (names: readonly string[]) => `Sem acesso a ${restrictedNames(names)}: os indicadores que dependem disso saem vazios.`;
const EARLIER_REVERSALS = (direction: 'receber' | 'pagar', count: number) =>
  `${count} ${count === 1 ? 'baixa' : 'baixas'} a ${direction} de antes do período ${count === 1 ? 'foi estornada' : 'foram estornadas'} nele: o valor sai deste período, não do mês em que foi pago. Se os estornos passam das baixas, o prazo médio fica sem base.`;
const ADVANCES = (direction: 'receber' | 'pagar', count: number) =>
  `${count} baixa(s) a ${direction} paga(s) antes da emissão do título (adiantamento) ficaram fora da média do ${direction === 'receber' ? 'PMR' : 'PMP'} (aparecem na conferência).`;
/** PEND-218: a lista vai inteira até este tamanho. */
const MISSING_COSTS_LISTED = 50;
/** PEND-330: quanto da venda não entrou nas margens, ao lado do número (tela, CSV, Excel e PDF). */
const LEFT_OUT = (cents: number, netCents: number): string => {
  if (cents < 0) return `Margens calculadas só com o que tem custo lançado. Ficaram de fora ${formatBRL(-cents)} devolvidos de itens sem custo.`;
  const share = netCents > 0 && cents <= netCents ? ` (${percentText(ratioBp(cents, netCents)!)} do faturamento líquido)` : '';
  return `Margens calculadas só com a parte da venda que tem custo. ${formatBRL(cents)} vendidos${share} ficaram de fora, porque falta o custo desses itens. A lista dos itens está nas limitações do relatório.`;
};
const MISSING_COSTS = (names: readonly string[]): string => `Margem da mercadoria: ${names.length === 1 ? 'falta o custo de 1 item' : `faltam custos de ${names.length} itens`}. `
  + `O que foi vendido ${names.length === 1 ? 'dele' : 'deles'} sem custo lançado ficou fora da conta: ${names.slice(0, MISSING_COSTS_LISTED).join('; ')}${names.length > MISSING_COSTS_LISTED ? `; e mais ${names.length - MISSING_COSTS_LISTED}` : ''}. `
  + 'Lance a entrada desses produtos no estoque com o custo antes de vender.';
/** Kit vendido no caixa antes de a composição ser gravada na venda: ao lado do número, como `LEFT_OUT`. */
const APPROXIMATE_KITS = (names: readonly string[]): string => `Margem aproximada: ${names.length === 1 ? 'o kit' : 'os kits'} ${names.slice(0, MISSING_COSTS_LISTED).join('; ')}${names.length > MISSING_COSTS_LISTED ? `; e mais ${names.length - MISSING_COSTS_LISTED}` : ''} `
  + `${names.length === 1 ? 'foi vendido' : 'foram vendidos'} no caixa antes de o sistema guardar a composição do kit na venda. Para ${names.length === 1 ? 'ele' : 'eles'}, vale a composição de hoje.`;

const SALES_WITHOUT_NOTE = (count: number): string => `${count} ${count === 1 ? 'venda do período está' : 'vendas do período estão'} sem nota autorizada: o ICMS, o PIS e a Cofins ${count === 1 ? 'dela' : 'delas'} não foram descontados da margem.`;

const SOURCE_FAILURES = {
  vendas: { timeout: SALES_TIMEOUT, failed: SALES_FAILED }, cmv: { timeout: CMV_TIMEOUT, failed: CMV_FAILED }, mercadoria: { timeout: GOODS_TIMEOUT, failed: GOODS_FAILED },
  impostos: { timeout: TAXES_TIMEOUT, failed: TAXES_FAILED },
} as const;

let failureLogger: pino.Logger | undefined;

/** Registra a fonte de vendas, de CMV, de mercadoria ou de impostos que falhou sem derrubar os outros indicadores (substituível em teste). */
export const kpiSourceFailure = {
  report(event: { event: 'report_kpi_source_failed'; source: 'vendas' | 'cmv' | 'mercadoria' | 'impostos'; tenantId: string; companyId: string; sqlState: string | null; err: unknown }): void {
    failureLogger ??= pino(createLoggerOptions({ LOG_LEVEL: 'error', NODE_ENV: 'production', SERVICE_NAME: 'dz23-relatorios' }));
    failureLogger.error(event, 'indicadores: uma fonte falhou; os indicadores que dependem dela saíram indisponíveis');
  },
};

/* ------------------------------------------------------------------------------------------------
 * Regras puras (exportadas para os testes)
 * ---------------------------------------------------------------------------------------------- */

const HUNDREDTHS = /^(\d{1,12})\.(\d{2})$/u;

function hundredthsOf(text: string): bigint {
  const match = typeof text === 'string' ? HUNDREDTHS.exec(text) : null;
  if (!match) throw new Error('REPORT_KPIS_NUMBER_INVALID');
  return BigInt(match[1]!) * 100n + BigInt(match[2]!);
}

function safeNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('REPORT_KPIS_NUMBER_INVALID');
  return Number(value);
}

/** Texto com 2 casas da F5-B7 ("0.28") → milésimos inteiros (280); exato (só multiplica). */
export function hundredthsToMilli(text: string): number {
  return safeNumber(hundredthsOf(text) * 10n);
}

/** Texto com 2 casas da F5-B7 ("150.82") → dias inteiros pela NBR 5891 (meio-par): 151; "12.50" → 12; "13.50" → 14. */
export function hundredthsToDays(text: string): number {
  return safeNumber(divideRoundHalfEven(hundredthsOf(text), 100n));
}

/** Abrir os indicadores: `reports.view` (ver relatórios é livre, R-F6-09) e ao menos uma fonte; senão o 404 da biblioteca. */
export function kpisAccess(actorId: string, access: EffectiveAccess): AccessDecision {
  const reports = decideAccess(actorId, access, { resource: 'reports', action: 'view' });
  if (!reports.allowed) return reports;
  const any = SOURCE_RESOURCES.some((resource) => decideAccess(actorId, access, { resource, action: 'view' }).allowed);
  return any ? { allowed: true } : { allowed: false, code: 'ACCESS_ACTION_DENIED' };
}

/** Total inteiro de uma fonte (ausente = `null`). */
function totalOf(result: KpiSourceResult, key: string): number | null {
  const value = result.totals[key];
  if (value === undefined || value === null) return null;
  return assertSafeCents(value, key);
}

/* ------------------------------------------------------------------------------------------------
 * Fontes reais
 * ---------------------------------------------------------------------------------------------- */

function subFilters(period: Period) {
  return { period: { from: period.from, to: period.to }, comparison: 'nenhuma' as const, granularity: 'dia' as const, page: 1, pageSize: 50 };
}

/** As fontes reais: os relatórios da C5 e C3, o CMV pelo dia da venda (mesmas saídas do relatório da C2), o adaptador da F5-B7 e o leitor do financeiro, todos no `tx` da execução. */
export function postgresKpiSources(): KpiSources {
  const sales = createSalesReport();
  const contracts = createContractsReport();
  return {
    // `ctx.tx` já é a transação do relatório: `transaction` nela é só um ponto de retorno (SAVEPOINT), na mesma conexão.
    isolate: (ctx, work) => ctx.tx.transaction((tx) => work({ ...ctx, tx })),
    companyUnitIds: (ctx) => postgresSalesChannelReader.companyUnitIds(ctx.tx, { tenantId: ctx.tenantId, companyId: ctx.companyId }),
    sales: (ctx, period) => sales.run(ctx, salesFiltersSchema.parse({ ...subFilters(period), canal: 'todos', agruparPor: 'canal' })),
    async cmv(ctx, period) {
      const cmvCents = await cmvBySaleDay(ctx.tx, { tenantId: ctx.tenantId, companyId: ctx.companyId, ...period, start: zonedInstant(period.from, 0, ctx.timeZone), end: zonedInstant(nextDate(period.to), 0, ctx.timeZone) });
      return { totals: { cmvCents }, partial: false, restricted: [] };
    },
    goods: async (ctx, period) => postgresGoodsMargin(ctx.tx, { scope: { tenantId: ctx.tenantId, companyId: ctx.companyId }, period, start: zonedInstant(period.from, 0, ctx.timeZone), end: zonedInstant(nextDate(period.to), 0, ctx.timeZone),
      businessUnitIds: ctx.businessUnitIds ?? await postgresSalesChannelReader.companyUnitIds(ctx.tx, { tenantId: ctx.tenantId, companyId: ctx.companyId }) }),
    taxes: (ctx, period) => postgresSalesTaxes(ctx.tx, { tenantId: ctx.tenantId, companyId: ctx.companyId }, period),
    contracts: (ctx, period) => contracts.run(ctx, contractsFiltersSchema.parse({ ...subFilters(period), agruparPor: 'periodicidade' })),
    async turnover(ctx, period) {
      const reader = postgresInventoryPositionReader;
      const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
      const units = ctx.businessUnitIds;
      const all = await reader.locations(ctx.tx, scope);
      const visibleIds = new Set(all.filter((location) => units === null || location.businessUnitId === null || units.includes(location.businessUnitId))
        .map((location) => location.id.toLowerCase()));
      const hideBlind = !(ctx.access.isOwner === true || decideAccess(ctx.actorId, ctx.access, { resource: 'inventory', action: 'approve' }).allowed);
      const service = new InventoryAnalyticsService({ backend: reader.analyticsBackend(ctx.tx), now: () => new Date(ctx.generatedAt) });
      const report = await service.turnover(
        { scope, canViewCost: canViewInventoryCost(ctx.access), hideBlindCounts: hideBlind, visible: (location) => visibleIds.has(location.id.toLowerCase()) },
        { from: period.from, to: period.to, page: 1, pageSize: 1 },
      );
      if (report.valueBasis !== 'empresa' || !report.totals) return null;
      return { turns: report.totals.turns, coverageDays: report.totals.coverageDays };
    },
    finance: postgresKpisReader,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Relatório
 * ---------------------------------------------------------------------------------------------- */

type Outcome = { value: number | null; situacao: KpiSituation; fontesSemAcesso: string[] };

const denied = (missing: string[]): Outcome => ({ value: null, situacao: 'sem_acesso', fontesSemAcesso: missing });
const partialOutcome = (): Outcome => ({ value: null, situacao: 'parcial_pelo_acesso', fontesSemAcesso: [] });
const unavailable = (): Outcome => ({ value: null, situacao: 'indisponivel', fontesSemAcesso: [] });
const valued = (value: number | null): Outcome => ({ value, situacao: value === null ? 'sem_base' : 'calculado', fontesSemAcesso: [] });

export interface KpisReportOptions {
  sources?: KpiSources;
  metricLookup?: MetricLookup;
}

export function createKpisReport(options: KpisReportOptions = {}): LibraryReport<KpisFilters, KpiRow> {
  const sources = options.sources ?? postgresKpiSources();
  const lookup = options.metricLookup ?? metricLookupOf([...METRIC_CATALOG, ...INDICATORS_METRICS]);

  return {
    key: KPIS_REPORT_KEY,
    title: KPIS_REPORT_TITLE,
    module: KPIS_REPORT_MODULE,
    access: kpisAccess,
    filters: kpisFiltersSchema,
    async run(ctx: ReportRunContext, filters: KpisFilters): Promise<ReportResult<KpiRow>> {
      const period: Period = filters.period;
      assertPeriodLimit(period, 'dia');
      const can = (resource: AccessResource) => decideAccess(ctx.actorId, ctx.access, { resource, action: 'view' }).allowed;
      const limitations: string[] = [...BASE_LIMITATIONS];
      const reconciliation: ReconciliationLine[] = [];
      const outcomes = new Map<KpiKey, Outcome>();

      // Unidades: o dono vê todas; os demais só têm a "empresa inteira" se a lista cobre todas as unidades.
      let unitsComplete: boolean | null = null;
      const allUnits = async (): Promise<boolean> => {
        if (unitsComplete !== null) return unitsComplete;
        const mine = ctx.businessUnitIds;
        unitsComplete = mine === null ? true : (await sources.companyUnitIds(ctx)).every((unit) => mine.includes(unit.toLowerCase()) || mine.includes(unit));
        return unitsComplete;
      };

      // Vendas (C5): ticket médio e o faturamento líquido da margem.
      const salesMissing = [...(can('sales') ? [] : ['sales']), ...(can('pos') ? [] : ['pos'])];
      const isolated = async <T>(source: keyof typeof SOURCE_FAILURES, work: (inner: ReportRunContext) => Promise<T>): Promise<T | null> => {
        try {
          return await (sources.isolate ? sources.isolate(ctx, work) : work(ctx));
        } catch (error) {
          limitations.push(SOURCE_FAILURES[source][isStatementTimeout(error) ? 'timeout' : 'failed']);
          kpiSourceFailure.report({ event: 'report_kpi_source_failed', source, tenantId: ctx.tenantId, companyId: ctx.companyId, sqlState: sqlStateOf(error) ?? null, err: error });
          return null;
        }
      };
      let liquidoCents: number | null = null;
      let salesFull = false;
      let salesFailed = false;
      let notices: string[] = [];
      if (salesMissing.length === 0) {
        const sales = await isolated('vendas', (inner) => sources.sales(inner, period));
        salesFailed = sales === null;
        if (sales) {
          notices = sales.notices ?? [];
          salesFull = sales.partial !== true && sales.restricted.length === 0;
          liquidoCents = totalOf(sales, 'faturamentoLiquidoCents');
          if (salesFull) reconciliation.push(...(sales.reconciliation ?? []).filter((line) => line.label === RETURNS_CHECK_LABEL));
          else limitations.push(SALES_PARTIAL);
        }
        outcomes.set('ticket_medio', sales === null ? unavailable() : salesFull ? valued(totalOf(sales, 'ticketMedioCents')) : partialOutcome());
      } else {
        outcomes.set('ticket_medio', denied(salesMissing));
      }

      // Estoque: ver estoque da empresa inteira (sem "só os seus") E custo (R-F5-08/R-F5-20, R-F6-50).
      const inventoryMissing = can('inventory') && !reportOwnOnly(ctx.access, 'inventory') ? (canViewInventoryCost(ctx.access) ? [] : [INVENTORY_COST]) : ['inventory'];

      // Margem bruta gerencial = ratioBp(receita líquida − CMV, receita líquida) (C5 + C2); receita líquida = líquido − ICMS, PIS e Cofins da venda. Margem da mercadoria = a mesma conta só com produtos (PEND-218).
      // Venda zero ou negativa (só devoluções no período) não tem margem que faça sentido: sem base.
      // Item vendido sem custo lançado fica fora das duas (PEND-330): com ele, a margem sairia maior do que é.
      const marginOf = (revenue: number | null, cost: number | null) => (revenue === null || cost === null || revenue <= 0 ? null : ratioBp(assertSafeCents(revenue - cost), revenue));
      const marginMissing = [...salesMissing, ...inventoryMissing];
      const margins = (gerencial: Outcome, mercadoria = gerencial): void => {
        outcomes.set('margem_bruta_gerencial_bp', gerencial);
        outcomes.set('margem_mercadoria_bp', mercadoria);
      };
      if (marginMissing.length > 0) {
        margins(denied(marginMissing));
      } else if (salesFailed) {
        margins(unavailable());
      } else if (!salesFull || !cmvAccess(ctx.actorId, ctx.access).allowed || !(await allUnits())) {
        // O CMV de quem não vê todos os depósitos não é o da empresa inteira: a margem misturaria recortes.
        margins(partialOutcome());
      } else {
        const cmv = await isolated('cmv', (inner) => sources.cmv(inner, period));
        const goods = await isolated('mercadoria', (inner) => sources.goods(inner, period));
        const taxes = await isolated('impostos', (inner) => sources.taxes(inner, period));
        if (taxes && taxes.salesWithoutNote > 0) limitations.push(SALES_WITHOUT_NOTE(taxes.salesWithoutNote));
        const netRevenue = liquidoCents === null || taxes === null ? null : assertSafeCents(liquidoCents - taxes.cents);
        if (goods && goods.missing.length > 0) limitations.push(MISSING_COSTS(goods.missing));
        if (goods && goods.uncostedCents !== 0) notices = [...notices, LEFT_OUT(goods.uncostedCents, liquidoCents ?? 0)];
        if (goods && goods.approximateKits.length > 0) notices = [...notices, APPROXIMATE_KITS(goods.approximateKits)];
        // Nenhum custo no período e venda sem a baixa do estoque: a conta daria 100 %. Fica sem valor, com o aviso acima.
        const cmvCents = cmv === null ? null : totalOf(cmv, 'cmvCents');
        const costCents = cmvCents === null || goods === null ? null : assertSafeCents(cmvCents - goods.leftOutCostCents);
        const costless = costCents !== null && goods !== null && goods.missing.length > 0 && costCents <= 0;
        const costedCents = netRevenue === null || goods === null ? null : assertSafeCents(netRevenue - goods.uncostedCents + goods.uncostedTaxCents);
        // Sem saber o que ficou sem custo, a margem gerencial não vale: sai indisponível, com o motivo.
        margins(cmv === null || goods === null || taxes === null ? unavailable() : valued(costless ? null : marginOf(costedCents, costCents)), goods === null ? unavailable() : valued(marginOf(goods.revenueCents, goods.costCents)));
      }
      // Financeiro: inadimplência e PMR (a receber), PMP (a pagar) — só com a visão da empresa inteira.
      const settlementLine = (direction: 'receber' | 'pagar', facts: KpisSettlementsFacts): void => {
        const used = facts.byDays.reduce((sum, item) => assertSafeCents(sum + item.valueCents), 0);
        const reportCents = assertSafeCents(used + facts.advanceCents);
        reconciliation.push({
          label: `Baixas a ${direction} do período (base do ${direction === 'receber' ? 'PMR' : 'PMP'} + adiantamentos) × soma direta das baixas`,
          reportCents, sourceCents: facts.totalCents, differenceCents: assertSafeCents(reportCents - facts.totalCents),
          source: `Baixas com dinheiro de títulos a ${direction} pagas no período, menos os estornos do período: soma do principal`,
        });
        if (facts.advanceCount > 0) limitations.push(ADVANCES(direction, facts.advanceCount));
        if ((facts.earlierReversals ?? 0) > 0) limitations.push(EARLIER_REVERSALS(direction, facts.earlierReversals!));
      };
      const positionDate: BusinessDate = period.to < ctx.today ? period.to : ctx.today;
      const receivables = titleVisibilityFor(ctx.actorId, ctx.access, 'receber');
      const payables = titleVisibilityFor(ctx.actorId, ctx.access, 'pagar');
      const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId, from: period.from, to: period.to };
      // Quem vê as duas direções inteiras lê as baixas das duas de uma vez; senão, só a que pode ver.
      const both = receivables !== null && !isRestrictedVisibility(receivables) && payables !== null && !isRestrictedVisibility(payables)
        ? await sources.finance.bothSettlements?.(ctx.tx, scope) : undefined;
      if (receivables === null) {
        outcomes.set('inadimplencia_bp', denied(['finance_receivables']));
        outcomes.set('pmr_dias', denied(['finance_receivables']));
      } else if (isRestrictedVisibility(receivables)) {
        outcomes.set('inadimplencia_bp', partialOutcome());
        outcomes.set('pmr_dias', partialOutcome());
        limitations.push(RECEIVABLES_PARTIAL);
      } else {
        const due = await sources.finance.receivables(ctx.tx, { ...scope, positionDate });
        outcomes.set('inadimplencia_bp', valued(ratioBp(due.overdueOpenCents, due.dueCents)));
        const settled = both?.receber ?? await sources.finance.settlements(ctx.tx, { ...scope, direction: 'receber' });
        outcomes.set('pmr_dias', valued(netWeightedAverageDays(settled.byDays)));
        settlementLine('receber', settled);
      }
      if (payables === null) {
        outcomes.set('pmp_dias', denied(['finance_payables']));
      } else if (isRestrictedVisibility(payables)) {
        outcomes.set('pmp_dias', partialOutcome());
        limitations.push(PAYABLES_PARTIAL);
      } else {
        const settled = both?.pagar ?? await sources.finance.settlements(ctx.tx, { ...scope, direction: 'pagar' });
        outcomes.set('pmp_dias', valued(netWeightedAverageDays(settled.byDays)));
        settlementLine('pagar', settled);
      }

      // Giro e cobertura (F5-B7): estoque com custo, todos os depósitos, período até hoje.
      if (inventoryMissing.length > 0) {
        outcomes.set('giro_estoque', denied(inventoryMissing));
        outcomes.set('cobertura_dias', denied(inventoryMissing));
      } else if (!(await allUnits())) {
        outcomes.set('giro_estoque', partialOutcome());
        outcomes.set('cobertura_dias', partialOutcome());
      } else if (period.to > ctx.today) {
        outcomes.set('giro_estoque', unavailable());
        outcomes.set('cobertura_dias', unavailable());
        limitations.push(STOCK_FUTURE);
      } else {
        const turnover = await sources.turnover(ctx, period);
        if (turnover === null) {
          outcomes.set('giro_estoque', unavailable());
          outcomes.set('cobertura_dias', unavailable());
          limitations.push(STOCK_UNAVAILABLE);
        } else {
          outcomes.set('giro_estoque', valued(turnover.turns === null ? null : hundredthsToMilli(turnover.turns)));
          outcomes.set('cobertura_dias', valued(turnover.coverageDays === null ? null : hundredthsToDays(turnover.coverageDays)));
        }
      }
      if (inventoryMissing.length === 0 && !(await allUnits())) limitations.push(UNITS_PARTIAL);

      // Receita recorrente mensal (C3).
      if (!can('contracts')) {
        outcomes.set('contratos_receita_recorrente_mensal', denied(['contracts']));
      } else if (reportOwnOnly(ctx.access, 'contracts')) {
        outcomes.set('contratos_receita_recorrente_mensal', partialOutcome());
        limitations.push(CONTRACTS_PARTIAL);
      } else {
        const contracts = await sources.contracts(ctx, period);
        outcomes.set('contratos_receita_recorrente_mensal', valued(totalOf(contracts, 'receitaRecorrenteMensalCents')));
      }

      // Linhas, totais e o que ficou de fora.
      const rows: KpiRow[] = KPI_KEYS.map((key) => {
        const outcome = outcomes.get(key)!;
        const metric = lookup(key);
        const at = (unit: MetricUnit) => (metric.unit === unit ? outcome.value : null);
        return {
          indicador: key, rotulo: metric.label, unidade: metric.unit,
          valorCentavos: at('centavos'), valorPontosBase: at('pontos_base'), valorDias: at('dias'), valorMilesimos: at('milesimos'),
          situacao: outcome.situacao, metricas: [...KPI_METRICS[key]], fontesSemAcesso: [...outcome.fontesSemAcesso],
        };
      });
      const totals: Record<string, number | null> = {};
      for (const row of rows) totals[row.indicador] = outcomes.get(row.indicador)!.value;
      const hidden = rows.filter((row) => row.situacao === 'sem_acesso' || row.situacao === 'parcial_pelo_acesso').map((row) => row.indicador);
      const missingSources = [...new Set(rows.flatMap((row) => row.fontesSemAcesso))];
      if (missingSources.length > 0) limitations.push(NO_ACCESS(missingSources));

      return buildReportResult(ctx, {
        reportKey: KPIS_REPORT_KEY,
        title: KPIS_REPORT_TITLE,
        period,
        columns: COLUMNS.map((column) => ({ ...column })),
        rows,
        page: null,
        totals,
        reconciliation,
        metrics: [...METRIC_KEYS],
        partial: rows.some((row) => row.situacao === 'parcial_pelo_acesso'),
        restricted: [...hidden, ...missingSources],
        limitations: [...new Set(limitations)],
        notices,
      }, lookup);
    },
  };
}

/** Os indicadores da biblioteca, com as fontes reais (linha da junção em `reports/library/index.ts`). */
export const kpisReport = createKpisReport();
