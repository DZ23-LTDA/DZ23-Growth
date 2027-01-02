import { z } from 'zod';

import { OFFLINE_NOTE } from '../../../../shared/src/report-metric-texts.js';
import { assertSafeCents, formatBRL } from '../../../../shared/src/money.js';
import { assertPeriodLimit } from '../../../../shared/src/report-period.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { divideCentsNbr5891 } from '../../sales-reports/index.js';
import { salesListScope } from '../../sales/sales-access.js';
import { METRIC_CATALOG } from '../catalog/index.js';
import { SALES_METRICS } from '../catalog/metrics/vendas.metrics.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportOwnOnly } from '../engine/index.js';
import { periodKeyLabel } from './sales-channel.aggregates.js';
import { postgresSalesChannelReader } from './sales-channel.reader.js';
import { serviceSalesAggregates } from './sales-channel.services.js';

import type { MetricLookup } from '../engine/index.js';
import type { LibraryReport, ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';
import type { PosChannelFacts, SalesChannelFacts } from './sales-channel.aggregates.js';
import type { PosQuoteMonth, SalesChannelReader } from './sales-channel.reader.js';
import type { SalesReturnsFacts } from './sales-returns.reader.js';

/*
 * F6-C5 (REQ-F6-003, REQ-F6-034, REQ-F6-048; ADR-0009 §2.3 e §2.5): VENDAS CONSOLIDADAS POR CANAL, sem contar duas vezes a
 * venda do PDV.
 *
 * Somas (FIX-REV-A, achado A2): feitas no BANCO (`sales-channel.aggregates.ts`), com as regras dos serviços que já existem, provadas iguais
 * centavo a centavo por `f6-vendas-equivalencia.integration.test.ts`:
 *   - canal Vendas = relatório da F2-C8 (só venda confirmada, pela data de emissão; líquido de desconto = total da venda), SEM os espelhos do PDV;
 *   - canal PDV = relatório do caixa da F5-R1 (vendas concluídas pelo dia gravado na venda; canceladas fora) — a venda do PDV conta aqui, UMA
 *     vez; o espelho dela em Vendas (origem `pdv`) fica fora do canal Vendas.
 * Tudo no `tx` da execução: uma conexão, um retrato READ ONLY REPEATABLE READ. As rotas antigas (`/api/sales/reports/summary` e
 * `/api/pos/v2/reports/sales`) continuam iguais.
 *
 * Devoluções (FIX-REV-A, achado M3; R-F6-61; `sales-returns.reader.ts`): faturamento (bruto), devoluções pelo dia em que a nota de devolução
 * foi lançada (a base da DRE) e faturamento líquido; o ticket médio usa o líquido.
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
 *   4. Devoluções no financeiro × notas de devolução do período.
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
  /** Bruto: antes das devoluções. */
  faturamentoCents: number;
  /** `null` por item: a devolução não guarda o valor de cada item. */
  devolucoesCents: number | null;
  faturamentoLiquidoCents: number | null;
}

const COLUMNS: readonly ReportColumn[] = Object.freeze([
  { key: 'rotulo', label: 'Canal, dia, mês, vendedor, cliente ou item', kind: 'texto' },
  { key: 'canal', label: 'Canal', kind: 'texto' },
  { key: 'vendas', label: 'Quantidade de vendas', kind: 'inteiro', metricKey: 'vendas_quantidade' },
  { key: 'faturamentoCents', label: 'Faturamento', kind: 'centavos', metricKey: 'faturamento' },
  { key: 'devolucoesCents', label: 'Devoluções de vendas', kind: 'centavos', metricKey: 'devolucoes_vendas' },
  { key: 'faturamentoLiquidoCents', label: 'Faturamento líquido de devoluções', kind: 'centavos', metricKey: 'faturamento_liquido_devolucoes' },
] satisfies ReportColumn[]);

const METRIC_KEYS: readonly string[] = SALES_METRICS.map((metric) => metric.key);

const CHANNEL_LABEL: Readonly<Record<'vendas' | 'pdv', string>> = Object.freeze({ vendas: 'Vendas', pdv: 'PDV (caixa)' });

