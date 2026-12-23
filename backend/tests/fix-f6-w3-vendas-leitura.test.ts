import { describe, expect, it } from 'vitest';

import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { SALES_METRICS } from '../api/src/reports/catalog/metrics/vendas.metrics.js';
import { metricLookupOf, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { createSalesReport } from '../api/src/reports/library/sales.report.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { PosReportItemRow, PosReportPaymentRow, PosReportSaleRow, PosSalesReportReader } from '../api/src/pos/reports/index.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { SalesChannelReader } from '../api/src/reports/library/sales-channel.reader.js';
import type { SalesReportReaders } from '../api/src/sales-reports/index.js';

/*
 * FIX-F6-W3 (auditoria da onda 3, Qwen B parte 11): leitura do canal PDV no relatório de vendas (C5).
 *   - Agrupado por cliente, o nome do cliente era lido UMA VEZ POR VENDA do caixa (uma consulta ao banco por venda, na
 *     mesma conexão): 40 vendas do mesmo cliente = 40 consultas iguais. Agora: uma leitura por cliente distinto.
 *   - Cada venda filtrava a lista INTEIRA de itens e de pagamentos (N vendas × M itens). Agora: a lista é agrupada uma vez.
 * O resultado (linhas, totais, conferência) não muda: a prova de equivalência continua em `report-sales-consolidated`.
 * Dados SINTETICOS.
 */

const TENANT = 'tenant-sintetico';
const COMPANY = 'empresa-a-sintetico';
const CLIENTE = 'c0000000-0000-4000-8000-0000000000c1';
const PRODUTO = 'b0000000-0000-4000-8000-0000000000a1';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');
const fakeTx = { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction;
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const VENDAS = 40;

const saleId = (index: number) => `a0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

function posFixture(count: number) {
  const reads = { saleIdOfItems: 0, parties: 0 };
  const sales: PosReportSaleRow[] = Array.from({ length: count }, (_unused, index) => ({
    id: saleId(index + 1), createdAt: '2026-12-06T15:00:00.000Z', businessDate: '2026-12-06', status: 'concluida', ownerId: 'u-bruno', operator: 'Bruno SINTETICO',
    vendor: null, clientId: CLIENTE, terminalId: null, terminalName: 'Caixa SINTETICO', shiftId: 'a0000000-0000-4000-8000-0000000000aa',
    totalCents: 1000, discountCents: 0, changeCents: 0,
  }));
  // Cada item conta quantas vezes o `saleId` dele é lido: N vendas × M itens aparece como N × M leituras.
  const items: PosReportItemRow[] = sales.map((sale) => {
    const row = { productId: PRODUTO, name: 'Parafuso SINTETICO', qtyMilli: 1000, unitPriceCents: 1000, discountCents: 0 } as PosReportItemRow;
    Object.defineProperty(row, 'saleId', { enumerable: true, get: () => { reads.saleIdOfItems += 1; return sale.id; } });
    return row;
  });
  const payments: PosReportPaymentRow[] = sales.map((sale) => ({ saleId: sale.id, method: 'dinheiro', amountCents: 1000 }));
  const posReader: PosSalesReportReader = { async read() { return { kind: 'ok', sales, items, payments }; } };
  const salesReaders = (): SalesReportReaders => ({
    sales: { async list() { return { total: 0, items: [] }; }, async get() { return null; } },
    receivables: { async statusForSale() { throw new Error('não deve ler recebíveis'); } },
    parties: { async get() { reads.parties += 1; return { name: 'Cliente SINTETICO' }; } },
    salespeople: { async getSalesperson() { return null; } },
  });
  const reader: SalesChannelReader = { salesReaders: () => salesReaders(), posReader: () => posReader, companyUnitIds: async () => [], posMirrorShiftCents: async () => 0 };
  return { reader, reads };
}

const lookup = metricLookupOf([...METRIC_CATALOG, ...SALES_METRICS]);

async function run(query: Record<string, unknown>, count = VENDAS) {
  const { reader, reads } = posFixture(count);
  const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx: fakeTx, dataAsOf: AS_OF }) };
  const scope = reportScopeOf({ tenantId: TENANT, companyId: COMPANY, actorId: 'u-dono', access: OWNER, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW });
  const result = await runReport(createSalesReport({ reader, metricLookup: lookup }), scope, query, { executor, now: () => NOW, metricLookup: lookup });
  return { result, reads };
}

describe('FIX-F6-W3: vendas por canal — leitura do caixa sem repetição', () => {
  it('por cliente: 40 vendas do caixa do MESMO cliente leem o nome dele uma vez só (antes: 40 consultas)', async () => {
    const { result, reads } = await run({ agruparPor: 'cliente', canal: 'pdv' });
    expect(result.rows).toEqual([{ chave: `pdv:${CLIENTE}`, rotulo: 'Cliente SINTETICO', canal: 'pdv', vendas: VENDAS, faturamentoCents: VENDAS * 1000, devolucoesCents: 0, faturamentoLiquidoCents: VENDAS * 1000 }]);
    expect(result.totals.faturamentoCents).toBe(VENDAS * 1000);
    expect(reads.parties).toBe(1);
  });

  it('a lista de itens do caixa é percorrida uma vez (não N vendas × M itens)', async () => {
    const { result, reads } = await run({ agruparPor: 'dia', canal: 'pdv' });
    expect(result.rows).toEqual([{ chave: '2026-12-06', rotulo: '06/12/2026', canal: 'pdv', vendas: VENDAS, faturamentoCents: VENDAS * 1000, devolucoesCents: 0, faturamentoLiquidoCents: VENDAS * 1000 }]);
    // Antes: 40 × 40 = 1600 leituras só no filtro (1840 no total). O serviço do caixa (F5-R1) lê de novo cada item da
    // própria venda um número FIXO de vezes; o que importa é crescer em linha reta: o dobro de vendas, o dobro de leituras.
    expect(reads.saleIdOfItems).toBeLessThanOrEqual(10 * VENDAS);
    const double = await run({ agruparPor: 'dia', canal: 'pdv' }, 2 * VENDAS);
    expect(double.result.totals.faturamentoCents).toBe(2 * VENDAS * 1000);
    expect(double.reads.saleIdOfItems).toBe(2 * reads.saleIdOfItems);
  });
});
