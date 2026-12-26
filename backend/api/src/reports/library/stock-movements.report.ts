import { z } from 'zod';

import { zonedInstant } from '../../../../shared/src/business-date.js';
import { assertSafeCents } from '../../../../shared/src/money.js';
import { businessDateIn } from '../../../../shared/src/report-period.js';
import { STOCK_MOVEMENT_KINDS, TWO_WAY_KINDS, canViewInventoryCost } from '../../inventory/ledger/index.js';
import { purchaseBlindScope } from '../../purchases/purchase-blind-count.js';
import { METRIC_CATALOG } from '../catalog/index.js';
import { STOCK_MOVEMENTS_METRICS } from '../catalog/metrics/movimentacoes-estoque.metrics.js';
import { buildReportResult, keysetKinds, metricLookupOf, nextCursorOf, pageWindow, reportFiltersSchema } from '../engine/index.js';
import { INVENTORY_REPORT_MODULE, inventoryReport } from './inventory.report.js';
import { STOCK_MOVEMENTS_KEYS, postgresStockMovementsReader } from './stock-movements.reader.js';

import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { StockMovementKind } from '../../inventory/ledger/index.js';
import type { MetricLookup } from '../engine/index.js';
import type { LibraryReport, ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';
import type { MovementGroup, StockMovementsQuery, StockMovementsReader } from './stock-movements.reader.js';

/*
 * F6-C7 (R-F6-22; REQ-F6-005, REQ-F6-027, REQ-F6-030, REQ-F6-034): MOVIMENTAÇÕES DE ESTOQUE do período, a função da antiga
 * página de Relatórios (produto, tipo, quantidade, motivo e data) agora no servidor, com depósito e exportação.
 *
 * - Acesso = o do relatório de estoque (`inventory.view`); quem só vê "os seus" → 403, porque o movimento não tem dono (como
 *   no extrato `/api/inventory/v2/movements`). Unidade: o dono vê todos os depósitos; os demais, os sem unidade e os das suas.
 * - Contagem cega (FIX-O11A/O12B/O13B): a regra é a da F5 (`blindScopeOf`, pelo `purchaseBlindScope`, que decide por
 *   perfil). Produto em contagem em QUALQUER depósito da empresa → `quantidade: null` e `contagemCega: true` para quem não
 *   aprova inventário. Com uma linha oculta no período (em qualquer página), as somas e a conferência saem vazias.
 * - Valor (custo) só para quem vê custo; para os demais nem a coluna existe.
 * - Conferência: valor do período × diferença do saldo do razão entre o começo e o fim. O bloco do envelope é em centavos; a
 *   mesma igualdade em quantidade é provada no Postgres.
 */

export const STOCK_MOVEMENTS_REPORT_KEY = 'movimentacoes_estoque';
export const STOCK_MOVEMENTS_REPORT_TITLE = 'Movimentações de estoque';

const KEYSET = Object.freeze(keysetKinds(STOCK_MOVEMENTS_KEYS));
const MAX_IDS = 100;
const idList = (field: string) => z.preprocess(
  (value) => (value === undefined || value === null ? [] : typeof value === 'string' ? value.split(',').map((item) => item.trim()).filter((item) => item.length > 0) : value),
  z.array(z.uuid({ error: `Filtro ${field}: use identificadores válidos (uuid), separados por vírgula.` }).transform((id) => id.toLowerCase()))
    .max(MAX_IDS, { error: `Filtro ${field}: escolha no máximo ${MAX_IDS} itens.` }),
);

export const stockMovementsFiltersSchema = reportFiltersSchema({
  tipo: z.enum(['todos', 'entrada', 'saida', 'ajuste'], { error: 'Tipo: use todos, entrada, saida ou ajuste.' }).default('todos'),
  depositoIds: idList('depósito'),
  produtoIds: idList('produto'),
});
export type StockMovementsFilters = z.output<typeof stockMovementsFiltersSchema>;

export interface StockMovementRow {
  id: string;
  /** Dia do movimento no fuso da empresa. */
  data: BusinessDate;
  produtoId: string;
  produto: string;
  tipo: string;
  depositoId: string | null;
  deposito: string;
  /** Milésimos: positivo na entrada e na saída (o tipo diz o sentido), com sinal no ajuste. `null` = contagem cega. */
  quantidade: number | null;
  contagemCega: boolean;
  /** Custo com sinal; `null` sem acesso a custo ou na contagem cega. */
  valorCents: number | null;
  motivo: string | null;
}

/** Tipos que tiram do estoque (o CHECK do razão, F5-B1, prende o sinal de cada tipo). */
const OUTBOUND_KINDS: ReadonlySet<StockMovementKind> = new Set([
  'purchase_return', 'sale_output', 'pos_sale', 'transfer_out', 'production_consume', 'service_order_consume', 'output',
]);
const groupOf = (kind: StockMovementKind): MovementGroup => (TWO_WAY_KINDS.has(kind) ? 'ajuste' : OUTBOUND_KINDS.has(kind) ? 'saida' : 'entrada');
const KIND_GROUPS: Readonly<Record<MovementGroup, readonly StockMovementKind[]>> = Object.freeze({
  entrada: STOCK_MOVEMENT_KINDS.filter((kind) => groupOf(kind) === 'entrada'),
  saida: STOCK_MOVEMENT_KINDS.filter((kind) => groupOf(kind) === 'saida'),
  ajuste: STOCK_MOVEMENT_KINDS.filter((kind) => groupOf(kind) === 'ajuste'),
});
const GROUP_LABEL: Readonly<Record<MovementGroup, string>> = Object.freeze({ entrada: 'Entrada', saida: 'Saída', ajuste: 'Ajuste' });

const VALUE_METRIC = 'estoque_valor_movimentado';
const VALUE_COLUMN: ReportColumn = { key: 'valorCents', label: 'Valor (custo)', kind: 'centavos', metricKey: VALUE_METRIC };
const columnsFor = (canViewCost: boolean): ReportColumn[] => [
  { key: 'data', label: 'Data', kind: 'data' },
  { key: 'produto', label: 'Produto', kind: 'texto' },
  { key: 'tipo', label: 'Tipo', kind: 'texto' },
  { key: 'deposito', label: 'Depósito', kind: 'texto' },
  { key: 'quantidade', label: 'Quantidade', kind: 'milesimos' },
  ...(canViewCost ? [{ ...VALUE_COLUMN }] : []),
  { key: 'motivo', label: 'Motivo', kind: 'texto' },
];
const QUANTITY_METRICS = ['movimentacoes_estoque_quantidade_entrou', 'movimentacoes_estoque_quantidade_saiu', 'movimentacoes_estoque_quantidade_variacao'] as const;
const METRIC_KEYS: readonly string[] = [...STOCK_MOVEMENTS_METRICS.map((metric) => metric.key), VALUE_METRIC];

const BASE_LIMITATIONS: readonly string[] = Object.freeze([
  'Movimentos do razão de estoque pela data do movimento, no fuso da empresa, do mais recente para o mais antigo.',
  'Quantidade sem sinal na entrada e na saída (o tipo diz o sentido); no ajuste, negativa quando faltou e positiva quando sobrou.',
  'Transferência entre depósitos aparece como uma saída e uma entrada.',
  'Relatório da empresa ativa; outras empresas do grupo ficam de fora.',
]);
const LEGACY_LIMITATION = 'Movimentos antigos sem depósito aparecem na lista e ficam fora das somas de quantidade: o saldo deles já está na abertura do estoque.';
const NO_COST_LIMITATION = 'Sem acesso a custo: o valor dos movimentos não aparece, e a conferência de valor fica de fora.';
const UNIT_LIMITATION = 'Parcial pelo seu acesso: só os depósitos sem unidade de negócio e os das unidades que você vê.';
const BLIND_LIMITATION = 'Contagem cega em andamento: a quantidade dos produtos em contagem fica oculta para quem não aprova inventário. As somas e a conferência ficam vazias, porque deixariam deduzir a quantidade.';
const KIND_LIMITATION = 'Com filtro de tipo, a soma não é a diferença do saldo; a conferência fica de fora.';

export interface StockMovementsReportOptions {
  reader?: StockMovementsReader;
  metricLookup?: MetricLookup;
}

function nextDate(date: BusinessDate): BusinessDate {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

export function createStockMovementsReport(options: StockMovementsReportOptions = {}): LibraryReport<StockMovementsFilters, StockMovementRow> {
  const reader = options.reader ?? postgresStockMovementsReader;
  const lookup = options.metricLookup ?? metricLookupOf([...METRIC_CATALOG, ...STOCK_MOVEMENTS_METRICS]);

  return {
    key: STOCK_MOVEMENTS_REPORT_KEY,
    title: STOCK_MOVEMENTS_REPORT_TITLE,
    module: INVENTORY_REPORT_MODULE,
    longPeriod: true,
    keyset: KEYSET,
    access(actorId, access) {
      return inventoryReport.access(actorId, access);
    },
    filters: stockMovementsFiltersSchema,
    async run(ctx: ReportRunContext, filters: StockMovementsFilters): Promise<ReportResult<StockMovementRow>> {
      const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
      const canViewCost = canViewInventoryCost(ctx.access);
      const units = ctx.businessUnitIds;
      const all = await reader.locations(ctx.tx, scope);
      const visible = all.filter((location) => units === null || location.businessUnitId === null || units.includes(location.businessUnitId));
      const byLocation = filters.depositoIds.length > 0;
      const chosen = byLocation ? visible.filter((location) => filters.depositoIds.includes(location.id)) : visible;
      const blind = await purchaseBlindScope(ctx.tx, { scope, actorId: ctx.actorId, access: ctx.access }, reader.blindCounts);

      const query: StockMovementsQuery = {
        ...scope,
        start: zonedInstant(filters.period.from, 0, ctx.timeZone),
        endExclusive: zonedInstant(nextDate(filters.period.to), 0, ctx.timeZone),
        locationIds: chosen.map((location) => location.id),
        legacy: byLocation ? 'nenhum' : units === null ? 'todos' : { businessUnitIds: units },
        productIds: filters.produtoIds,
        kinds: filters.tipo === 'todos' ? null : KIND_GROUPS[filters.tipo],
        kindGroups: KIND_GROUPS,
        hiddenProductIds: blind.companyHiddenProducts,
      };
      const summary = await reader.summary(ctx.tx, query);
      const facts = await reader.page(ctx.tx, query, pageWindow(filters));
      const labels = await reader.labels(ctx.tx, scope, { productIds: [...new Set(facts.map((fact) => fact.productId))], lotIds: [] });
      const locationLabel = new Map(all.map((location) => [location.id, `${location.code} — ${location.name}`]));

      const rows: StockMovementRow[] = facts.map((fact) => {
        const hidden = blind.hidesCompany(fact.productId);
        const group = groupOf(fact.kind);
        return {
          id: fact.id,
          data: businessDateIn(fact.createdAt, ctx.timeZone),
          produtoId: fact.productId,
          produto: labels.products.get(fact.productId) || 'Produto sem nome',
          tipo: GROUP_LABEL[group],
          depositoId: fact.locationId,
          deposito: fact.locationId === null ? 'Sem depósito (movimento antigo)' : locationLabel.get(fact.locationId) ?? 'Depósito',
          quantidade: hidden ? null : group === 'ajuste' ? fact.qtyMilli : Math.abs(fact.qtyMilli),
          contagemCega: hidden,
          valorCents: canViewCost && !hidden ? fact.valueCents : null,
          motivo: fact.reason,
        };
      });

      // Uma linha oculta em qualquer página do período já impede as somas: o resto da lista daria a quantidade por diferença.
      const anyHidden = summary.hidden > 0;
      const showValue = canViewCost && !anyHidden;
      const reconciliation: ReconciliationLine[] = [];
      if (showValue && query.kinds === null) {
        const wholeCompany = chosen.length === all.length && query.productIds.length === 0;
        const recorte = { ...scope, locationIds: query.locationIds, productIds: query.productIds };
        const closing = wholeCompany ? await reader.companyValueAt(ctx.tx, scope, query.endExclusive)
          : await reader.ledgerValue(ctx.tx, { ...recorte, endExclusive: query.endExclusive });
        const opening = await reader.ledgerValue(ctx.tx, { ...recorte, endExclusive: query.start });
        const source = assertSafeCents(closing - opening);
        reconciliation.push({
          label: 'Valor movimentado no período × diferença do saldo do estoque entre o começo e o fim',
          reportCents: summary.valueCents,
          sourceCents: source,
          differenceCents: assertSafeCents(summary.valueCents - source),
          source: wholeCompany
            ? 'Valor guardado por produto voltado ao fim do período − soma do valor dos movimentos antes do começo'
            : 'Soma do valor dos movimentos até o fim do período − soma antes do começo, nos depósitos e produtos do recorte',
        });
      }

      const unitCut = units !== null && visible.length < all.length;
      return buildReportResult(ctx, {
        reportKey: STOCK_MOVEMENTS_REPORT_KEY,
        title: STOCK_MOVEMENTS_REPORT_TITLE,
        period: filters.period,
        columns: columnsFor(canViewCost),
        rows,
        page: { page: filters.page, pageSize: filters.pageSize, total: summary.total, nextCursor: nextCursorOf(ctx, STOCK_MOVEMENTS_REPORT_KEY, KEYSET, filters, facts.at(-1)?.nextKey) },
        totals: {
          movimentacoes_estoque_total: summary.total,
          movimentacoes_estoque_entradas: summary.inbound,
          movimentacoes_estoque_saidas: summary.outbound,
          movimentacoes_estoque_ajustes: summary.adjustments,
          movimentacoes_estoque_quantidade_entrou: anyHidden ? null : summary.inQtyMilli,
          movimentacoes_estoque_quantidade_saiu: anyHidden ? null : summary.outQtyMilli,
          movimentacoes_estoque_quantidade_variacao: anyHidden ? null : assertSafeCents(summary.inQtyMilli - summary.outQtyMilli),
          [VALUE_METRIC]: showValue ? summary.valueCents : null,
        },
        reconciliation,
        metrics: [...METRIC_KEYS],
        partial: unitCut || anyHidden,
        blindCount: anyHidden,
        restricted: [...(anyHidden ? QUANTITY_METRICS : []), ...(showValue ? [] : [VALUE_METRIC])],
        limitations: [
          ...BASE_LIMITATIONS,
          ...(summary.legacy > 0 ? [LEGACY_LIMITATION] : []),
          ...(canViewCost ? [] : [NO_COST_LIMITATION]),
          ...(unitCut ? [UNIT_LIMITATION] : []),
          ...(anyHidden ? [BLIND_LIMITATION] : []),
          ...(query.kinds === null || !canViewCost ? [] : [KIND_LIMITATION]),
        ],
      }, lookup);
    },
  };
}

/** O relatório de movimentações da biblioteca (linha da junção em `reports/library/index.ts`). */
export const stockMovementsReport = createStockMovementsReport();