const BASE_LIMITATIONS: readonly string[] = Object.freeze([
  'Faturamento = vendas confirmadas pela data de emissão (não é receita da DRE nem dinheiro recebido).',
  'CBS, IBS, IPI e ICMS-ST cobrados do cliente ficam fora do faturamento, dentro ou por fora do preço: a empresa só repassa. O total cobrado mostra o valor com eles. Venda sem essa separação fica pelo total.',
  'Os outros impostos da venda e a taxa do cartão não são descontados: este valor não é o que sobra para a empresa.',
  'A venda do PDV também aparece em Vendas: aqui ela conta uma vez, no canal PDV; o canal Vendas exclui esses espelhos.',
  'Canal PDV pelo dia da venda no fuso da empresa (regra do relatório do caixa); canal Vendas pela data de emissão.',
  OFFLINE_NOTE,
  'Vendas de Vendas não têm unidade de negócio (somam a empresa inteira).',
  'Por vendedor, cliente e item, as linhas de cada canal vêm separadas (Vendas usa o cadastro de vendedores; o caixa, quem abriu o turno).',
  'Por item, o canal Vendas mostra o valor dos itens líquido de desconto, sem frete nem outros custos (a regra do relatório de vendas); o total do canal inclui frete.',
  'Faturamento é bruto; faturamento líquido = faturamento − devoluções. O ticket médio usa o líquido.',
  'Devolução conta no dia em que a nota de devolução foi lançada no financeiro (a mesma base da DRE por competência), mesmo quando a venda é de outro período; por isso uma linha pode ter só devolução.',
  'Só entra a devolução feita por nota de devolução de uma venda registrada aqui. Dinheiro devolvido sem nota, ou nota avulsa sem venda, não aparece.',
  'Venda cancelada e estorno do caixa já ficam fora do faturamento: não são descontados de novo como devolução.',
  'Nota de devolução cancelada deixa de descontar a partir do dia do cancelamento, pelo que foi desfeito no financeiro: o mês da devolução não muda. O que o cliente já tinha usado do crédito continua descontado e aparece nas pendências do financeiro.',
  'Relatório da empresa ativa; outras empresas do grupo ficam de fora.',
]);
export const RETURNS_CHECK_LABEL = 'Devoluções lançadas no financeiro × notas de devolução do período';
const ITEM_RETURNS_LIMITATION = 'Por item, as devoluções aparecem só no total: a devolução não é lançada com o valor de cada item.';
const POS_RESTRICTED_LIMITATION = 'Parcial pelo seu acesso: sem acesso ao caixa (PDV), o canal PDV não aparece e o total é só do canal Vendas.';
const SALES_OWN_LIMITATION = 'Parcial pelo seu acesso: no canal Vendas, só as vendas de que você é dono ("só os seus" de vendas).';
const POS_OWN_LIMITATION = 'Parcial pelo seu acesso: no canal PDV, só as vendas dos turnos que você abriu ("só os seus" do caixa).';
const POS_UNIT_LIMITATION = 'Parcial pelo seu acesso: no canal PDV, só as vendas sem unidade de negócio e as das unidades que você vê.';
const NO_CONSOLIDATED_CHECK = 'A conferência do consolidado com o relatório de vendas só aparece com a visão completa (sem "só os seus" e com todas as unidades).';

/** Só nos meses em que o número mudou: quem baixou o relatório antes vai comparar. */
export const posQuotesNotice = (months: readonly PosQuoteMonth[]): string => 'Vendas antigas nascidas de orçamento do caixa agora contam no canal Vendas. O faturamento passou a incluir '
  + `${months.map(({ month, count, cents }) => `${formatBRL(cents)} em ${periodKeyLabel(month)} (${count} ${count === 1 ? 'venda' : 'vendas'})`).join('; ')}. `
  + 'Ele pode aparecer maior do que em relatórios já baixados.';

export interface SalesReportOptions {
  reader?: SalesChannelReader;
  /** Catálogo para o envelope (padrão: o catálogo real com as métricas de vendas, antes e depois da junção). */
  metricLookup?: MetricLookup;
}

const add = (left: number, right: number): number => assertSafeCents(left + right);

