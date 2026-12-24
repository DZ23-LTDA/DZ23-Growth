import { z } from 'zod';

import { zonedInstant } from '../../../../shared/src/business-date.js';
import { assertSafeCents } from '../../../../shared/src/money.js';
import { ReportPeriodError } from '../../../../shared/src/report-period.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { ANALYTICS_MAX_PRODUCTS, InventoryAnalyticsService } from '../../inventory/analytics/index.js';
import { canViewInventoryCost } from '../../inventory/ledger/index.js';
import { METRIC_CATALOG } from '../catalog/index.js';
import { INVENTORY_METRICS } from '../catalog/metrics/estoque.metrics.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportOwnOnly } from '../engine/index.js';
import { analyticsBackendOfRun, postgresInventoryPositionReader } from './inventory-position.reader.js';

import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { AbcClass, AnalyticsBaseQuery, AnalyticsContext } from '../../inventory/analytics/index.js';
import type { MetricLookup } from '../engine/index.js';
import type { LibraryReport, ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';
import type { InventoryPositionQuery, InventoryPositionReader } from './inventory-position.reader.js';

/*
 * F6-C5 (REQ-F6-005, REQ-F6-027, REQ-F6-034, REQ-F6-048; ADR-0009 §2.3 e §2.5; ADR-0007): POSIÇÃO DE ESTOQUE valorizada
 * por depósito × lote × produto numa data (Σ razão de estoque até o fim do dia, no fuso da empresa).
 *
 * - Acesso = o da fonte: `inventory.view`. Valor e custo médio só para quem vê custo (R-F5-08/R-F5-20,
 *   `canViewInventoryCost`); os demais recebem a quantidade e o valor `null` (`restricted`).
 * - Unidade: só o dono vê todos os depósitos; os demais, os sem unidade e os das suas unidades (lista vazia = só os sem
 *   unidade, nunca "sem filtro"). Depósito pedido fora disso simplesmente não aparece (nada revela que existe).
 * - Contagem cega ativa (FIX-O11A): para quem NÃO aprova inventário (nem é dono) o produto em contagem no depósito sai
 *   sem quantidade e sem valor, e os totais somem (`null`), como no giro e na reposição da F5.
 * - `incluirAnalises`: ABC, giro por quantidade e situação de reposição por produto pelo adaptador da F5-B7 (`InventoryAnalyticsService`,
 *   mesmas regras de `/api/inventory/v2/analytics/*`, no MESMO `tx`).
 * - Conferência (quem vê custo, sem produto em contagem cega): valor do relatório × valor guardado por produto
 *   (`inventory_item_stock.stock_value_cents`) voltado à data, quando a pessoa vê a empresa inteira sem filtro; senão ×
 *   Σ razão do recorte numa soma só.
 * - Só lê: nenhuma escrita, nenhuma segunda conexão.
 */

export const INVENTORY_REPORT_KEY = 'estoque';
export const INVENTORY_REPORT_TITLE = 'Posição de estoque';
export const INVENTORY_REPORT_MODULE = 'inventory';

const MAX_IDS = 100;
const DATE_TEXT = /^\d{4}-\d{2}-\d{2}$/u;

const idList = (field: string) => z.preprocess(
  (value) => {
    if (value === undefined || value === null) return [];
    if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
    return value;
  },
  z.array(z.uuid({ error: `Filtro ${field}: use identificadores válidos (uuid), separados por vírgula.` }))
    .max(MAX_IDS, { error: `Filtro ${field}: escolha no máximo ${MAX_IDS} itens.` }),
);

const yesNo = z.preprocess(
  (value) => (value === undefined ? false : value === 'true' ? true : value === 'false' ? false : value),
  z.boolean({ error: 'Incluir análises: use true ou false.' }),
);

export const inventoryFiltersSchema = reportFiltersSchema({
  /** Data da posição (AAAA-MM-DD, fuso da empresa). Sem ela: o último dia do período. */
  data: z.string().regex(DATE_TEXT, { error: 'Data da posição: use AAAA-MM-DD.' }).optional(),
  depositoIds: idList('depósito'),
  produtoIds: idList('produto'),
  incluirAnalises: yesNo,
});
export type InventoryPositionFilters = z.output<typeof inventoryFiltersSchema>;

export interface InventoryPositionRow {
  depositoId: string;
  deposito: string;
  loteId: string | null;
  lote: string | null;
  produtoId: string;
  produto: string;
  /** `null` = produto em contagem cega para quem não aprova inventário. */
  quantidadeMilli: number | null;
  /** `null` = sem acesso a custo ou contagem cega. */
  valorCents: number | null;
  /** Reais no formato brasileiro, de 2 a 4 casas (texto, só exibição); `null` sem custo, contagem cega ou quantidade ≤ 0. */
  custoMedioExibido: string | null;
  /** Com `incluirAnalises`: classe ABC do produto no período (F5-B7). */
  curvaAbc: AbcClass | null;
  /** Com `incluirAnalises`: giro por quantidade no período (F5-B7, texto com 2 casas e vírgula); `null` sem base ou na contagem cega. */
  giroQuantidade: string | null;
  /** Com `incluirAnalises`: situação de reposição do produto (F5-B7); `null` na contagem cega. */
  situacaoReposicao: string | null;
  /** Produto em contagem cega para quem não aprova inventário: a tela e o arquivo dizem o motivo no lugar do número. */
  contagemCega: boolean;
  /** Quem lê não vê custo: o valor vazio é pelo acesso, não pela contagem. */
  custoRestrito: boolean;
}

const BASE_COLUMNS: readonly ReportColumn[] = Object.freeze([
  { key: 'deposito', label: 'Depósito', kind: 'texto' },
  { key: 'lote', label: 'Lote', kind: 'texto' },
  { key: 'produto', label: 'Produto', kind: 'texto' },
  { key: 'quantidadeMilli', label: 'Quantidade em estoque', kind: 'milesimos', metricKey: 'estoque_quantidade' },
  { key: 'valorCents', label: 'Valor do estoque', kind: 'centavos', metricKey: 'estoque_valor' },
  { key: 'custoMedioExibido', label: 'Custo médio unitário (R$)', kind: 'texto', metricKey: 'estoque_custo_medio_exibido' },
] satisfies ReportColumn[]);
const ANALYSIS_COLUMNS: readonly ReportColumn[] = Object.freeze([
  { key: 'curvaAbc', label: 'Curva ABC no período', kind: 'texto' },
  { key: 'giroQuantidade', label: 'Giro no período (quantidade)', kind: 'texto' },
  { key: 'situacaoReposicao', label: 'Reposição', kind: 'texto' },
] satisfies ReportColumn[]);

const METRIC_KEYS: readonly string[] = INVENTORY_METRICS.map((metric) => metric.key);

const BASE_LIMITATIONS: readonly string[] = Object.freeze([
  'Posição = soma dos movimentos do razão de estoque até o fim da data, no fuso da empresa.',
  'O custo é da empresa (custo médio ponderado móvel): o valor por depósito é a parte do razão que passou por ele.',
  'Movimentos antigos, de antes do controle por depósito, não entram.',
  'Relatório da empresa ativa; outras empresas do grupo ficam de fora.',
]);
const NO_COST_LIMITATION = 'Sem acesso a custo: valor e custo médio não aparecem, e a conferência de valor fica de fora.';
const UNIT_LIMITATION = 'Parcial pelo seu acesso: só os depósitos sem unidade de negócio e os das unidades que você vê.';
const BLIND_LIMITATION = 'Contagem cega em andamento: a quantidade e o valor dos produtos em contagem não aparecem para quem não aprova inventário, e os totais ficam vazios.';
const ANALYSIS_LIMITATION = 'Análises (ABC, giro e reposição) pelas regras dos indicadores do estoque, no período do relatório; com mais de um depósito ou produto filtrado, a análise cobre todos os depósitos que você vê.';

export interface InventoryReportOptions {
  reader?: InventoryPositionReader;
  metricLookup?: MetricLookup;
}

function nextDate(date: BusinessDate): BusinessDate {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

function isCalendarDate(value: string): boolean {
  if (!DATE_TEXT.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Número já arredondado, em texto com ponto decimal → formato brasileiro ("1234.5000" → "1.234,50"): sobra zero só até `minCasas`. */
export function decimalTextBR(text: string, minCasas = 2): string {
  const [whole = '', fraction = ''] = text.split('.');
  const kept = fraction.slice(0, minCasas) + fraction.slice(minCasas).replace(/0+$/u, '');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/gu, '.')}${kept === '' ? '' : `,${kept}`}`;
}

/** Custo médio unitário em reais, de 2 a 4 casas (texto pt-BR), NBR 5891; quantidade ≤ 0 ou valor negativo → `null`. */
export function averageCostText(valueCents: number, qtyMilli: number): string | null {
  if (!Number.isSafeInteger(valueCents) || !Number.isSafeInteger(qtyMilli) || qtyMilli <= 0 || valueCents < 0) return null;
  // centavos × 100 (→ 1/10000 de real) × 1000 (milésimos) ÷ quantidade em milésimos.
  const tenThousandths = divideRoundHalfEven(BigInt(valueCents) * 100_000n, BigInt(qtyMilli));
  const integer = tenThousandths / 10_000n;
  const fraction = tenThousandths % 10_000n;
  return decimalTextBR(`${integer.toString()}.${fraction.toString().padStart(4, '0')}`);
}

const sumOf = (values: readonly number[]): number => values.reduce((sum, value) => assertSafeCents(sum + value), 0);

export function createInventoryReport(options: InventoryReportOptions = {}): LibraryReport<InventoryPositionFilters, InventoryPositionRow> {
  const reader = options.reader ?? postgresInventoryPositionReader;
  const lookup = options.metricLookup ?? metricLookupOf([...METRIC_CATALOG, ...INVENTORY_METRICS]);

  return {
    key: INVENTORY_REPORT_KEY,
    title: INVENTORY_REPORT_TITLE,
    module: INVENTORY_REPORT_MODULE,
    access(actorId, access) {
      const decision = decideAccess(actorId, access, { resource: 'inventory', action: 'view' });
      // O estoque não tem dono por registro: "só os seus" não abre a posição da empresa inteira (regra da F5, R-F6-25 e R-F6-50).
      return decision.allowed && reportOwnOnly(access, 'inventory') ? { allowed: false, code: 'ACCESS_OWN_ONLY' } : decision;
    },
    filters: inventoryFiltersSchema,
    async run(ctx: ReportRunContext, filters: InventoryPositionFilters): Promise<ReportResult<InventoryPositionRow>> {
      const period = filters.period;
      const date = filters.data ?? period.to;
      if (!isCalendarDate(date)) throw new ReportPeriodError('REPORT_PERIOD_INVALID', 'Data da posição inválida: informe uma data real no formato AAAA-MM-DD.', { field: 'data' });
      if (date > ctx.today) throw new ReportPeriodError('REPORT_PERIOD_INVALID', 'A data da posição não pode ser depois de hoje. Escolha hoje ou uma data passada.', { field: 'data' });
      const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
      const canViewCost = canViewInventoryCost(ctx.access);
      const hideBlind = !(ctx.access.isOwner === true || decideAccess(ctx.actorId, ctx.access, { resource: 'inventory', action: 'approve' }).allowed);

      // Depósitos: unidade de quem vê (dono: todos; demais: sem unidade + as suas; lista vazia = só sem unidade).
      const all = await reader.locations(ctx.tx, scope);
      const units = ctx.businessUnitIds;
      const visible = all.filter((location) => units === null || location.businessUnitId === null || units.includes(location.businessUnitId));
      const wantedLocations = new Set(filters.depositoIds.map((id) => id.toLowerCase()));
      const chosen = wantedLocations.size === 0 ? visible : visible.filter((location) => wantedLocations.has(location.id));
      const productIds = filters.produtoIds.map((id) => id.toLowerCase());
      const query: InventoryPositionQuery = {
        ...scope,
        locationIds: chosen.map((location) => location.id),
        productIds,
        endExclusive: zonedInstant(nextDate(date), 0, ctx.timeZone),
      };
      const facts = query.locationIds.length === 0 ? [] : await reader.positions(ctx.tx, query);

      // Contagem cega (FIX-O11A), no mesmo retrato.
      let hides: (locationId: string, productId: string) => boolean = () => false;
      if (hideBlind && query.locationIds.length > 0) {
        const counts = await reader.blindCounts(ctx.tx, scope, query.locationIds);
        const whole = new Set(counts.filter((count) => count.productIds === null).map((count) => count.locationId.toLowerCase()));
        const listed = new Set(counts.flatMap((count) => (count.productIds ?? []).map((productId) => `${count.locationId.toLowerCase()}|${productId.toLowerCase()}`)));
        hides = (locationId, productId) => whole.has(locationId) || listed.has(`${locationId}|${productId}`);
      }

      // Análises da F5-B7 (ABC, giro e reposição) pelo serviço existente, no mesmo `tx`.
      const abcByProduct = new Map<string, AbcClass>();
      const turnoverByProduct = new Map<string, string | null>();
      const replenishmentByProduct = new Map<string, string | null>();
      if (filters.incluirAnalises) {
        const service = new InventoryAnalyticsService({ backend: analyticsBackendOfRun(reader.analyticsBackend(ctx.tx)), now: () => new Date(ctx.generatedAt) });
        const visibleIds = new Set(visible.map((location) => location.id));
        const analyticsContext: AnalyticsContext = {
          scope, canViewCost, hideBlindCounts: hideBlind,
          visible: (location) => visibleIds.has(location.id.toLowerCase()),
        };
        const analyticsQuery: AnalyticsBaseQuery = {
          from: period.from, to: period.to, page: 1, pageSize: ANALYTICS_MAX_PRODUCTS,
          ...(filters.depositoIds.length === 1 ? { locationId: filters.depositoIds[0]!.toLowerCase() } : {}),
          ...(productIds.length === 1 ? { productId: productIds[0]! } : {}),
        };
        const abc = await service.abc(analyticsContext, analyticsQuery);
        for (const item of abc.items) abcByProduct.set(item.productId.toLowerCase(), item.cls);
        const turnover = await service.turnover(analyticsContext, analyticsQuery);
        for (const item of turnover.items) turnoverByProduct.set(item.productId.toLowerCase(), 'turnsByQuantity' in item && typeof item.turnsByQuantity === 'string' ? decimalTextBR(item.turnsByQuantity) : null);
        const replenishment = await service.replenishment(analyticsContext, analyticsQuery);
        for (const item of replenishment.items) replenishmentByProduct.set(item.productId.toLowerCase(), 'status' in item && typeof item.status === 'string' ? item.status : null);
      }

      const labels = await reader.labels(ctx.tx, scope, {
        productIds: [...new Set(facts.map((fact) => fact.productId))],
        lotIds: [...new Set(facts.flatMap((fact) => (fact.lotId ? [fact.lotId] : [])))],
      });
      const locationLabel = new Map(all.map((location) => [location.id, `${location.code} — ${location.name}`]));

      let anyHidden = false;
      const allRows: InventoryPositionRow[] = facts.map((fact) => {
        const hidden = hides(fact.locationId, fact.productId);
        if (hidden) anyHidden = true;
        const showValue = canViewCost && !hidden;
        return {
          depositoId: fact.locationId,
          deposito: locationLabel.get(fact.locationId) ?? 'Depósito',
          loteId: fact.lotId,
          lote: fact.lotId ? labels.lots.get(fact.lotId) ?? 'Lote' : null,
          produtoId: fact.productId,
          produto: labels.products.get(fact.productId) || 'Produto sem nome',
          quantidadeMilli: hidden ? null : fact.qtyMilli,
          valorCents: showValue ? fact.valueCents : null,
          custoMedioExibido: showValue ? averageCostText(fact.valueCents, fact.qtyMilli) : null,
          curvaAbc: filters.incluirAnalises ? abcByProduct.get(fact.productId) ?? null : null,
          giroQuantidade: filters.incluirAnalises && !hidden ? turnoverByProduct.get(fact.productId) ?? null : null,
          situacaoReposicao: filters.incluirAnalises && !hidden ? replenishmentByProduct.get(fact.productId) ?? null : null,
          contagemCega: hidden,
          custoRestrito: !canViewCost,
        };
      });
      allRows.sort((left, right) => left.deposito.localeCompare(right.deposito, 'pt-BR')
        || (left.lote ?? '').localeCompare(right.lote ?? '', 'pt-BR')
        || left.produto.localeCompare(right.produto, 'pt-BR')
        || (left.depositoId < right.depositoId ? -1 : left.depositoId > right.depositoId ? 1 : 0)
        || ((left.loteId ?? '') < (right.loteId ?? '') ? -1 : (left.loteId ?? '') > (right.loteId ?? '') ? 1 : 0)
        || (left.produtoId < right.produtoId ? -1 : left.produtoId > right.produtoId ? 1 : 0));
      const offset = (filters.page - 1) * filters.pageSize;
      const rows = allRows.slice(offset, offset + filters.pageSize);

      const totalQty = anyHidden ? null : sumOf(facts.map((fact) => fact.qtyMilli));
      const totalValue = !canViewCost || anyHidden ? null : sumOf(facts.map((fact) => fact.valueCents));

      // Conferência de valor (quem vê custo, sem contagem cega escondendo linha).
      const reconciliation: ReconciliationLine[] = [];
      if (totalValue !== null) {
        const wholeCompany = visible.length === all.length && filters.depositoIds.length === 0 && productIds.length === 0;
        const source = wholeCompany ? await reader.companyValueAt(ctx.tx, scope, query.endExclusive) : await reader.ledgerValue(ctx.tx, query);
        reconciliation.push({
          label: wholeCompany ? 'Valor do estoque × valor guardado por produto voltado à data' : 'Valor do estoque × soma do razão de estoque no recorte',
          reportCents: totalValue,
          sourceCents: source,
          differenceCents: assertSafeCents(totalValue - source),
          source: wholeCompany
            ? 'Valor guardado por produto (hoje) − valor dos movimentos do razão depois do fim da data'
            : 'Soma do valor dos movimentos do razão até o fim da data, nos depósitos e produtos do recorte',
        });
      }

      const unitCut = units !== null && visible.length < all.length;
      const limitations = [
        ...BASE_LIMITATIONS,
        ...(canViewCost ? [] : [NO_COST_LIMITATION]),
        ...(unitCut ? [UNIT_LIMITATION] : []),
        ...(anyHidden ? [BLIND_LIMITATION] : []),
        ...(filters.incluirAnalises ? [ANALYSIS_LIMITATION] : []),
      ];

      return buildReportResult(ctx, {
        reportKey: INVENTORY_REPORT_KEY,
        title: INVENTORY_REPORT_TITLE,
        period,
        columns: [...BASE_COLUMNS, ...(filters.incluirAnalises ? ANALYSIS_COLUMNS : [])].map((column) => ({ ...column })),
        rows,
        page: { page: filters.page, pageSize: filters.pageSize, total: allRows.length },
        totals: { estoqueQuantidadeMilli: totalQty, estoqueValorCents: totalValue },
        reconciliation,
        metrics: [...METRIC_KEYS],
        partial: unitCut || anyHidden,
        blindCount: anyHidden,
        restricted: canViewCost ? [] : ['estoque_valor', 'estoque_custo_medio_exibido'],
        limitations,
      }, lookup);
    },
  };
}

/** O relatório de posição de estoque da biblioteca (linha da junção em `reports/library/index.ts`). */
export const inventoryReport = createInventoryReport();
