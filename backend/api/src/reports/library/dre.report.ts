import { z } from 'zod';

import { CARD_NOTE, SALE_TAXES_NOTE } from '../../../../shared/src/report-metric-texts.js';
import { assertSafeCents, formatBRL } from '../../../../shared/src/money.js';
import { ReportPeriodError, assertPeriodLimit } from '../../../../shared/src/report-period.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { DEFAULT_DRE_LINES } from '../../finance/dre/default-layout.js';
import { DreService } from '../../finance/dre/dre.service.js';
import { grossRevenueCents } from '../../finance/dre/dre-layout.js';
import { DrizzleDreRepository } from '../../finance/dre/dre.repository.js';
import { DRE_BASES, MAX_DRE_MONTHS, dreMonths, isResultGroup } from '../../finance/dre/dre.types.js';
import { FINANCE_METRICS } from '../catalog/metrics/financeiro.metrics.js';
import { buildReportResult, metricLookupOf, pageOf, reportFiltersSchema } from '../engine/index.js';

import type { Period } from '../../../../shared/src/report-period.js';
import type { AccessDecision, AccessTarget } from '../../access-control/access-policy.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { DreBackend } from '../../finance/dre/dre.service.js';
import type { DreRepository } from '../../finance/dre/dre.repository.js';
import type {
  DreAggregateRow, DreBasis, DreCategoryInfo, DreClosedLayout, DreLineDraft, DreLineKind, DreLineResult, DreSaleTaxes, DreVisibility,
} from '../../finance/dre/dre.types.js';
import type { LibraryReport, ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';

/*
 * F6-C4 (REQ-F6-001, REQ-F6-029, REQ-F6-048, REQ-F6-023; ADR-0009 §2.1 e §2.3): a DRE GERENCIAL na biblioteca.
 *
 * - É um ADAPTADOR do `DreService` da F3-B7 (`finance/dre/*`), sem recalcular nada: o mesmo serviço, o mesmo
 *   repositório (Postgres: `DrizzleDreRepository`) e a mesma visibilidade da rota `GET /api/finance/dre`
 *   (`plugins/finance-dre.ts`, que continua igual). O teste de equivalência compara linha a linha.
 * - Uma conexão só: o serviço roda na transação de leitura do motor (`ctx.tx`, READ ONLY REPEATABLE READ); o "backend"
 *   que o adaptador entrega ao serviço não abre transação, só repassa a do motor. O repositório entregue é SÓ LEITURA: as
 *   gravações de modelo falham (o relatório nunca grava), e as leituras do razão e das categorias ficam guardadas para as
 *   entradas e saídas de caixa (os MESMOS dados que montaram a DRE, sem segunda consulta).
 * - Acesso = o da rota antiga: relatórios: ver + contas a receber: ver + contas a pagar: ver; "só os seus" num título →
 *   403 ACCESS_OWN_ONLY (a DRE soma a empresa inteira); perfil restrito a centro de custo (e, no caixa, a conta) soma só o
 *   visível e vem `partial: true`; filtrar por centro fora do escopo → 403 ACCESS_SCOPE_DENIED antes de ler o razão.
 * - Período: a DRE é por mês inteiro (até 24 meses, como na rota antiga). Período que não começa no dia 1 ou não termina
 *   no último dia do mês → 422 REPORT_PERIOD_INVALID (a biblioteca não finge que a DRE cobre só parte do mês).
 * - Métricas (`financeiro.metrics.ts`): competência → `dre_receita_bruta` e `dre_resultado`; caixa → `dre_caixa_entradas`,
 *   `dre_caixa_saidas` e `dre_resultado` (R-F6-04: a base usada vai em `metricBases`).
 * - Conferência: resultado da DRE × Σ do razão nas categorias de resultado (a mesma do serviço); no caixa, também
 *   entradas − saídas × o mesmo razão.
 * - Sem unidade de negócio: o financeiro não tem unidade; a limitação diz isso.
 */

export const DRE_REPORT_KEY = 'dre_gerencial';
export const DRE_REPORT_TITLE = 'DRE gerencial';
/** Módulo do catálogo de módulos (o Financeiro); ramo sem financeiro não vê a DRE (DEC-63). */
export const DRE_REPORT_MODULE = 'finance';

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Até 50 centros no filtro, como a rota antiga. */
const MAX_COST_CENTERS = 50;

const UUID = z.string().regex(UUID_TEXT, { error: 'Use um identificador válido (uuid).' });

/** Lista de ids da URL: array ou texto separado por vírgula; vazio = sem filtro. */
const idList = (field: string, max: number) => z.preprocess(
  (value) => {
    if (value === undefined || value === null) return [];
    if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
    return value;
  },
  z.array(z.string().regex(UUID_TEXT, { error: `Filtro ${field}: use identificadores válidos (uuid), separados por vírgula.` }))
    .max(max, { error: `Filtro ${field}: escolha no máximo ${max} itens.` }),
);

/** Filtros: os comuns (resolvidos pelo motor) + base, modelo e centros de custo, como a rota antiga. */
export const dreFiltersSchema = reportFiltersSchema({
  basis: z.enum(DRE_BASES, { error: 'Base da DRE: escolha competencia ou caixa.' }).default('competencia'),
  layoutId: UUID.optional(),
  costCenterIds: idList('centro de custo', MAX_COST_CENTERS),
});

export type DreFilters = z.output<typeof dreFiltersSchema>;

/** Uma linha do modelo (mais o "Não classificado" no fim), com uma coluna por mês (`mes_AAAA_MM`). */
export type DreLibraryRow = {
  chave: string;
  rotulo: string;
  tipo: DreLineKind;
  totalCents: number;
  /** Sobre a receita bruta, em pontos-base; `null` sem percentual ou sem receita. */
  percentualReceitaBp: number | null;
} & { [month: `mes_${string}`]: number };

/** De onde o adaptador lê: o repositório da F3 e a transação em que ele roda (a do motor, no Postgres). */
export interface DreReadSource<Tx> {
  repository: DreRepository<Tx>;
  txOf(ctx: ReportRunContext): Tx;
}

/** Postgres: o repositório da F3 na transação de leitura do motor. */
export const postgresDreSource: DreReadSource<DatabaseTransaction> = Object.freeze({
  repository: new DrizzleDreRepository(),
  txOf: (ctx: ReportRunContext) => ctx.tx,
});

const lookup = metricLookupOf(FINANCE_METRICS);
const REPORT_TARGETS: readonly AccessTarget[] = [
  { resource: 'reports', action: 'view' },
  { resource: 'finance_receivables', action: 'view' },
  { resource: 'finance_payables', action: 'view' },
];

const LIMITATIONS: readonly string[] = Object.freeze([
  'DRE gerencial, não contábil: não substitui a demonstração contábil, feita com plano de contas e partidas dobradas.',
  'Mesmos números da DRE do Financeiro: a biblioteca chama o mesmo serviço, com o mesmo modelo e o mesmo perfil.',
  'A DRE é por mês inteiro (até 24 meses); valores com o sinal do razão (despesa negativa).',
  `Na base caixa: ${CARD_NOTE}`,
  SALE_TAXES_NOTE,
  'Investimentos e retiradas dos sócios aparecem "Fora do resultado"; transferência entre contas não tem categoria e fica fora da DRE.',
  'Sem unidade de negócio: o financeiro soma a empresa inteira ou os centros de custo (e, no caixa, as contas) que o seu perfil vê.',
]);
const PARTIAL_LIMITATION = 'Parcial pelo seu acesso: só os centros de custo (e, no caixa, as contas) que o seu perfil vê.';
const RECONCILIATION_SOURCE = 'Razão financeiro nas categorias de resultado, na base e nos meses do período (por competência, mais o que falta nele do imposto das notas de venda, menos o crédito das compras, inclusive a CBS e o IBS a recuperar)';
const SALES_WITHOUT_NOTE_BY_UNIT = 'O aviso de venda sem nota autorizada conta só as vendas das unidades que o seu acesso alcança.';
export const saleTaxesNotes = (taxes: DreSaleTaxes | undefined): string[] => {
  if (!taxes) return [];
  if (!taxes.included) return ['Filtrada por centro de custo: o ICMS, o PIS e a Cofins das notas de venda não entram, porque a nota não se reparte por centro. O resultado sai sem esse desconto.'];
  const net = formatBRL(taxes.notesCents - taxes.purchaseCreditCents);
  const posted = taxes.postedCents === 0 ? [] : [`Confira as deduções: foram lançados ${formatBRL(taxes.postedCents)} de imposto sobre vendas. Pelas notas, o ICMS, o PIS e a Cofins do período são ${formatBRL(taxes.notesCents)}, `
    + `menos ${formatBRL(taxes.purchaseCreditCents)} de crédito das compras: ${net}. O lançado vale como esse imposto, e a DRE acertou ${formatBRL(taxes.addedCents)}. Se no lançado há outra dedução, como o ISS, o imposto das notas ficou menor do que é.`];
  const reform = taxes.reformCreditCents ? [`CBS e IBS a recuperar das compras: ${formatBRL(taxes.reformCreditCents)} saíram da despesa e abatem os impostos cobrados do cliente, fora do resultado.`] : [];
  const byUnit = taxes.salesWithoutNoteByUnit ? [SALES_WITHOUT_NOTE_BY_UNIT] : [];
  return taxes.salesWithoutNote === 0 ? [...posted, ...reform, ...byUnit] : [...posted, ...reform, `${taxes.salesWithoutNote} ${taxes.salesWithoutNote === 1 ? 'venda do período está' : 'vendas do período estão'} sem nota autorizada: o ICMS, o PIS e a Cofins ${taxes.salesWithoutNote === 1 ? 'dela' : 'delas'} não foram descontados.`, ...byUnit];
};

/** A mesma regra do `GET /api/finance/dre`: acesso de leitura às três fontes, sem "só os seus" nos títulos. */
function dreAccess(actorId: string, access: EffectiveAccess): AccessDecision {
  if (access?.isOwner === true) return { allowed: true };
  for (const target of REPORT_TARGETS) {
    const decision = decideAccess(actorId, access, target);
    if (!decision.allowed) return decision;
  }
  const grants = Array.isArray(access?.grants) ? access.grants : [];
  for (const target of REPORT_TARGETS.slice(1)) {
    if (!grants.some((grant) => grant.resource === target.resource && grant.actions.includes('view') && grant.ownOnly !== true)) {
      return { allowed: false, code: 'ACCESS_OWN_ONLY' };
    }
  }
  return { allowed: true };
}

/** Ids de um escopo do perfil (a mesma regra da rota antiga; malformado → nenhum). */
function scopeIds(value: unknown): readonly string[] | 'all' {
  if (value === 'all') return 'all';
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase()) : [];
}