type Bucket = { chave: string; rotulo: string; canal: SalesRowChannel; vendas: number; faturamentoCents: number; devolucoesCents: number };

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
      // Período resolvido pelo motor no fuso da empresa.
      const period = filters.period;
      assertPeriodLimit(period, 'dia');
      const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
      const aggregates = reader.aggregates?.(ctx.tx) ?? serviceSalesAggregates(reader, ctx.tx, { timeZone: ctx.timeZone, now: () => new Date(ctx.generatedAt) });

      const salesScope = salesListScope(ctx.actorId, ctx.access);
      const salesVisible = salesScope.mode !== 'denied';
      const salesOwn = salesScope.mode === 'own';
      const posVisible = decideAccess(ctx.actorId, ctx.access, { resource: 'pos', action: 'view' }).allowed;
      // "Só os seus" do caixa pelas concessões (`reportOwnOnly` do motor, achado #17 da TRIAGEM-W2), sem registro vazio.
      const posOwnOnly = posVisible && reportOwnOnly(ctx.access, 'pos');
      const wantSales = filters.canal !== 'pdv';
      const wantPos = filters.canal !== 'vendas';
      const grouping = filters.agruparPor;

      const query = { scope, period: { from: period.from, to: period.to }, grouping };
      const salesOwner = salesOwn ? ctx.actorId : null;
      const posOwner = posOwnOnly ? ctx.actorId : null;
      const sales: SalesChannelFacts | null = wantSales && salesVisible ? await aggregates.sales({ ...query, ownerId: salesOwner }) : null;

      // Canal PDV com as unidades de quem vê (dono: todas as da empresa; demais: a lista, vazia = só sem unidade).
      const companyUnits = await reader.companyUnitIds(ctx.tx, scope);
      const posUnits = ctx.businessUnitIds === null ? companyUnits : [...ctx.businessUnitIds];
      const posUnitsComplete = companyUnits.every((unit) => posUnits.includes(unit));
      const pos: PosChannelFacts | null = wantPos && posVisible ? await aggregates.pos({ ...query, ownerId: posOwner, businessUnitIds: posUnits }) : null;

      const returns: SalesReturnsFacts | null = (await reader.returns?.(ctx.tx, {
        ...query,
        sales: sales ? { ownerId: salesOwner } : null,
        pos: pos ? { ownerId: posOwner, businessUnitIds: posUnits, complete: ctx.businessUnitIds === null && !posOwnOnly } : null,
      })) ?? null;

      const posQuotes = sales ? await reader.fromPosQuotes?.(ctx.tx, scope, { from: period.from, to: period.to }, salesOwner) ?? [] : [];

      // Linhas.
      const buckets = new Map<string, Bucket>();
      const bucket = (chave: string, rotulo: string, canal: SalesRowChannel, vendas: number, cents: number, returnedCents = 0) => {
        const current = buckets.get(chave);
        if (current) {
          current.vendas += vendas;
          current.faturamentoCents = add(current.faturamentoCents, cents);
          current.devolucoesCents = add(current.devolucoesCents, returnedCents);
          if (current.canal !== canal) current.canal = 'todos';
          return;
        }
        buckets.set(chave, { chave, rotulo, canal, vendas, faturamentoCents: assertSafeCents(cents), devolucoesCents: assertSafeCents(returnedCents) });
      };
      if (grouping === 'canal') {
        if (sales) bucket('vendas', CHANNEL_LABEL.vendas, 'vendas', sales.count, sales.cents, returns?.salesCents);
        if (pos) bucket('pdv', CHANNEL_LABEL.pdv, 'pdv', pos.count, pos.cents, returns?.posCents);
      } else {
        const keyOf = (channel: 'vendas' | 'pdv', key: string) => (grouping === 'dia' || grouping === 'mes' ? key : `${channel}:${key}`);
        for (const group of sales?.groups ?? []) bucket(keyOf('vendas', group.key), group.label, 'vendas', group.count, group.cents);
        for (const group of pos?.groups ?? []) bucket(keyOf('pdv', group.key), group.label, 'pdv', group.count, group.cents);
        for (const group of returns?.groups ?? []) bucket(keyOf(group.channel, group.key), group.label, group.channel, 0, 0, group.cents);
      }
      const allRows = sortRows([...buckets.values()], grouping);
      const offset = (filters.page - 1) * filters.pageSize;
      const rows: SalesConsolidatedRow[] = allRows.slice(offset, offset + filters.pageSize).map((row) => ({
        ...row,
        devolucoesCents: grouping === 'item' ? null : row.devolucoesCents,
        faturamentoLiquidoCents: grouping === 'item' ? null : assertSafeCents(row.faturamentoCents - row.devolucoesCents),
      }));

      // Totais (canal não pedido ou restrito: `null`, nunca 0 inventado).
      const salesCents = sales ? sales.cents : null;
      const salesCount = sales ? sales.count : null;
      const posCents = pos ? pos.cents : null;
      const posCount = pos ? pos.count : null;
      const anyChannel = sales !== null || pos !== null;
      const totalCents = anyChannel ? add(salesCents ?? 0, posCents ?? 0) : null;
      const totalCount = anyChannel ? (salesCount ?? 0) + (posCount ?? 0) : null;
      const chargedCents = totalCents === null ? null : add(totalCents, add(sales?.taxesCents ?? 0, pos?.taxesCents ?? 0));
      const returnedCents = anyChannel ? add(returns?.salesCents ?? 0, returns?.posCents ?? 0) : null;
      const netCents = totalCents === null || returnedCents === null ? null : assertSafeCents(totalCents - returnedCents);
      const ticket = netCents !== null && totalCount !== null && totalCount > 0 ? divideCentsNbr5891(netCents, totalCount) : null;

      // Conferência.
      const reconciliation: ReconciliationLine[] = [];
      const fullView = !salesOwn && !posOwnOnly && posUnitsComplete;
      if (sales && pos && fullView && chargedCents !== null) {
        const sourceCents = add(sales.allCents, await reader.posMirrorShiftCents(ctx.tx, scope, { from: period.from, to: period.to }));
        reconciliation.push({
          label: 'Faturamento consolidado × relatório de vendas (com as vendas do PDV espelhadas em Vendas)',
          reportCents: chargedCents,
          sourceCents,
          differenceCents: assertSafeCents(chargedCents - sourceCents),
          source: 'Pelo total cobrado, com os impostos. Relatório de vendas: vendas confirmadas de Vendas, de todas as origens, no período; o espelho da venda do caixa conta no dia gravado na venda do caixa',
        });
      }
      if (pos) {
        reconciliation.push({
          label: 'Canal PDV (venda a venda) × relatório do caixa',
          reportCents: pos.groupedCents,
          sourceCents: pos.cents,
          differenceCents: assertSafeCents(pos.groupedCents - pos.cents),
          source: 'Relatório de vendas do caixa: vendas concluídas do PDV no período',
        });
      }
      if (sales) {
        const source = assertSafeCents(sales.allCents - sales.mirrorCents - (sales.taxesCents ?? 0));
        reconciliation.push({
          label: 'Canal Vendas × relatório de vendas menos as vendas do PDV espelhadas',
          reportCents: sales.cents,
          sourceCents: source,
          differenceCents: assertSafeCents(sales.cents - source),
          source: 'Relatório de vendas (todas as origens) − vendas do PDV espelhadas − impostos cobrados do cliente, no período',
        });
      }
      if (returns && returnedCents !== null) {
        reconciliation.push({
          label: RETURNS_CHECK_LABEL,
          reportCents: returnedCents,
          sourceCents: returns.notesCents,
          differenceCents: assertSafeCents(returnedCents - returns.notesCents),
          source: 'Notas de devolução autorizadas, pela data da nota: soma do valor das notas, sem os impostos que a venda separou',
        });
      }

      const posRestricted = wantPos && !posVisible;
      const posUnitCut = pos !== null && ctx.businessUnitIds !== null && !posUnitsComplete;
      const limitations = [
        ...BASE_LIMITATIONS,
        ...(grouping === 'item' ? [ITEM_RETURNS_LIMITATION] : []),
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
          totalCobradoCents: chargedCents,
          devolucoesCents: returnedCents,
          faturamentoLiquidoCents: netCents,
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
        notices: posQuotes.length > 0 ? [posQuotesNotice(posQuotes)] : [],
      }, lookup);
    },
  };
}

/** O relatório de vendas por canal da biblioteca (linha da junção em `reports/library/index.ts`). */
export const salesReport = createSalesReport();
