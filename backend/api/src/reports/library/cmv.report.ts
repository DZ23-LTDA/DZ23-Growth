import { z } from 'zod';

import { zonedInstant } from '../../../../shared/src/business-date.js';
import { assertSafeCents } from '../../../../shared/src/money.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { canViewInventoryCost } from '../../inventory/ledger/index.js';
import { METRIC_CATALOG } from '../catalog/index.js';
import { CMV_METRICS } from '../catalog/metrics/cmv.metrics.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportOwnOnly } from '../engine/index.js';
import { CMV_ORIGINS, postgresCmvReader } from './cmv.reader.js';

import type { BusinessDate, Period } from '../../../../shared/src/report-period.js';
import type { AccessDecision } from '../../access-control/access-policy.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { MetricLookup } from '../engine/index.js';
import type { LibraryReport, ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';
import type { CmvFact, CmvGroupBy, CmvOrigin, CmvReader, CmvReaderQuery } from './cmv.reader.js';

/*
 * F6-C2 (REQ-F6-006, REQ-F6-034, REQ-F6-025; ADR-0009 §2.3 e §2.5; ADR-0007 §2.3, §2.5 e §2.13): relatório de CMV da
 * biblioteca — custo das mercadorias vendidas por período, produto, origem (Vendas, PDV, OS) ou mês.
 *
 * - Fonte única: o razão de estoque. CMV = Σ valor das saídas por venda, PDV e OS − Σ valor dos estornos e devoluções
 *   dessas saídas, pela data do movimento (base `movimento`, a única que "CMV" aceita — regra da A3). O valor é o GRAVADO
 *   no movimento (custo médio da empresa; ADR-0007): o relatório não recalcula custo (as entradas antigas ficaram com o
 *   custo da regra anterior à FIX-PEND-78; ver limitações).
 * - Acesso = o da fonte: `inventory.view` E ver custo (R-F5-08/R-F5-20, `canViewInventoryCost`). O relatório inteiro é
 *   valor, então quem vê estoque sem custo (vendedor) é recusado com ACCESS_SCOPE_DENIED — a rota da biblioteca responde
 *   403 (R-F6-07: com a ação na fonte, mas restrita); sem `inventory.view`, ACCESS_ACTION_DENIED (o mesmo 404 do inexistente).
 * - Unidade pelo depósito do movimento: `ctx.businessUnitIds = null` só para o dono; senão lista (vazia = só depósitos sem
 *   unidade, nunca "sem filtro").
 * - Conferência: CMV × −Σ `amountCents` das linhas do `AccountingEvent` do domínio `inventory` (CMV, consumo da OS e os
 *   estornos deles) no período, com os mesmos filtros; diferença ≠ 0 aparece (nunca é escondida).
 * - Contrato do motor (B2): período já resolvido em `filters.period`; comparação pelo motor (relê `run` no MESMO `tx`);
 *   envelope por `buildReportResult`. Margem bruta (CMV × faturamento) é métrica composta da C6 (R-F6-05), não daqui.
 * - Só lê: nenhuma escrita, nenhum serviço de escrita, nenhuma segunda conexão.
 */

export const CMV_REPORT_KEY = 'cmv';
export const CMV_REPORT_TITLE = 'CMV — custo das mercadorias vendidas';
/** Módulo de estoque no catálogo de módulos (ramo sem estoque não vê o CMV, DEC-63). */
export const CMV_REPORT_MODULE = 'inventory';

const MAX_IDS = 100;
const GROUPINGS = ['produto', 'origem', 'mes'] as const;
export type CmvGrouping = (typeof GROUPINGS)[number];

const ORIGIN_LABELS: Readonly<Record<CmvOrigin, string>> = Object.freeze({ venda: 'Vendas', pdv: 'PDV (caixa)', ordem_servico: 'Ordem de serviço' });

/** Texto da URL (vírgulas) ou lista → lista sem vazios; ausente = vazia. */
const commaList = (value: unknown): unknown => {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
  return value;
};

const idList = (field: string) => z.preprocess(commaList,
  z.array(z.uuid({ error: `Filtro ${field}: use identificadores válidos (uuid), separados por vírgula.` }))
    .max(MAX_IDS, { error: `Filtro ${field}: escolha no máximo ${MAX_IDS} itens.` }));

/**
 * Filtros: os comuns já resolvidos pelo motor (`reportFiltersSchema`) + os do CMV. `origem` aceita uma ou mais origens
 * separadas por vírgula (vazio = as três). Campo desconhecido → recusa (400 `REPORT_QUERY_INVALID` no motor).
 */
export const cmvFiltersSchema = reportFiltersSchema({
  agruparPor: z.enum(GROUPINGS, { error: 'Agrupar por: escolha produto, origem ou mês.' }).default('produto'),
  origem: z.preprocess(commaList, z.array(z.enum(CMV_ORIGINS, { error: 'Origem: escolha venda, pdv ou ordem_servico.' })).max(CMV_ORIGINS.length)),
  produtoIds: idList('produto'),
  depositoIds: idList('depósito'),
});
export type CmvFilters = z.output<typeof cmvFiltersSchema>;

export interface CmvReportRow {
  /** Id do produto, a origem (`venda`, `pdv`, `ordem_servico`) ou o mês `AAAA-MM`. */
  chave: string;
  /** Nome do produto, o nome da origem ou o mês `MM/AAAA`. */
  rotulo: string;
  saidasCents: number;
  estornosCents: number;
  cmvCents: number;
}

type Totals = Pick<CmvReportRow, 'saidasCents' | 'estornosCents' | 'cmvCents'>;

const COLUMNS: readonly ReportColumn[] = Object.freeze([
  { key: 'rotulo', label: 'Produto, origem ou mês', kind: 'texto' },
  { key: 'saidasCents', label: 'Saídas a custo (venda, PDV e OS)', kind: 'centavos', metricKey: 'cmv_saidas' },
  { key: 'estornosCents', label: 'Estornos e devoluções', kind: 'centavos', metricKey: 'cmv_estornos' },
  { key: 'cmvCents', label: 'CMV', kind: 'centavos', metricKey: 'cmv' },
] satisfies ReportColumn[]);

const METRIC_KEYS: readonly string[] = CMV_METRICS.map((metric) => metric.key);

const RECONCILIATION_LABEL = 'CMV × evento contábil do estoque';
const RECONCILIATION_SOURCE = 'accounting_events do domínio inventory (inventory.cogs.posted, inventory.service_order.consumed e inventory.movement.reversed '
  + 'dessas saídas): −Σ amountCents das linhas, pela data do evento (occurred_on), com os mesmos filtros';

const BASE_LIMITATIONS: readonly string[] = Object.freeze([
  'CMV pela data do movimento no razão de estoque, no fuso da empresa (base movimento).',
  'Usa o custo gravado em cada movimento (custo médio ponderado móvel da empresa, ADR-0007) e não recalcula nada.',
  'Entradas por XML confirmadas desde a FIX-PEND-78 (22/12/2026) já abatem do custo os créditos recuperáveis conforme o regime (CPC 16); entradas anteriores '
    + 'ficaram com o custo da regra anterior (sem abater), e o custo médio — e por ele o CMV — mistura as duas regras enquanto houver estoque dessas entradas.',
  'Não inclui perdas, ajustes de inventário, contagens, transferências entre depósitos nem consumo de produção; a classificação contábil do CMV é da F8.',
  'O estorno ou a devolução abate o CMV na data em que acontece, pelo valor da saída original, mesmo quando a saída é de outro período.',
  'Movimentos antigos sem depósito (legado de antes da F5) não têm valor e não entram; movimentos gravados antes do evento contábil do estoque (F5-H1) aparecem como diferença na conferência.',
  'Relatório da empresa ativa; outras empresas do grupo ficam de fora.',
]);
const UNIT_LIMITATION = 'Parcial pelo seu acesso: só os depósitos sem unidade de negócio e os das unidades que você vê.';

/** O acesso do CMV: estoque: ver, sem "só os seus" (o estoque não tem dono por registro → ACCESS_OWN_ONLY), E ver custo. Sem custo → ACCESS_SCOPE_DENIED (a rota responde 403). */
export function cmvAccess(actorId: string, access: EffectiveAccess): AccessDecision {
  const view = decideAccess(actorId, access, { resource: 'inventory', action: 'view' });
  if (!view.allowed) return view;
  if (reportOwnOnly(access, 'inventory')) return { allowed: false, code: 'ACCESS_OWN_ONLY' };
  return canViewInventoryCost(access) ? { allowed: true } : { allowed: false, code: 'ACCESS_SCOPE_DENIED' };
}

function nextDate(date: BusinessDate): BusinessDate {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

function monthLabel(key: string): string {
  const match = /^(\d{4})-(\d{2})$/u.exec(key);
  return match ? `${match[2]}/${match[1]}` : key;
}

function totalsOf(facts: readonly CmvFact[]): Totals {
  const saidasCents = facts.reduce((sum, fact) => assertSafeCents(sum + fact.outflowCents), 0);
  const estornosCents = facts.reduce((sum, fact) => assertSafeCents(sum + fact.reversalCents), 0);
  return { saidasCents, estornosCents, cmvCents: assertSafeCents(saidasCents - estornosCents) };
}

export interface CmvReportOptions {
  reader?: CmvReader;
  metricLookup?: MetricLookup;
}

export function createCmvReport(options: CmvReportOptions = {}): LibraryReport<CmvFilters, CmvReportRow> {
  const reader = options.reader ?? postgresCmvReader;
  const lookup = options.metricLookup ?? metricLookupOf([...METRIC_CATALOG, ...CMV_METRICS]);

  async function readRows(ctx: ReportRunContext, base: Omit<CmvReaderQuery, 'groupBy'>, grouping: CmvGrouping): Promise<CmvReportRow[]> {
    const groupBy: CmvGroupBy = grouping;
    const query: CmvReaderQuery = { ...base, groupBy };
    const facts = await reader.movements(ctx.tx, query);
    const byKey = new Map(facts.map((fact) => [fact.key, fact]));
    // Por origem: as origens escolhidas sempre, na ordem fixa (venda, PDV, OS), mesmo com zero.
    const keys = grouping === 'origem' ? [...base.origins] as string[] : [...byKey.keys()];
    const labels = grouping === 'produto' ? await reader.labels(ctx.tx, query, keys) : new Map<string, string>();
    const rows = keys.map((key): CmvReportRow => {
      const totals = totalsOf(byKey.has(key) ? [byKey.get(key)!] : []);
      const rotulo = grouping === 'origem' ? ORIGIN_LABELS[key as CmvOrigin] : grouping === 'mes' ? monthLabel(key) : (labels.get(key) ?? 'Produto sem nome');
      return { chave: key, rotulo, ...totals };
    });
    // Ordem total e estável: origem na ordem fixa; mês pela chave; produto pelo nome, desempate pela chave (o id).
    if (grouping === 'mes') rows.sort((left, right) => (left.chave < right.chave ? -1 : left.chave > right.chave ? 1 : 0));
    if (grouping === 'produto') {
      rows.sort((left, right) => left.rotulo.localeCompare(right.rotulo, 'pt-BR') || (left.chave < right.chave ? -1 : left.chave > right.chave ? 1 : 0));
    }
    return rows;
  }

  return {
    key: CMV_REPORT_KEY,
    title: CMV_REPORT_TITLE,
    module: CMV_REPORT_MODULE,
    access: cmvAccess,
    filters: cmvFiltersSchema,
    async run(ctx: ReportRunContext, filters: CmvFilters): Promise<ReportResult<CmvReportRow>> {
      const period: Period = filters.period;
      const chosen = new Set<CmvOrigin>(filters.origem);
      const origins = CMV_ORIGINS.filter((origin) => chosen.size === 0 || chosen.has(origin));
      const base: Omit<CmvReaderQuery, 'groupBy'> = {
        tenantId: ctx.tenantId,
        companyId: ctx.companyId,
        timeZone: ctx.timeZone,
        start: zonedInstant(period.from, 0, ctx.timeZone),
        end: zonedInstant(nextDate(period.to), 0, ctx.timeZone),
        from: period.from,
        to: period.to,
        origins,
        productIds: filters.produtoIds.map((id) => id.toLowerCase()),
        locationIds: filters.depositoIds.map((id) => id.toLowerCase()),
        // Unidade: `null` só para o dono; para os demais, SEMPRE lista (vazia = só depósitos sem unidade).
        businessUnitIds: ctx.businessUnitIds === null ? null : [...ctx.businessUnitIds],
      };

      const totals = totalsOf(await reader.movements(ctx.tx, { ...base, groupBy: 'total' }));
      const eventsCmvCents = await reader.accountingEventsCmv(ctx.tx, { ...base, groupBy: 'total' });
      const allRows = await readRows(ctx, base, filters.agruparPor);
      const offset = (filters.page - 1) * filters.pageSize;
      const rows = allRows.slice(offset, offset + filters.pageSize);

      const reconciliation: ReconciliationLine[] = [{
        label: RECONCILIATION_LABEL,
        reportCents: totals.cmvCents,
        sourceCents: eventsCmvCents,
        differenceCents: assertSafeCents(totals.cmvCents - eventsCmvCents),
        source: RECONCILIATION_SOURCE,
      }];

      const unitRestricted = ctx.businessUnitIds !== null;
      return buildReportResult(ctx, {
        reportKey: CMV_REPORT_KEY,
        title: CMV_REPORT_TITLE,
        period,
        columns: COLUMNS.map((column) => ({ ...column })),
        rows,
        page: { page: filters.page, pageSize: filters.pageSize, total: allRows.length },
        totals: { ...totals },
        reconciliation,
        metrics: [...METRIC_KEYS],
        partial: unitRestricted,
        restricted: [],
        limitations: [...BASE_LIMITATIONS, ...(unitRestricted ? [UNIT_LIMITATION] : [])],
      }, lookup);
    },
  };
}

/** O relatório de CMV da biblioteca, com o leitor do Postgres (linha da junção em `reports/library/index.ts`). */
export const cmvReport = createCmvReport();
