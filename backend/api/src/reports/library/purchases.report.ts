import { z } from 'zod';

import { zonedInstant } from '../../../../shared/src/business-date.js';
import { assertSafeCents } from '../../../../shared/src/money.js';
import { assertPeriodLimit } from '../../../../shared/src/report-period.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { PURCHASES_METRICS } from '../catalog/metrics/compras.metrics.js';
import { buildReportResult, reportFiltersSchema, reportOwnOnly } from '../engine/index.js';
import { postgresPurchasesReader } from './purchases.reader.js';

import type { BusinessDate, Period } from '../../../../shared/src/report-period.js';
import type { LibraryReport, ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';
import type { PurchasesGroupBy, PurchasesOpenLineFact, PurchasesReader, PurchasesReaderQuery } from './purchases.reader.js';

/*
 * F6-C1 (REQ-F6-004, REQ-F6-034, REQ-F6-023; ADR-0009 §2.3 e §2.5): relatório de COMPRAS da biblioteca.
 *
 * - Acesso = o da fonte: `purchases.view` (a mesma decisão das telas de compras; "só os seus" vira recorte pelo autor).
 *   `purchases.view` também revela custo (R-F5-08), então as entradas pelo custo aparecem a quem abre o relatório.
 * - Unidade: pedidos, recebimentos e devoluções têm `business_unit_id`; `ctx.businessUnitIds = null` só para o dono,
 *   senão lista (vazia = só registros sem unidade).
 * - Métricas (catálogo `compras.metrics.ts`): pedidos emitidos e valor dos pedidos (emissão = aprovação), entradas de
 *   mercadoria e devoluções (movimento = confirmação), entradas líquidas, pedidos em aberto (posição no fim do período).
 * - Conferência: entradas líquidas × Σ `value_cents` do razão de estoque nos tipos purchase_receipt e purchase_return do
 *   período, com os mesmos filtros; diferença ≠ 0 aparece no envelope (nunca é escondida).
 * - Contrato do motor da B2 (JUNCAO-W2): o motor resolve período, comparação, granularidade e página no fuso da empresa
 *   e entrega `filters.period` pronto; o relatório não resolve período nem comparação (o motor chama `run` de novo com o
 *   período de comparação, no MESMO `tx`, e preenche `comparison`/`totalsComparison`). O envelope sai de
 *   `buildReportResult` (bases das métricas lidas no catálogo).
 * - Linhas agrupadas por fornecedor, produto ou mês, em ordem estável (rótulo, depois a chave) e paginadas (até 500).
 * - Só lê: nenhuma escrita, nenhum serviço de escrita, nenhuma segunda conexão.
 */

export const PURCHASES_REPORT_KEY = 'compras';
export const PURCHASES_REPORT_TITLE = 'Compras';
/**
 * Módulo do catálogo de módulos que liga o relatório na biblioteca (ramo sem compras não o vê, DEC-63). JUNCAO-W2: o id
 * do módulo de compras no catálogo é `purchases` (`workspace-module-catalog.ts`); `compras` derrubava o registro das
 * rotas (`assertLibrary` → REPORT_LIBRARY_MODULE_UNKNOWN).
 */
export const PURCHASES_REPORT_MODULE = 'purchases';

const MAX_IDS = 100;
const GROUPINGS = ['fornecedor', 'produto', 'mes'] as const;
export type PurchasesGrouping = (typeof GROUPINGS)[number];

/** Lista de ids da URL: array ou texto separado por vírgula; vazio = sem filtro. */
const idList = (field: string) => z.preprocess(
  (value) => {
    if (value === undefined || value === null) return [];
    if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
    return value;
  },
  z.array(z.uuid({ error: `Filtro ${field}: use identificadores válidos (uuid), separados por vírgula.` }))
    .max(MAX_IDS, { error: `Filtro ${field}: escolha no máximo ${MAX_IDS} itens.` }),
);

/**
 * Filtros do relatório: os comuns já resolvidos pelo motor (`period`, `comparison`, `granularity`, `page`, `pageSize` —
 * `reportFiltersSchema`) + os de compras. Campo desconhecido → recusa (400 `REPORT_QUERY_INVALID` no motor).
 */
export const purchasesFiltersSchema = reportFiltersSchema({
  agruparPor: z.enum(GROUPINGS, { error: 'Agrupar por: escolha fornecedor, produto ou mês.' }).default('fornecedor'),
  fornecedorIds: idList('fornecedor'),
  produtoIds: idList('produto'),
  depositoIds: idList('depósito'),
});

/** Filtros já validados: os comuns (resolvidos pelo motor) + os do relatório de compras. */
export type PurchasesFilters = z.output<typeof purchasesFiltersSchema>;

export interface PurchasesReportRow {
  /** Id do fornecedor ou do produto, ou o mês `AAAA-MM`. */
  chave: string;
  /** Nome do fornecedor ou do produto, ou o mês `MM/AAAA`. */
  rotulo: string;
  pedidosEmitidos: number;
  valorPedidoCents: number;
  entradasCents: number;
  devolvidoCents: number;
  entradasLiquidasCents: number;
  /** Posição no fim do período; `null` na visão por mês (só no total). */
  emAbertoCents: number | null;
}

type TotalsKey = Exclude<keyof PurchasesReportRow, 'chave' | 'rotulo'>;
type Totals = Record<TotalsKey, number>;

const COLUMNS: readonly ReportColumn[] = Object.freeze([
  { key: 'rotulo', label: 'Fornecedor, produto ou mês', kind: 'texto' },
  { key: 'pedidosEmitidos', label: 'Pedidos de compra emitidos', kind: 'inteiro', metricKey: 'compras_pedidos_emitidos' },
  { key: 'valorPedidoCents', label: 'Valor dos pedidos de compra', kind: 'centavos', metricKey: 'compras_valor_pedido' },
  { key: 'entradasCents', label: 'Entradas de mercadoria', kind: 'centavos', metricKey: 'compras_recebido' },
  { key: 'devolvidoCents', label: 'Devoluções de compra', kind: 'centavos', metricKey: 'compras_devolvido' },
  { key: 'entradasLiquidasCents', label: 'Entradas de mercadoria líquidas de devoluções', kind: 'centavos', metricKey: 'compras_recebido_liquido' },
  { key: 'emAbertoCents', label: 'Pedidos de compra em aberto', kind: 'centavos', metricKey: 'compras_em_aberto' },
] satisfies ReportColumn[]);

const METRIC_KEYS: readonly string[] = PURCHASES_METRICS.map((metric) => metric.key);

const RECONCILIATION_LABEL = 'Entradas de mercadoria líquidas de devoluções × razão de estoque';
const RECONCILIATION_SOURCE = 'Razão de estoque (inventory_stock_movements), tipos purchase_receipt e purchase_return, no período';

const BASE_LIMITATIONS: readonly string[] = Object.freeze([
  'Emissão do pedido = aprovação; entradas e devoluções pela data da confirmação; tudo no fuso da empresa.',
  'Pedidos em aberto é a posição no último dia do período (na visão por mês, só no total).',
  'Valores das mercadorias: frete e despesas do cabeçalho do pedido ficam fora do valor dos pedidos e do em aberto.',
  'Relatório da empresa ativa; outras empresas do grupo ficam de fora.',
]);
const UNIT_LIMITATION = 'Parcial pelo seu acesso: só os registros sem unidade de negócio e os das unidades que você vê.';
const OWN_ONLY_LIMITATION = 'Parcial pelo seu acesso: só os pedidos, recebimentos e devoluções que você criou ("só os seus" de compras).';

/**
 * Valor em aberto de uma linha de pedido: valor − parte entregue, com a parte entregue = valor × min(entregue, pedido) ÷
 * pedido, arredondada por NBR 5891 (`divideRoundHalfEven`). Nunca negativo (entregue a mais = 0 em aberto).
 */
export function openAmountCents(line: PurchasesOpenLineFact): number {
  const total = assertSafeCents(line.lineTotalCents, 'lineTotalCents');
  if (!Number.isSafeInteger(line.qtyMilli) || line.qtyMilli <= 0) throw new Error('REPORT_PURCHASES_OPEN_LINE_INVALID');
  if (!Number.isSafeInteger(line.receivedQtyMilli) || line.receivedQtyMilli < 0) throw new Error('REPORT_PURCHASES_OPEN_LINE_INVALID');
  const delivered = Math.min(line.receivedQtyMilli, line.qtyMilli);
  const deliveredCents = Number(divideRoundHalfEven(BigInt(total) * BigInt(delivered), BigInt(line.qtyMilli)));
  return total - deliveredCents;
}

function nextDate(date: BusinessDate): BusinessDate {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

function emptyTotals(): Totals {
  return { pedidosEmitidos: 0, valorPedidoCents: 0, entradasCents: 0, devolvidoCents: 0, entradasLiquidasCents: 0, emAbertoCents: 0 };
}

const sumOf = (values: readonly number[]): number => values.reduce((sum, value) => assertSafeCents(sum + value), 0);

function monthLabel(key: string): string {
  const match = /^(\d{4})-(\d{2})$/u.exec(key);
  return match ? `${match[2]}/${match[1]}` : key;
}

/**
 * O usuário vê o próprio recorte? (mesma decisão das listas de compras, `purchases/purchase-access.ts`). FIX-F6-W2: pelas
 * concessões (`reportOwnOnly`), não por um registro vazio que reprova.
 */
function ownOnlyFor(ctx: ReportRunContext): boolean {
  return reportOwnOnly(ctx.access, 'purchases');
}

export function createPurchasesReport(reader: PurchasesReader = postgresPurchasesReader): LibraryReport<PurchasesFilters, PurchasesReportRow> {
  async function readTotals(ctx: ReportRunContext, base: Omit<PurchasesReaderQuery, 'groupBy'>): Promise<{ totals: Totals; ledgerNetCents: number }> {
    const query: PurchasesReaderQuery = { ...base, groupBy: 'total' };
    const [orders, entries, returns, openLines, ledgerNetCents] = [
      await reader.orders(ctx.tx, query),
      await reader.entries(ctx.tx, query),
      await reader.returns(ctx.tx, query),
      await reader.openLines(ctx.tx, query),
      await reader.ledgerNet(ctx.tx, query),
    ];
    const entradasCents = sumOf(entries.map((fact) => fact.cents));
    const devolvidoCents = sumOf(returns.map((fact) => fact.cents));
    return {
      totals: {
        pedidosEmitidos: orders.reduce((sum, fact) => sum + fact.ordersIssued, 0),
        valorPedidoCents: sumOf(orders.map((fact) => fact.orderValueCents)),
        entradasCents,
        devolvidoCents,
        entradasLiquidasCents: assertSafeCents(entradasCents - devolvidoCents),
        emAbertoCents: sumOf(openLines.map(openAmountCents)),
      },
      ledgerNetCents,
    };
  }

  async function readRows(ctx: ReportRunContext, base: Omit<PurchasesReaderQuery, 'groupBy'>, grouping: PurchasesGrouping): Promise<PurchasesReportRow[]> {
    const groupBy: PurchasesGroupBy = grouping;
    const query: PurchasesReaderQuery = { ...base, groupBy };
    const orders = await reader.orders(ctx.tx, query);
    const entries = await reader.entries(ctx.tx, query);
    const returns = await reader.returns(ctx.tx, query);
    const openLines = grouping === 'mes' ? [] : await reader.openLines(ctx.tx, query);

    const byKey = new Map<string, Totals>();
    const rowOf = (key: string): Totals => {
      let row = byKey.get(key);
      if (!row) {
        row = emptyTotals();
        byKey.set(key, row);
      }
      return row;
    };
    for (const fact of orders) {
      const row = rowOf(fact.key);
      row.pedidosEmitidos += fact.ordersIssued;
      row.valorPedidoCents = assertSafeCents(row.valorPedidoCents + fact.orderValueCents);
    }
    for (const fact of entries) {
      const row = rowOf(fact.key);
      row.entradasCents = assertSafeCents(row.entradasCents + fact.cents);
    }
    for (const fact of returns) {
      const row = rowOf(fact.key);
      row.devolvidoCents = assertSafeCents(row.devolvidoCents + fact.cents);
    }
    for (const line of openLines) {
      const open = openAmountCents(line);
      // Linha já toda entregue não cria grupo sozinha (o grupo nasce de pedido, entrada ou devolução no período).
      if (open === 0 && !byKey.has(line.key)) continue;
      const row = rowOf(line.key);
      row.emAbertoCents = assertSafeCents(row.emAbertoCents + open);
    }

    const keys = [...byKey.keys()];
    const labels = grouping === 'mes' ? new Map<string, string>() : await reader.labels(ctx.tx, query, keys);
    const rows: PurchasesReportRow[] = keys.map((key) => {
      const totals = byKey.get(key)!;
      return {
        chave: key,
        rotulo: grouping === 'mes' ? monthLabel(key) : (labels.get(key) ?? 'Sem nome'),
        pedidosEmitidos: totals.pedidosEmitidos,
        valorPedidoCents: totals.valorPedidoCents,
        entradasCents: totals.entradasCents,
        devolvidoCents: totals.devolvidoCents,
        entradasLiquidasCents: assertSafeCents(totals.entradasCents - totals.devolvidoCents),
        emAbertoCents: grouping === 'mes' ? null : totals.emAbertoCents,
      };
    });
    // Ordem total e estável: mês pela chave; fornecedor e produto pelo rótulo, desempate pela chave (o id).
    rows.sort((left, right) => {
      if (grouping !== 'mes') {
        const byLabel = left.rotulo.localeCompare(right.rotulo, 'pt-BR');
        if (byLabel !== 0) return byLabel;
      }
      return left.chave < right.chave ? -1 : left.chave > right.chave ? 1 : 0;
    });
    return rows;
  }

  return {
    key: PURCHASES_REPORT_KEY,
    title: PURCHASES_REPORT_TITLE,
    module: PURCHASES_REPORT_MODULE,
    access(actorId, access) {
      return decideAccess(actorId, access, { resource: 'purchases', action: 'view' });
    },
    filters: purchasesFiltersSchema,
    async run(ctx: ReportRunContext, filters: PurchasesFilters): Promise<ReportResult<PurchasesReportRow>> {
      // Período já resolvido pelo motor (no fuso da empresa); a visão por fornecedor ou produto agrupa em memória e fica
      // limitada a 366 dias mesmo com `granularity=mes` (só a visão por mês chega a 24 meses).
      const period: Period = filters.period;
      if (filters.agruparPor !== 'mes') assertPeriodLimit(period, 'dia');

      const ownOnly = ownOnlyFor(ctx);
      const baseFor = (target: Period): Omit<PurchasesReaderQuery, 'groupBy'> => ({
        tenantId: ctx.tenantId,
        companyId: ctx.companyId,
        timeZone: ctx.timeZone,
        start: zonedInstant(target.from, 0, ctx.timeZone),
        end: zonedInstant(nextDate(target.to), 0, ctx.timeZone),
        supplierIds: [...filters.fornecedorIds],
        productIds: [...filters.produtoIds],
        locationIds: [...filters.depositoIds],
        // Unidade: `null` só para o dono; para os demais, SEMPRE lista (vazia = só registros sem unidade).
        businessUnitIds: ctx.businessUnitIds === null ? null : [...ctx.businessUnitIds],
        ownerId: ownOnly ? ctx.actorId : null,
      });

      const current = baseFor(period);
      const { totals, ledgerNetCents } = await readTotals(ctx, current);
      const allRows = await readRows(ctx, current, filters.agruparPor);
      const offset = (filters.page - 1) * filters.pageSize;
      const rows = allRows.slice(offset, offset + filters.pageSize);

      const reconciliation: ReconciliationLine[] = [{
        label: RECONCILIATION_LABEL,
        reportCents: totals.entradasLiquidasCents,
        sourceCents: ledgerNetCents,
        differenceCents: assertSafeCents(totals.entradasLiquidasCents - ledgerNetCents),
        source: RECONCILIATION_SOURCE,
      }];

      const unitRestricted = ctx.businessUnitIds !== null;
      const limitations = [...BASE_LIMITATIONS, ...(unitRestricted ? [UNIT_LIMITATION] : []), ...(ownOnly ? [OWN_ONLY_LIMITATION] : [])];

      // Comparação de períodos: o motor (`runReport` → `withComparison`); aqui o envelope sai sem ela.
      return buildReportResult(ctx, {
        reportKey: PURCHASES_REPORT_KEY,
        title: PURCHASES_REPORT_TITLE,
        period,
        columns: COLUMNS.map((column) => ({ ...column })),
        rows,
        page: { page: filters.page, pageSize: filters.pageSize, total: allRows.length },
        totals: { ...totals },
        reconciliation,
        metrics: [...METRIC_KEYS],
        partial: unitRestricted || ownOnly,
        restricted: [],
        limitations,
      });
    },
  };
}

/** O relatório de compras da biblioteca, com o leitor do Postgres (linha da junção em `reports/library/index.ts`). */
export const purchasesReport = createPurchasesReport();