/** A mesma visibilidade da rota antiga (`visibilityOf` de `plugins/finance-dre.ts`). */
export function dreVisibilityOf(access: EffectiveAccess): DreVisibility {
  if (access?.isOwner === true) return { costCenterIds: 'all', bankAccountIds: 'all' };
  return { costCenterIds: scopeIds(access?.scopes?.costCenterIds), bankAccountIds: scopeIds(access?.scopes?.bankAccountIds) };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Período de meses inteiros → `AAAA-MM` inicial e final; senão 422 REPORT_PERIOD_INVALID com a próxima ação. */
export function wholeMonthsOf(period: Period, report: string): { from: string; to: string } {
  const [toYear, toMonth, toDay] = period.to.split('-').map(Number) as [number, number, number];
  if (!period.from.endsWith('-01') || toDay !== daysInMonth(toYear, toMonth)) {
    throw new ReportPeriodError('REPORT_PERIOD_INVALID',
      `${report} é por mês inteiro: escolha um período do dia 1 ao último dia do mês (ex.: mês anterior ou um período personalizado de meses inteiros).`,
      { from: period.from, to: period.to });
  }
  return { from: period.from.slice(0, 7), to: period.to.slice(0, 7) };
}

function readOnlyError(): Error {
  return Object.assign(new Error('REPORT_READ_ONLY: o relatório da biblioteca não grava modelos de DRE.'), { code: 'REPORT_READ_ONLY' });
}

type Captured = { aggregate?: { rows: DreAggregateRow[]; ledgerResultCents: number }; categories?: DreCategoryInfo[]; layoutLines?: readonly DreLineDraft[]; closed?: readonly DreClosedLayout[] };

/**
 * O repositório da F3 SÓ PARA LEITURA, guardando o que o serviço leu (razão, categorias e o modelo usado): as entradas e
 * saídas de caixa e a receita bruta saem dos MESMOS dados que montaram a DRE, sem segunda consulta. O modelo usado segue a
 * regra do serviço: o pedido (`findLayout`) ou o padrão da empresa (`listLayouts`); sem padrão gravado, o do código.
 * Gravar modelo → erro (nunca acontece no relatório).
 */
function readOnlyCapturing<Tx>(repository: DreRepository<Tx>, captured: Captured): DreRepository<Tx> {
  return {
    aggregate: async (tx, scope, query) => {
      const result = await repository.aggregate(tx, scope, query);
      captured.aggregate = result;
      return result;
    },
    salesTaxes: (tx, scope, period, units) => repository.salesTaxes(tx, scope, period, units),
    categories: async (tx, scope) => {
      const result = await repository.categories(tx, scope);
      captured.categories = result;
      return result;
    },
    listLayouts: async (tx, scope) => {
      const layouts = await repository.listLayouts(tx, scope);
      captured.layoutLines = layouts.find((layout) => layout.isDefault)?.lines ?? DEFAULT_DRE_LINES;
      return layouts;
    },
    findLayout: async (tx, scope, id) => {
      const layout = await repository.findLayout(tx, scope, id);
      if (layout) captured.layoutLines = layout.lines;
      return layout;
    },
    closedLayouts: async (tx, scope, id) => {
      const closed = await repository.closedLayouts(tx, scope, id);
      captured.closed = closed;
      return closed;
    },
    insertLayout: async () => { throw readOnlyError(); },
    updateLayout: async () => { throw readOnlyError(); },
    deleteLayout: async () => { throw readOnlyError(); },
  };
}

const monthColumnKey = (month: string): `mes_${string}` => `mes_${month.replace('-', '_')}`;
const monthLabel = (month: string): string => `${month.slice(5, 7)}/${month.slice(0, 4)}`;

function rowOf(line: DreLineResult, months: readonly string[]): DreLibraryRow {
  const row: DreLibraryRow = {
    chave: line.key,
    rotulo: line.label,
    tipo: line.kind,
    totalCents: line.totalCents,
    percentualReceitaBp: line.percentOfRevenueBp,
  };
  for (const month of months) row[monthColumnKey(month)] = line.months[month] ?? 0;
  return row;
}

/** Entradas e saídas de caixa: Σ das categorias de receita e de despesa que entram no resultado (os dados lidos pela DRE). */
function cashInOut(captured: Captured): { inCents: number; outCents: number } {
  const kinds = new Map((captured.categories ?? []).map((category) => [category.id.toLowerCase(), category]));
  let inCents = 0;
  let outCents = 0;
  for (const row of captured.aggregate?.rows ?? []) {
    const category = kinds.get(row.categoryId.toLowerCase());
    if (!category || !isResultGroup(row.dreGroup ?? category.dreGroup)) continue;
    if (category.kind === 'receita') inCents = assertSafeCents(inCents + row.amountCents);
    else outCents = assertSafeCents(outCents - row.amountCents);
  }
  return { inCents, outCents };
}

export function createDreReport<Tx>(source: DreReadSource<Tx>): LibraryReport<DreFilters, DreLibraryRow> {
  return {
    key: DRE_REPORT_KEY,
    title: DRE_REPORT_TITLE,
    module: DRE_REPORT_MODULE,
    access: dreAccess,
    filters: dreFiltersSchema,
    async run(ctx: ReportRunContext, filters: DreFilters): Promise<ReportResult<DreLibraryRow>> {
      const period = filters.period;
      const range = wholeMonthsOf(period, 'A DRE gerencial');
      assertPeriodLimit(period, 'mes', MAX_DRE_MONTHS);
      const months = dreMonths(range.from, range.to);
      const basis: DreBasis = filters.basis;

      // Escopo do perfil ANTES de ler o razão: centro fora do escopo → 403 (a mesma regra da rota antiga).
      const visibility: DreVisibility = { ...dreVisibilityOf(ctx.access), businessUnitIds: ctx.businessUnitIds ?? 'all' };
      const centers = filters.costCenterIds.map((id) => id.toLowerCase());
      if (centers.length > 0 && visibility.costCenterIds !== 'all') {
        const visible = new Set(visibility.costCenterIds);
        if (centers.some((id) => !visible.has(id))) {
          throw new AccessDeniedError('ACCESS_SCOPE_DENIED', accessDeniedMessage('ACCESS_SCOPE_DENIED', { resource: 'reports', action: 'view' }));
        }
      }

      const captured: Captured = {};
      const tx = source.txOf(ctx);
      // O backend do serviço NÃO abre transação: repassa a do motor (uma conexão por execução).
      const backend: DreBackend<Tx> = {
        repository: readOnlyCapturing(source.repository, captured),
        transaction: async (_scope, work) => work(tx),
        auditTransaction: () => undefined,
      };
      const report = await new DreService(backend).report({ tenantId: ctx.tenantId, companyId: ctx.companyId }, visibility, {
        from: range.from, to: range.to, basis,
        ...(filters.layoutId === undefined ? {} : { layoutId: filters.layoutId }),
        ...(centers.length === 0 ? {} : { costCenterIds: centers }),
      });

      const allRows = [...report.lines, report.unclassified].map((line) => rowOf(line, months));
      const { rows, page } = pageOf(allRows, { page: filters.page, pageSize: filters.pageSize });
      const resultCents = report.ledgerCheck.reportResultCents;
      const ledgerCents = report.ledgerCheck.ledgerResultCents;
      const reconciliation: ReconciliationLine[] = [{
        label: 'Resultado da DRE gerencial × razão financeiro',
        reportCents: resultCents,
        sourceCents: ledgerCents,
        differenceCents: assertSafeCents(resultCents - ledgerCents),
        source: RECONCILIATION_SOURCE,
      }];

      let totals: Record<string, number | null>;
      let metrics: string[];
      if (basis === 'competencia') {
        totals = { dre_receita_bruta: grossRevenueCents(report, captured.layoutLines ?? DEFAULT_DRE_LINES, captured.closed), dre_resultado: resultCents };
        metrics = ['dre_receita_bruta', 'dre_resultado'];
      } else {
        const { inCents, outCents } = cashInOut(captured);
        totals = { dre_caixa_entradas: inCents, dre_caixa_saidas: outCents, dre_resultado: resultCents };
        metrics = ['dre_caixa_entradas', 'dre_caixa_saidas', 'dre_resultado'];
        const net = assertSafeCents(inCents - outCents);
        reconciliation.push({
          label: 'Entradas − saídas de caixa da DRE gerencial × razão financeiro',
          reportCents: net,
          sourceCents: ledgerCents,
          differenceCents: assertSafeCents(net - ledgerCents),
          source: RECONCILIATION_SOURCE,
        });
      }

      const columns: ReportColumn[] = [
        { key: 'rotulo', label: 'Linha da DRE gerencial', kind: 'texto' },
        ...months.map((month): ReportColumn => ({ key: monthColumnKey(month), label: monthLabel(month), kind: 'centavos' })),
        { key: 'totalCents', label: 'Total do período', kind: 'centavos' },
        { key: 'percentualReceitaBp', label: 'Sobre a receita bruta', kind: 'pontos_base' },
      ];

      return buildReportResult(ctx, {
        reportKey: DRE_REPORT_KEY,
        title: DRE_REPORT_TITLE,
        period,
        columns,
        rows,
        page,
        totals,
        reconciliation,
        metrics,
        metricBases: { dre_resultado: basis },
        partial: report.partial,
        restricted: [],
        limitations: [...LIMITATIONS, ...(report.partial ? [PARTIAL_LIMITATION] : []),
          ...saleTaxesNotes(report.saleTaxes),
          ...(report.closedLayoutMonths ? [`${report.closedLayoutMonths.map(monthLabel).join(', ')}: vale o modelo de DRE de antes da última mudança, feita com o mês já fechado.`] : [])],
      }, lookup);
    },
  };
}

/** A DRE gerencial da biblioteca, no Postgres (linha da junção em `reports/library/index.ts`). */
export const dreReport = createDreReport(postgresDreSource);
