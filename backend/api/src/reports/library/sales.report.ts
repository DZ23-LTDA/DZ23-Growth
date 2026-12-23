import { z } from 'zod';

import { assertSafeCents } from '../../../../shared/src/money.js';
import { assertPeriodLimit } from '../../../../shared/src/report-period.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { PosSalesReportService, buildPosSalesReportBody } from '../../pos/reports/index.js';
import { SalesReportService, divideCentsNbr5891 } from '../../sales-reports/index.js';
import { salesListScope } from '../../sales/sales-access.js';
import { METRIC_CATALOG } from '../catalog/index.js';
import { SALES_METRICS } from '../catalog/metrics/vendas.metrics.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportOwnOnly } from '../engine/index.js';
import { postgresSalesChannelReader } from './sales-channel.reader.js';

import type { PosReportSaleRow, PosSalesReport, PosSalesReportReadResult, PosSalesReportReader } from '../../pos/reports/index.js';
import type { SalesReport, SalesReportGroupBy, SalesReportViewer } from '../../sales-reports/index.js';
import type { MetricLookup } from '../engine/index.js';
import type { LibraryReport, ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';
import type { SalesChannelReader, SalesOriginMode } from './sales-channel.reader.js';

/*
 * F6-C5 (REQ-F6-003, REQ-F6-034, REQ-F6-048; ADR-0009 §2.3 e §2.5): VENDAS CONSOLIDADAS POR CANAL, sem contar duas vezes a
 * venda do PDV.
 *
 * Fonte única (plano, decisão 1): o relatório NÃO recalcula as regras de venda — chama os serviços que já existem:
 *   - canal Vendas = `SalesReportService` (F2-C8: só venda confirmada, pela data de emissão; líquido = total da venda) sobre
 *     a base SEM os espelhos do PDV (`salesBaseExcludingMirrors`);
 *   - canal PDV = `PosSalesReportService` (F5-R1: vendas concluídas do caixa pelo dia no fuso da empresa; canceladas fora) — a
 *     venda do PDV conta aqui, UMA vez; o espelho dela em Vendas (origem `pdv`) fica fora do canal Vendas.
 * Os dois serviços leem pelas portas que já recebem, implementadas sobre o `tx` da execução (`sales-channel.reader.ts`):
 * uma conexão, um retrato READ ONLY REPEATABLE READ. As rotas antigas (`/api/sales/reports/summary` e
 * `/api/pos/v2/reports/sales`) continuam iguais.
 *
 * Acesso = o da fonte: `sales.view` (com "só os seus" = só as vendas do dono, como na F2). O canal PDV exige também
 * `pos.view` (com "só os seus" = turnos que a pessoa abriu, como na F5-R1); sem ele o canal sai `restricted` e o total é
 * só do canal Vendas (`partial`). Unidade: vendas de Vendas não têm unidade (empresa inteira, limitação escrita); o caixa
 * usa as unidades de quem vê (dono: todas as da empresa; demais: SEMPRE a lista, vazia = só sem unidade).
 *
 * Conferência (nunca escondida):
 *   1. Faturamento consolidado × relatório de vendas da F2 (que conta o espelho do PDV) — só com a visão completa; o espelho de
 *      venda antiga datado noutro fuso é comparado no dia do caixa (`posMirrorShiftCents`), para não acusar diferença que não existe;
 *   2. Canal PDV (Σ venda a venda) × relatório do caixa (F5-R1);
 *   3. Canal Vendas × relatório da F2 menos as vendas do PDV espelhadas (prova de que nenhum espelho entrou no canal Vendas).
 * Só lê: nenhuma escrita, nenhum serviço de escrita, nenhuma segunda conexão.
 */

export const SALES_REPORT_KEY = 'vendas';
export const SALES_REPORT_TITLE = 'Vendas por canal';
/** Vendas é do núcleo (`crm`, sempre ligado): o relatório aparece para todo ramo que vende (DEC-63). */
export const SALES_REPORT_MODULE = 'crm';

const CHANNELS = ['todos', 'vendas', 'pdv'] as const;
const GROUPINGS = ['canal', 'dia', 'mes', 'vendedor', 'cliente', 'item'] as const;
export type SalesChannelFilter = (typeof CHANNELS)[number];
export type SalesConsolidatedGrouping = (typeof GROUPINGS)[number];
export type SalesRowChannel = 'vendas' | 'pdv' | 'todos';

export const salesFiltersSchema = reportFiltersSchema({
  canal: z.enum(CHANNELS, { error: 'Canal: escolha todos, vendas ou pdv.' }).default('todos'),
  agruparPor: z.enum(GROUPINGS, { error: 'Agrupar por: escolha canal, dia, mês, vendedor, cliente ou item.' }).default('canal'),
});
export type SalesConsolidatedFilters = z.output<typeof salesFiltersSchema>;

export interface SalesConsolidatedRow {
  /** Canal, dia (AAAA-MM-DD), mês (AAAA-MM) ou `<canal>:<id>` (vendedor, cliente, item). */
  chave: string;
  rotulo: string;
  /** De que canal vem a linha (`todos` = as duas fontes somadas no mesmo dia ou mês). */
  canal: SalesRowChannel;
  vendas: number;
  faturamentoCents: number;
}

const COLUMNS: readonly ReportColumn[] = Object.freeze([
  { key: 'rotulo', label: 'Canal, dia, mês, vendedor, cliente ou item', kind: 'texto' },
  { key: 'canal', label: 'Canal', kind: 'texto' },
  { key: 'vendas', label: 'Quantidade de vendas', kind: 'inteiro', metricKey: 'vendas_quantidade' },
  { key: 'faturamentoCents', label: 'Faturamento', kind: 'centavos', metricKey: 'faturamento' },
] satisfies ReportColumn[]);

const METRIC_KEYS: readonly string[] = SALES_METRICS.map((metric) => metric.key);

const CHANNEL_LABEL: Readonly<Record<'vendas' | 'pdv', string>> = Object.freeze({ vendas: 'Vendas', pdv: 'PDV (caixa)' });
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const NO_SELLER = 'Sem vendedor';
const NO_CLIENT = 'Sem cliente informado';

const BASE_LIMITATIONS: readonly string[] = Object.freeze([
  'Faturamento = vendas confirmadas pela data de emissão (não é receita da DRE nem dinheiro recebido).',
  'A venda do PDV também aparece em Vendas (origem pdv): aqui ela conta uma vez, no canal PDV; o canal Vendas exclui esses espelhos.',
  'Canal PDV pelo dia da venda no fuso da empresa (regra do relatório do caixa); canal Vendas pela data de emissão.',
  'Vendas de Vendas não têm unidade de negócio (somam a empresa inteira).',
  'Por vendedor, cliente e item, as linhas de cada canal vêm separadas (Vendas usa o cadastro de vendedores; o caixa, quem abriu o turno).',
  'Por item, o canal Vendas mostra o valor dos itens líquido de desconto, sem frete nem outros custos (regra da F2); o total do canal inclui frete.',
  'Relatório da empresa ativa; outras empresas do grupo ficam de fora.',
]);
const POS_RESTRICTED_LIMITATION = 'Parcial pelo seu acesso: sem acesso ao caixa (PDV), o canal PDV não aparece e o total é só do canal Vendas.';
const SALES_OWN_LIMITATION = 'Parcial pelo seu acesso: no canal Vendas, só as vendas de que você é dono ("só os seus" de vendas).';
const POS_OWN_LIMITATION = 'Parcial pelo seu acesso: no canal PDV, só as vendas dos turnos que você abriu ("só os seus" do caixa).';
const POS_UNIT_LIMITATION = 'Parcial pelo seu acesso: no canal PDV, só as vendas sem unidade de negócio e as das unidades que você vê.';
const NO_CONSOLIDATED_CHECK = 'A conferência do consolidado com o relatório de vendas da F2 só aparece com a visão completa (sem "só os seus" e com todas as unidades).';

export interface SalesReportOptions {
  reader?: SalesChannelReader;
  /** Catálogo para o envelope (padrão: o catálogo real com as métricas de vendas, antes e depois da junção). */
  metricLookup?: MetricLookup;
}

/** O que o caixa leu, para agrupar venda a venda com as mesmas regras do serviço da F5-R1; o dia é o gravado na venda. */
function capturing(reader: PosSalesReportReader, timeZone: string): PosSalesReportReader & { last: Extract<PosSalesReportReadResult, { kind: 'ok' }> | null } {
  const wrapper = {
    last: null as Extract<PosSalesReportReadResult, { kind: 'ok' }> | null,
    businessTimeZone: async () => timeZone,
    async read(...args: Parameters<PosSalesReportReader['read']>): Promise<PosSalesReportReadResult> {
      const result = await reader.read(...args);
      wrapper.last = result.kind === 'ok' ? result : null;
      return result;
    },
  };
  return wrapper;
}

function monthLabel(month: string): string {
  const [year, number] = month.split('-');
  return `${MONTHS[Number(number) - 1] ?? number} de ${year}`;
}

function dayLabel(date: string): string {
  const [year, month, day] = date.split('-');
  return `${day}/${month}/${year}`;
}

/** Agrupamento pedido ao serviço da F2 (na visão por canal, o mais barato: por mês, que não lê nomes). */
function salesGroupOf(grouping: SalesConsolidatedGrouping): SalesReportGroupBy {
  return grouping === 'canal' ? 'mes' : grouping;
}

const add = (left: number, right: number): number => assertSafeCents(left + right);

type PosSaleFacts = { sale: PosReportSaleRow; totalCents: number; products: Array<{ productId: string; name: string; totalCents: number }> };

/** Linhas por venda, na ordem em que vieram do leitor. */
function groupBySale<Row extends { saleId: string }>(rows: readonly Row[]): Map<string, Row[]> {
  const bySale = new Map<string, Row[]>();
  for (const row of rows) {
    const saleId = row.saleId;
    const list = bySale.get(saleId);
    if (list) list.push(row);
    else bySale.set(saleId, [row]);
  }
  return bySale;
}

/** Cada venda VÁLIDA do caixa pelo próprio `buildPosSalesReportBody` (F5-R1): total e produtos com o desconto rateado. */
function posSaleFacts(rows: Extract<PosSalesReportReadResult, { kind: 'ok' }>): PosSaleFacts[] {
  // FIX-F6-W3: itens e pagamentos agrupados por venda UMA vez (antes, cada venda filtrava as listas inteiras: N × M).
  const itemsBySale = groupBySale(rows.items);
  const paymentsBySale = groupBySale(rows.payments);
  const facts: PosSaleFacts[] = [];
  for (const sale of rows.sales) {
    if (sale.status !== 'concluida') continue;
    const items = itemsBySale.get(sale.id) ?? [];
    const payments = paymentsBySale.get(sale.id) ?? [];
    const body = buildPosSalesReportBody({ sales: [sale], items, payments });
    // Uma venda com mais produtos diferentes do que a lista do caixa traz não pode ser aberta por produto sem perder linha.
    if (body.byProduct.count > body.byProduct.items.length) throw new Error('REPORT_SALES_POS_SALE_TOO_MANY_PRODUCTS');
    facts.push({ sale, totalCents: body.totals.totalCents, products: body.byProduct.items.map((product) => ({ productId: product.productId, name: product.name, totalCents: product.totalCents })) });
  }
  return facts;
}

type Bucket = { chave: string; rotulo: string; canal: SalesRowChannel; vendas: number; faturamentoCents: number };

function sortRows(rows: Bucket[], grouping: SalesConsolidatedGrouping): Bucket[] {
  if (grouping === 'canal') return rows;
  if (grouping === 'dia' || grouping === 'mes') return rows.sort((left, right) => (left.chave < right.chave ? -1 : left.chave > right.chave ? 1 : 0));
  return rows.sort((left, right) => right.faturamentoCents - left.faturamentoCents
    || left.rotulo.localeCompare(right.rotulo, 'pt-BR')
    || (left.chave < right.chave ? -1 : left.chave > right.chave ? 1 : 0));
}

export function createSalesReport(options: SalesReportOptions = {}): LibraryReport<SalesConsolidatedFilters, SalesConsolidatedRow> {
  const reader = options.reader ?? postgresSalesChannelReader;
  const lookup = options.metricLookup ?? metricLookupOf([...METRIC_CATALOG, ...SALES_METRICS]);

  return {
    key: SALES_REPORT_KEY,
    title: SALES_REPORT_TITLE,
    module: SALES_REPORT_MODULE,
    access(actorId, access) {
      return decideAccess(actorId, access, { resource: 'sales', action: 'view' });
    },
    filters: salesFiltersSchema,
    async run(ctx: ReportRunContext, filters: SalesConsolidatedFilters): Promise<ReportResult<SalesConsolidatedRow>> {
      // Período resolvido pelo motor no fuso da empresa; os dois serviços leem até 366 dias.
      const period = filters.period;
      assertPeriodLimit(period, 'dia');
      const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
      const now = () => new Date(ctx.generatedAt);

      const salesScope = salesListScope(ctx.actorId, ctx.access);
      const salesVisible = salesScope.mode !== 'denied';
      const salesOwn = salesScope.mode === 'own';
      const posVisible = decideAccess(ctx.actorId, ctx.access, { resource: 'pos', action: 'view' }).allowed;
      // "Só os seus" do caixa pelas concessões (`reportOwnOnly` do motor, achado #17 da TRIAGEM-W2), sem registro vazio.
      const posOwnOnly = posVisible && reportOwnOnly(ctx.access, 'pos');
      const wantSales = filters.canal !== 'pdv';
      const wantPos = filters.canal !== 'vendas';
      const grouping = filters.agruparPor;

      // Canal Vendas (F2) sem os espelhos do PDV; e, para a conferência, a F2 inteira e só os espelhos.
      const salesViewer: SalesReportViewer = { ...(salesOwn ? { ownerIds: [ctx.actorId] } : {}), canSeeReceivables: false };
      const salesQuery = (groupBy: SalesReportGroupBy) => ({ from: period.from, to: period.to, groupBy, kind: 'venda' as const });
      const salesService = (mode: SalesOriginMode) => new SalesReportService({ ...reader.salesReaders(ctx.tx, mode), now });
      let sales: SalesReport | null = null;
      let salesAll: SalesReport | null = null;
      let salesMirrors: SalesReport | null = null;
      if (wantSales && salesVisible) {
        sales = await salesService('sem_pdv').summary(scope, salesQuery(salesGroupOf(grouping)), salesViewer);
        salesAll = await salesService('todas').summary(scope, salesQuery('mes'), salesViewer);
        salesMirrors = await salesService('so_pdv').summary(scope, salesQuery('mes'), salesViewer);
      }

      // Canal PDV (F5-R1), com as unidades de quem vê (dono: todas as da empresa; demais: a lista, vazia = só sem unidade).
      const companyUnits = await reader.companyUnitIds(ctx.tx, scope);
      const posUnits = ctx.businessUnitIds === null ? companyUnits : [...ctx.businessUnitIds];
      const posUnitsComplete = companyUnits.every((unit) => posUnits.includes(unit));
      let pos: PosSalesReport | null = null;
      let posFacts: PosSaleFacts[] = [];
      if (wantPos && posVisible) {
        const captured = capturing(reader.posReader(ctx.tx), ctx.timeZone);
        pos = await new PosSalesReportService({ reader: captured, now })
          .report({ ...scope, businessUnitIds: posUnits }, { from: period.from, to: period.to }, { actorId: ctx.actorId, ownOnly: posOwnOnly });
        posFacts = captured.last ? posSaleFacts(captured.last) : [];
      }

      // Linhas.
      const buckets = new Map<string, Bucket>();
      const bucket = (chave: string, rotulo: string, canal: SalesRowChannel, vendas: number, cents: number) => {
        const current = buckets.get(chave);
        if (current) {
          current.vendas += vendas;
          current.faturamentoCents = add(current.faturamentoCents, cents);
          if (current.canal !== canal) current.canal = 'todos';
          return;
        }
        buckets.set(chave, { chave, rotulo, canal, vendas, faturamentoCents: assertSafeCents(cents) });
      };
      if (grouping === 'canal') {
        if (sales) bucket('vendas', CHANNEL_LABEL.vendas, 'vendas', sales.totals.count, sales.totals.netCents);
        if (pos) bucket('pdv', CHANNEL_LABEL.pdv, 'pdv', pos.totals.salesCount, pos.totals.totalCents);
      } else if (grouping === 'dia' || grouping === 'mes') {
        for (const group of sales?.groups ?? []) bucket(group.key, group.label, 'vendas', group.count, group.netCents);
        for (const fact of posFacts) {
          const day = fact.sale.businessDate;
          const key = grouping === 'dia' ? day : day.slice(0, 7);
          bucket(key, grouping === 'dia' ? dayLabel(key) : monthLabel(key), 'pdv', 1, fact.totalCents);
        }
      } else {
        for (const group of sales?.groups ?? []) bucket(`vendas:${group.key}`, group.label, 'vendas', group.count, group.netCents);
        if (pos && grouping === 'vendedor') {
          for (const seller of pos.bySeller) bucket(`pdv:${seller.sellerId ?? 'sem-vendedor'}`, seller.sellerId ? seller.sellerName : NO_SELLER, 'pdv', seller.salesCount, seller.totalCents);
        } else if (pos && grouping === 'cliente') {
          const names = reader.salesReaders(ctx.tx, 'todas').parties;
          // FIX-F6-W3: o nome de cada cliente é lido uma vez (antes, uma consulta por venda do caixa).
          const labels = new Map<string, string>();
          for (const fact of posFacts) {
            const clientId = fact.sale.clientId;
            if (clientId && !labels.has(clientId)) labels.set(clientId, (await names.get(scope, clientId))?.name ?? 'Cliente do caixa sem cadastro');
            const label = clientId ? labels.get(clientId) ?? 'Cliente do caixa sem cadastro' : NO_CLIENT;
            bucket(`pdv:${clientId ?? 'sem-cliente'}`, label, 'pdv', 1, fact.totalCents);
          }
        } else if (pos && grouping === 'item') {
          for (const fact of posFacts) {
            for (const product of fact.products) bucket(`pdv:${product.productId}`, product.name, 'pdv', 1, product.totalCents);
          }
        }
      }
      const allRows = sortRows([...buckets.values()], grouping);
      const offset = (filters.page - 1) * filters.pageSize;
      const rows: SalesConsolidatedRow[] = allRows.slice(offset, offset + filters.pageSize).map((row) => ({ ...row }));

      // Totais (canal não pedido ou restrito: `null`, nunca 0 inventado).
      const salesCents = sales ? sales.totals.netCents : null;
      const salesCount = sales ? sales.totals.count : null;
      const posCents = pos ? pos.totals.totalCents : null;
      const posCount = pos ? pos.totals.salesCount : null;
      const anyChannel = sales !== null || pos !== null;
      const totalCents = anyChannel ? add(salesCents ?? 0, posCents ?? 0) : null;
      const totalCount = anyChannel ? (salesCount ?? 0) + (posCount ?? 0) : null;
      const ticket = totalCents !== null && totalCount !== null && totalCount > 0 ? divideCentsNbr5891(totalCents, totalCount) : null;

      // Conferência.
      const reconciliation: ReconciliationLine[] = [];
      const fullView = !salesOwn && !posOwnOnly && posUnitsComplete;
      if (sales && pos && salesAll && fullView && totalCents !== null) {
        const sourceCents = add(salesAll.totals.netCents, await reader.posMirrorShiftCents(ctx.tx, scope, { from: period.from, to: period.to }));
        reconciliation.push({
          label: 'Faturamento consolidado × relatório de vendas (F2, com as vendas do PDV espelhadas em Vendas)',
          reportCents: totalCents,
          sourceCents,
          differenceCents: assertSafeCents(totalCents - sourceCents),
          source: 'Relatório de vendas da F2 (SalesReportService): vendas confirmadas de Vendas, de todas as origens, no período; o espelho da venda do caixa conta no dia gravado na venda do caixa',
        });
      }
      if (pos) {
        const byRow = posFacts.reduce((sum, fact) => add(sum, fact.totalCents), 0);
        reconciliation.push({
          label: 'Canal PDV (venda a venda) × relatório do caixa (F5-R1)',
          reportCents: byRow,
          sourceCents: pos.totals.totalCents,
          differenceCents: assertSafeCents(byRow - pos.totals.totalCents),
          source: 'Relatório de vendas do caixa (PosSalesReportService): vendas concluídas do PDV no período',
        });
      }
      if (sales && salesAll && salesMirrors) {
        const source = assertSafeCents(salesAll.totals.netCents - salesMirrors.totals.netCents);
        reconciliation.push({
          label: 'Canal Vendas × relatório de vendas (F2) menos as vendas do PDV espelhadas',
          reportCents: sales.totals.netCents,
          sourceCents: source,
          differenceCents: assertSafeCents(sales.totals.netCents - source),
          source: 'Relatório de vendas da F2 (todas as origens) − vendas de origem pdv, no período',
        });
      }

      const posRestricted = wantPos && !posVisible;
      const posUnitCut = pos !== null && ctx.businessUnitIds !== null && !posUnitsComplete;
      const limitations = [
        ...BASE_LIMITATIONS,
        ...(posRestricted ? [POS_RESTRICTED_LIMITATION] : []),
        ...(sales && salesOwn ? [SALES_OWN_LIMITATION] : []),
        ...(pos && posOwnOnly ? [POS_OWN_LIMITATION] : []),
        ...(posUnitCut ? [POS_UNIT_LIMITATION] : []),
        ...(sales && pos && !fullView ? [NO_CONSOLIDATED_CHECK] : []),
      ];

      return buildReportResult(ctx, {
        reportKey: SALES_REPORT_KEY,
        title: SALES_REPORT_TITLE,
        period,
        columns: COLUMNS.map((column) => ({ ...column })),
        rows,
        page: { page: filters.page, pageSize: filters.pageSize, total: allRows.length },
        totals: {
          faturamentoCents: totalCents,
          vendas: totalCount,
          ticketMedioCents: ticket,
          faturamentoVendasCents: salesCents,
          vendasVendas: salesCount,
          faturamentoPdvCents: posCents,
          vendasPdv: posCount,
        },
        reconciliation,
        metrics: [...METRIC_KEYS],
        partial: (sales !== null && salesOwn) || (pos !== null && posOwnOnly) || posRestricted || posUnitCut,
        restricted: posRestricted ? ['canal_pdv'] : [],
        limitations,
      }, lookup);
    },
  };
}

/** O relatório de vendas por canal da biblioteca (linha da junção em `reports/library/index.ts`). */
export const salesReport = createSalesReport();
