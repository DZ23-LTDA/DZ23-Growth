import { assertSafeCents } from '../../../../shared/src/money.js';
import { PosSalesReportService, posSaleProducts } from '../../pos/reports/index.js';
import { SalesReportService } from '../../sales-reports/index.js';
import { NO_CLIENT_KEY, NO_SELLER_KEY, periodKeyLabel, posSellerLabel } from './sales-channel.aggregates.js';

import type { PosReportItemRow, PosSalesReportReadResult, PosSalesReportReader } from '../../pos/reports/index.js';
import type { SalesReportGroupBy, SalesReportViewer } from '../../sales-reports/index.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { ChannelGroup, SalesChannelAggregates } from './sales-channel.aggregates.js';
import type { SalesChannelReader, SalesOriginMode } from './sales-channel.reader.js';

/*
 * F6-C5: as somas do relatório de vendas por canal pelos SERVIÇOS da F2 (`SalesReportService`) e da F5-R1 (`PosSalesReportService`), venda a
 * venda, com os limites deles (10 mil e 20 mil vendas). Desde a FIX-REV-A o relatório soma no banco (`sales-channel.aggregates.ts`); este
 * caminho é a REFERÊNCIA contra a qual a soma do banco é provada e serve ao leitor em memória dos testes, que não tem SQL.
 */

type PosRows = Extract<PosSalesReportReadResult, { kind: 'ok' }>;

/** O que o caixa leu, para agrupar venda a venda com as mesmas regras do serviço da F5-R1. */
function capturing(reader: PosSalesReportReader, timeZone: string): PosSalesReportReader & { last: PosRows | null } {
  const wrapper = {
    last: null as PosRows | null,
    businessTimeZone: async () => timeZone,
    async read(...args: Parameters<PosSalesReportReader['read']>): Promise<PosSalesReportReadResult> {
      const result = await reader.read(...args);
      wrapper.last = result.kind === 'ok' ? result : null;
      return result;
    },
  };
  return wrapper;
}

/** Soma por chave; o primeiro rótulo vale. */
function groupsOf(rows: Iterable<ChannelGroup>): ChannelGroup[] {
  const groups = new Map<string, ChannelGroup>();
  for (const row of rows) {
    const current = groups.get(row.key);
    if (current) {
      current.count += row.count;
      current.cents = assertSafeCents(current.cents + row.cents);
    } else groups.set(row.key, { ...row });
  }
  return [...groups.values()];
}

export function serviceSalesAggregates(reader: SalesChannelReader, tx: DatabaseTransaction, context: { timeZone: string; now: () => Date }): SalesChannelAggregates {
  const { now } = context;
  return {
    async sales({ scope, period, grouping, ownerId }) {
      const viewer: SalesReportViewer = { ...(ownerId === null ? {} : { ownerIds: [ownerId] }), canSeeReceivables: false };
      const summary = (mode: SalesOriginMode, groupBy: SalesReportGroupBy) =>
        new SalesReportService({ ...reader.salesReaders(tx, mode), now }).summary(scope, { from: period.from, to: period.to, groupBy, kind: 'venda' }, viewer);
      const own = await summary('sem_pdv', grouping === 'canal' ? 'mes' : grouping);
      const all = await summary('todas', 'mes');
      const mirrors = await summary('so_pdv', 'mes');
      return {
        count: own.totals.count, cents: own.totals.netCents, allCents: all.totals.netCents, mirrorCents: mirrors.totals.netCents,
        groups: grouping === 'canal' ? [] : own.groups.map((group) => ({ key: group.key, label: group.label, count: group.count, cents: group.netCents })),
      };
    },
    async pos({ scope, period, grouping, ownerId, businessUnitIds }) {
      const captured = capturing(reader.posReader(tx), context.timeZone);
      const report = await new PosSalesReportService({ reader: captured, now })
        .report({ ...scope, businessUnitIds }, { from: period.from, to: period.to }, { actorId: ownerId ?? '', ownOnly: ownerId !== null });
      const rows: PosRows = captured.last ?? { kind: 'ok', sales: [], items: [], payments: [] };
      const sales = rows.sales.filter((sale) => sale.status === 'concluida');
      const groups: ChannelGroup[] = [];
      if (grouping === 'dia' || grouping === 'mes') {
        for (const sale of sales) {
          const key = grouping === 'dia' ? sale.businessDate : sale.businessDate.slice(0, 7);
          groups.push({ key, label: periodKeyLabel(key), count: 1, cents: sale.totalCents });
        }
      } else if (grouping === 'vendedor') {
        for (const seller of report.bySeller) {
          groups.push({ key: seller.sellerId ?? NO_SELLER_KEY, label: posSellerLabel(seller.sellerId, seller.sellerName), count: seller.salesCount, cents: seller.totalCents });
        }
      } else if (grouping === 'cliente') {
        const names = reader.salesReaders(tx, 'todas').parties;
        // FIX-F6-W3: o nome de cada cliente é lido uma vez (antes, uma consulta por venda do caixa).
        const labels = new Map<string | null, string>();
        for (const sale of sales) {
          const { clientId } = sale;
          if (!labels.has(clientId)) labels.set(clientId, clientId ? (await names.get(scope, clientId))?.name ?? 'Cliente do caixa sem cadastro' : 'Sem cliente informado');
          groups.push({ key: clientId ?? NO_CLIENT_KEY, label: labels.get(clientId)!, count: 1, cents: sale.totalCents });
        }
      } else if (grouping === 'item') {
        // FIX-F6-W3: itens agrupados por venda UMA vez (antes, cada venda filtrava a lista inteira: N × M).
        const items = new Map<string, PosReportItemRow[]>();
        for (const row of rows.items) {
          const { saleId } = row;
          const list = items.get(saleId);
          if (list) list.push(row);
          else items.set(saleId, [row]);
        }
        for (const sale of sales) {
          for (const product of posSaleProducts(sale, items.get(sale.id) ?? [])) groups.push({ key: product.productId, label: product.name, count: 1, cents: product.totalCents });
        }
      }
      return {
        count: report.totals.salesCount, cents: report.totals.totalCents, groups: groupsOf(groups),
        groupedCents: sales.reduce((sum, sale) => assertSafeCents(sum + sale.totalCents), 0),
      };
    },
  };
}
