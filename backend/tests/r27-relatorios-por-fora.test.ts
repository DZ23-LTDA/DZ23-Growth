import { describe, expect, it } from 'vitest';

import { EXTRA_REPORT_TOTALS } from '../shared/src/report-totals.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { createSalesReport } from '../api/src/reports/library/sales.report.js';
import { PartySummaryService, SalesReportService, salesReportCsv } from '../api/src/sales-reports/index.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesChannelReader } from '../api/src/reports/library/sales-channel.reader.js';
import type { SalesReportReaders } from '../api/src/sales-reports/index.js';
import type { SaleReceivableStatus } from '../api/src/sales/sales.ports.js';
import type { SalesDocumentSummary } from '../api/src/sales/sales.types.js';

/*
 * R27-B6 (P7): no resumo de vendas e na ficha do cliente, vendido é o preço combinado; o imposto somado por fora entra na conferência com as
 * contas a receber, nunca na venda, no ticket nem no desconto. No relatório por canal, faturamento é a receita sem os impostos cobrados do
 * cliente (a da DRE) e o total cobrado mostra o valor com eles. Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant-SINTETICO', companyId: 'company-SINTETICO' };
const sale = (id: string, totals: Partial<SalesDocumentSummary['totals']> & { totalCents: number }): SalesDocumentSummary => ({ id, kind: 'venda', number: 1, status: 'confirmada', partyId: 'cliente-1',
  issueDate: '2027-01-04', origin: 'manual', ownerId: 'ana', isDemo: false, itemCount: 1, version: '1', discount: { type: 'valor', value: 0 }, freightCents: 0, otherCostsCents: 0,
  createdAt: '2027-01-04T12:00:00.000Z', updatedAt: '2027-01-04T12:00:00.000Z', totals: { itemsCents: 0, discountCents: 0, freightCents: 0, otherCostsCents: 0, ...totals } } as unknown as SalesDocumentSummary);
const parcela = (amountCents: number): SaleReceivableStatus => ({ installment: 1, amountCents, paidCents: 0, status: 'aberta', dueDate: '2027-02-04' } as unknown as SaleReceivableStatus);

/** Uma venda de 1.000,00 (desconto de 50,00) com 86,10 por fora, e uma de 200,00 sem nada por fora. */
function readers(): SalesReportReaders {
  const sales = [sale('a', { totalCents: 108_610, discountCents: 5_000, taxesOnTopCents: 8_610 }), sale('b', { totalCents: 20_000 })];
  return { sales: { list: async (_scope, query) => ({ items: query.kind === 'venda' ? sales : [], total: query.kind === 'venda' ? sales.length : 0 }) as never, get: async () => null },
    receivables: { statusForSale: async (_scope, id) => [parcela(id === 'a' ? 108_610 : 20_000)] }, parties: { get: async () => ({ name: 'Cliente SINTETICO' }) }, salespeople: { getSalesperson: async () => null },
    now: () => new Date('2027-01-05T12:00:00.000Z') };
}
const query = { from: '2027-01-01', to: '2027-01-31', kind: 'venda' as const };

describe('resumo de vendas com imposto por fora', () => {
  it('líquido, bruto e ticket são o preço combinado; a conferência soma o imposto e fecha com as contas a receber', async () => {
    const report = await new SalesReportService(readers()).summary(scope, { ...query, groupBy: 'dia' }, { canSeeReceivables: true });
    expect(report.totals).toMatchObject({ grossCents: 125_000, discountCents: 5_000, netCents: 120_000, averageTicketCents: 60_000, taxesOnTopCents: 8_610, receivableOpenCents: 128_610 });
    expect(report.reconciliation).toEqual({ salesNetCents: 128_610, receivablesCents: 128_610, differenceCents: 0 });
    expect(salesReportCsv(report)).toContain('Total;2;1200,00');
  });

  it.each(['dia', 'mes', 'vendedor', 'cliente'] as const)('por %s: o grupo soma o preço combinado', async (groupBy) => {
    const report = await new SalesReportService(readers()).summary(scope, { ...query, groupBy }, { canSeeReceivables: false });
    expect(report.groups).toMatchObject([{ count: 2, netCents: 120_000 }]);
  });

  it('sem imposto por fora a resposta é a de sempre, sem campo novo', async () => {
    const only = readers();
    only.sales.list = async () => ({ items: [sale('b', { totalCents: 20_000 })], total: 1 }) as never;
    const report = await new SalesReportService(only).summary(scope, { ...query, groupBy: 'dia' }, { canSeeReceivables: true });
    expect(report.totals).toEqual({ count: 1, grossCents: 20_000, discountCents: 0, netCents: 20_000, averageTicketCents: 20_000, receivableOpenCents: 20_000, receivedCents: 0 });
    expect(report.reconciliation).toEqual({ salesNetCents: 20_000, receivablesCents: 20_000, differenceCents: 0 });
  });

  it('ficha do cliente: total vendido pelo preço combinado', async () => {
    const service = new PartySummaryService({ sales: readers().sales, receivables: { openAmountForParty: async () => 128_610, statusForSale: async () => [] }, creditChecks: { list: async () => [] } } as unknown as ConstructorParameters<typeof PartySummaryService>[0]);
    const summary = await service.summary(scope, { id: 'cliente-1', creditStatus: 'sem_consulta' as never }, { sales: { mode: 'all' }, receivables: true, creditChecks: false } as never);
    expect(summary).toMatchObject({ totalSoldCents: 120_000, openReceivablesCents: 128_610 });
  });
});

describe('relatório de vendas por canal com impostos cobrados do cliente', () => {
  it('faturamento e ticket sem os impostos; o total cobrado com eles; a conferência compara o que foi cobrado', async () => {
    const now = new Date('2027-02-01T12:00:00.000Z');
    const reader = { companyUnitIds: async () => [], posMirrorShiftCents: async () => 0, aggregates: () => ({
      sales: async () => ({ count: 1, cents: 92_072, taxesCents: 7_928, groups: [], allCents: 128_985, mirrorCents: 28_985 }),
      pos: async () => ({ count: 1, cents: 26_687, taxesCents: 2_298, groups: [], groupedCents: 26_687 }),
    }) } as unknown as SalesChannelReader;
    const access = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all' as const, costCenterIds: 'all' as const } };
    const report = await runReport(createSalesReport({ reader }), reportScopeOf({ ...scope, actorId: 'dono', access, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now }),
      { preset: 'personalizado', from: '2027-01-01', to: '2027-01-31' }, { now: () => now, executor: { run: async (_input, work) => work({ tx: {} as DatabaseTransaction, dataAsOf: now }) } });
    expect(report.totals).toMatchObject({ faturamentoCents: 118_759, totalCobradoCents: 128_985, faturamentoVendasCents: 92_072, faturamentoPdvCents: 26_687, ticketMedioCents: 59_380 });
    for (const key of Object.keys(report.totals)) expect(report.columns.some((column) => column.key === key) || METRIC_CATALOG.some((metric) => metric.key === key) || EXTRA_REPORT_TOTALS.has(key), `total sem nome na tela e no PDF: ${key}`).toBe(true);
    expect(report.reconciliation.map((line) => line.differenceCents)).toEqual([0, 0, 0]);
  });
});