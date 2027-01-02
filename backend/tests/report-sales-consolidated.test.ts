import { describe, expect, it } from 'vitest';

import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { SALES_METRICS } from '../api/src/reports/catalog/metrics/vendas.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { PosSalesReportService } from '../api/src/pos/reports/index.js';
import { assertLibrary, metricLookupOf, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { POS_MIRROR_ORIGIN, salesBaseExcludingMirrors } from '../api/src/reports/library/sales-channel.reader.js';
import { SALES_REPORT_KEY, createSalesReport, salesReport } from '../api/src/reports/library/sales.report.js';
import { SalesReportService } from '../api/src/sales-reports/index.js';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { PosReportItemRow, PosReportPaymentRow, PosReportSaleRow, PosSalesReportReader } from '../api/src/pos/reports/index.js';
import type { AnyLibraryReport, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { SalesChannelReader, SalesOriginMode } from '../api/src/reports/library/sales-channel.reader.js';
import type { SalesReportReaders } from '../api/src/sales-reports/index.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * F6-C5 (REQ-F6-003, REQ-F6-034, REQ-F6-048): vendas consolidadas por canal, pelo MOTOR (`runReport`), com os serviços
 * existentes de verdade (`SalesReportService` da F2-C8 e `PosSalesReportService` da F5-R1) lendo de leitores em memória.
 * A soma no Postgres real está em `f6-relatorio-vendas-estoque.integration.test.ts`.
 *
 * Cenário SINTETICO do plano (empresa A, dezembro de 2026, "hoje" 21/12):
 *   - V1 (Vendas, vendedora Ana) confirmada em 05/12: P1 2 × R$ 150,00 + P2 1 × R$ 200,00 = 50000;
 *   - venda do PDV em 06/12 (turno do operador Bruno): P1 1 × R$ 120,00 = 12000, ESPELHADA em Vendas (origem pdv, 12000);
 *   - V2 20000 CANCELADA em 07/12;
 *   - em novembro, V0 40000 (15/11).
 * Esperado: faturamento 62000 (NÃO 74000), 2 vendas, ticket 31000; canal Vendas 50000 (1), canal PDV 12000 (1).
 */

const TENANT = 'tenant-sintetico';
const COMPANY = 'empresa-a-sintetico';
const P1 = 'b0000000-0000-4000-8000-0000000000a1';
const P2 = 'b0000000-0000-4000-8000-0000000000a2';
const CLIENTE = 'c0000000-0000-4000-8000-0000000000c1';
const SP_ANA = 'd0000000-0000-4000-8000-0000000000d1';
const UNIT_1 = 'e0000000-0000-4000-8000-0000000000e1';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');
const fakeTx = {} as unknown as DatabaseTransaction;

const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const access = (grants: EffectiveAccess['grants']): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
/** Vendedora (preset vendedor): vendas e caixa "só os seus". */
const ANA = access([{ resource: 'sales', actions: ['view'], ownOnly: true }, { resource: 'pos', actions: ['view'], ownOnly: true }]);
/** Gerente de vendas sem acesso ao caixa. */
const SALES_ONLY = access([{ resource: 'sales', actions: ['view'], ownOnly: false }]);
/** Financeiro: vendas e caixa livres. */
const FULL = access([{ resource: 'sales', actions: ['view'], ownOnly: false }, { resource: 'pos', actions: ['view'], ownOnly: false }]);
const NO_SALES = access([{ resource: 'pos', actions: ['view'], ownOnly: false }]);

function salesDoc(input: { id: string; issueDate: string; status?: SalesDocument['status']; origin?: SalesDocument['origin']; ownerId: string; salespersonId?: string;
  items: Array<{ itemId: string; description: string; lineTotalCents: number }>; number: number }): SalesDocument {
  const total = input.items.reduce((sum, item) => sum + item.lineTotalCents, 0);
  return {
    id: input.id, kind: 'venda', number: input.number, status: input.status ?? 'confirmada', partyId: CLIENTE,
    ...(input.salespersonId ? { salespersonId: input.salespersonId } : {}),
    issueDate: input.issueDate, items: input.items.map((item, index) => ({ id: `${input.id}-${index}`, itemId: item.itemId, description: item.description, quantity: '1',
      unitPriceCents: item.lineTotalCents, lineTotalCents: item.lineTotalCents, allocatedDiscountCents: 0 })),
    discount: { type: 'valor', value: 0 }, freightCents: 0, otherCostsCents: 0,
    totals: { itemsCents: total, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: total },
    installments: [], origin: input.origin ?? 'manual', ownerId: input.ownerId, isDemo: false, createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z',
  };
}

const SALES: SalesDocument[] = [
  salesDoc({ id: 'f0000000-0000-4000-8000-000000000001', number: 1, issueDate: '2026-12-05', ownerId: 'u-ana', salespersonId: SP_ANA,
    items: [{ itemId: P1, description: 'Parafuso SINTETICO', lineTotalCents: 30000 }, { itemId: P2, description: 'Porca SINTETICO', lineTotalCents: 20000 }] }),
  salesDoc({ id: 'f0000000-0000-4000-8000-000000000002', number: 2, issueDate: '2026-12-06', ownerId: 'sistema:pdv', origin: POS_MIRROR_ORIGIN,
    items: [{ itemId: P1, description: 'Parafuso SINTETICO', lineTotalCents: 12000 }] }),
  salesDoc({ id: 'f0000000-0000-4000-8000-000000000003', number: 3, issueDate: '2026-12-07', ownerId: 'u-ana', status: 'cancelada',
    items: [{ itemId: P2, description: 'Porca SINTETICO', lineTotalCents: 20000 }] }),
  salesDoc({ id: 'f0000000-0000-4000-8000-000000000004', number: 4, issueDate: '2026-11-15', ownerId: 'u-ana',
    items: [{ itemId: P1, description: 'Parafuso SINTETICO', lineTotalCents: 40000 }] }),
];

const POS_SALES: PosReportSaleRow[] = [{
  id: 'a0000000-0000-4000-8000-0000000000f1', createdAt: '2026-12-06T15:00:00.000Z', businessDate: '2026-12-06', status: 'concluida', ownerId: 'u-bruno', operator: 'Bruno SINTETICO',
  vendor: null, clientId: null, terminalId: null, terminalName: 'Caixa SINTETICO', shiftId: 'a0000000-0000-4000-8000-0000000000aa', totalCents: 12000, discountCents: 0, changeCents: 0,
}];
const POS_ITEMS: PosReportItemRow[] = [{ saleId: POS_SALES[0]!.id, productId: P1, name: 'Parafuso SINTETICO', qtyMilli: 1000, unitPriceCents: 12000, discountCents: 0 }];
const POS_PAYMENTS: PosReportPaymentRow[] = [{ saleId: POS_SALES[0]!.id, method: 'dinheiro', amountCents: 12000 }];

/** Leitores em memória com as MESMAS portas que o Postgres implementa (`SalesReportReaders`, `PosSalesReportReader`). */
function memoryReaders(options: { sales?: SalesDocument[]; posSales?: PosReportSaleRow[]; units?: string[] } = {}) {
  const sales = options.sales ?? SALES;
  const posSales = options.posSales ?? POS_SALES;
  const calls = { modes: [] as SalesOriginMode[], posScopes: [] as Array<readonly string[]> };
  const salesReaders = (mode: SalesOriginMode): SalesReportReaders => ({
    sales: {
      async list(_scope, query) {
        const statuses = query.status === undefined ? null : typeof query.status === 'string' ? [query.status] : [...query.status];
        const filtered = sales.filter((doc) => (mode === 'todas' || (mode === 'sem_pdv' ? doc.origin !== 'pdv' : doc.origin === 'pdv'))
          && (query.kind === undefined || doc.kind === query.kind) && (statuses === null || statuses.includes(doc.status))
          && (query.issuedFrom === undefined || doc.issueDate >= query.issuedFrom) && (query.issuedTo === undefined || doc.issueDate <= query.issuedTo)
          && (query.ownerIds === undefined || query.ownerIds.includes(doc.ownerId)));
        const page = query.page ?? 1;
        const size = query.pageSize ?? 20;
        return { total: filtered.length, items: filtered.slice((page - 1) * size, page * size).map(({ items, installments: _i, ...header }) => ({ ...header, itemCount: items.length })) };
      },
      async get(_scope, id) {
        return sales.find((doc) => doc.id === id) ?? null;
      },
    },
    receivables: { async statusForSale() { throw new Error('não deve ler recebíveis'); } },
    parties: { async get() { return { name: 'Cliente SINTETICO' }; } },
    salespeople: { async getSalesperson(_scope, id) { return id === SP_ANA ? { name: 'Ana SINTETICO' } : null; } },
  });
  const posReader: PosSalesReportReader = {
    async read(scope, query) {
      calls.posScopes.push([...scope.businessUnitIds]);
      const day = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: query.timeZone }).format(new Date(iso));
      const chosen = posSales.filter((sale) => day(sale.createdAt) >= query.from && day(sale.createdAt) <= query.to
        && (query.ownerId === null || sale.ownerId === query.ownerId));
      const ids = new Set(chosen.map((sale) => sale.id));
      return { kind: 'ok', sales: chosen, items: POS_ITEMS.filter((row) => ids.has(row.saleId)), payments: POS_PAYMENTS.filter((row) => ids.has(row.saleId)) };
    },
  };
  const reader: SalesChannelReader = {
    salesReaders(_tx, mode) {
      calls.modes.push(mode);
      return salesReaders(mode);
    },
    posReader: () => posReader,
    companyUnitIds: async () => options.units ?? [],
    posMirrorShiftCents: async () => 0,
  };
  return { reader, calls, salesReaders, posReader };
}

const lookup = metricLookupOf([...METRIC_CATALOG, ...SALES_METRICS]);

async function execute(query: Record<string, unknown> = {}, viewer: { access?: EffectiveAccess; actorId?: string; units?: string[] } = {},
  readerOptions: Parameters<typeof memoryReaders>[0] = {}) {
  const { reader, calls } = memoryReaders(readerOptions);
  const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx: fakeTx, dataAsOf: AS_OF }) };
  const scope = reportScopeOf({ tenantId: TENANT, companyId: COMPANY, actorId: viewer.actorId ?? 'u-dono', access: viewer.access ?? OWNER,
    memberBusinessUnitIds: viewer.units ?? [], timeZone: 'America/Sao_Paulo', now: NOW });
  const result = await runReport(createSalesReport({ reader, metricLookup: lookup }), scope, query, { executor, now: () => NOW, metricLookup: lookup });
  return Object.assign(result, { calls });
}

describe('F6-C5: vendas consolidadas por canal — contagem única da venda do PDV', () => {
  it('faturamento consolidado: a venda do PDV espelhada em Vendas conta UMA vez (62000, não 74000); 2 vendas; ticket médio 31000', async () => {
    const result = await execute();
    expect(result.reportKey).toBe(SALES_REPORT_KEY);
    expect(result.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    expect(result.totals.faturamentoCents).toBe(62000);
    expect(result.totals.faturamentoCents).not.toBe(74000);
    expect(result.totals.vendas).toBe(2);
    expect(result.totals.ticketMedioCents).toBe(31000);
    // O canal Vendas é lido SEM os espelhos; a F2 inteira e só os espelhos entram só na conferência.
    expect(result.calls.modes).toEqual(['sem_pdv', 'todas', 'so_pdv']);
  });

  it('por canal: Vendas 50000 (1 venda) e PDV 12000 (1 venda)', async () => {
    const result = await execute({ agruparPor: 'canal' });
    expect(result.rows).toEqual([
      { chave: 'vendas', rotulo: 'Vendas', canal: 'vendas', vendas: 1, faturamentoCents: 50000, devolucoesCents: 0, faturamentoLiquidoCents: 50000 },
      { chave: 'pdv', rotulo: 'PDV (caixa)', canal: 'pdv', vendas: 1, faturamentoCents: 12000, devolucoesCents: 0, faturamentoLiquidoCents: 12000 },
    ]);
    expect(result.totals).toMatchObject({ faturamentoVendasCents: 50000, vendasVendas: 1, faturamentoPdvCents: 12000, vendasPdv: 1 });
  });

  it('comparação dez × nov (período anterior de mesma duração): deltaCents 22000, percentBp 5500', async () => {
    const result = await execute({ comparison: 'periodo_anterior' });
    expect(result.comparison).toEqual({ mode: 'periodo_anterior', period: { from: '2026-11-10', to: '2026-11-30' } });
    expect(result.totalsComparison?.faturamentoCents).toMatchObject({ currentCents: 62000, previousCents: 40000, deltaCents: 22000, percentBp: 5500 });
  });

  it('igual ao relatório de vendas da F2 (netCents 62000, que conta o espelho do PDV) e conferência com diferença 0', async () => {
    const { salesReaders } = memoryReaders();
    const f2 = await new SalesReportService(salesReaders('todas')).summary({ tenantId: TENANT, companyId: COMPANY },
      { from: '2026-12-01', to: '2026-12-21', groupBy: 'dia', kind: 'venda' }, { canSeeReceivables: false });
    expect(f2.totals.netCents).toBe(62000);
    const result = await execute();
    expect(result.totals.faturamentoCents).toBe(f2.totals.netCents);
    expect(result.reconciliation).toEqual([
      expect.objectContaining({ reportCents: 62000, sourceCents: 62000, differenceCents: 0, label: expect.stringContaining('relatório de vendas (com') }),
      expect.objectContaining({ reportCents: 12000, sourceCents: 12000, differenceCents: 0, label: expect.stringContaining('relatório do caixa') }),
      expect.objectContaining({ reportCents: 50000, sourceCents: 50000, differenceCents: 0, label: expect.stringContaining('menos as vendas do PDV espelhadas') }),
    ]);
  });

  it('canal PDV igual ao relatório do caixa (F5-R1): 12000', async () => {
    const { posReader } = memoryReaders();
    const caixa = await new PosSalesReportService({ reader: posReader, now: () => NOW }).report({ tenantId: TENANT, companyId: COMPANY, businessUnitIds: [] },
      { from: '2026-12-01', to: '2026-12-21' }, { actorId: 'u-dono', ownOnly: false });
    expect(caixa.totals.totalCents).toBe(12000);
    const result = await execute({ canal: 'pdv' });
    expect(result.totals.faturamentoCents).toBe(caixa.totals.totalCents);
    expect(result.totals.faturamentoVendasCents).toBeNull();
  });

  it('espelho do PDV sem a venda no caixa (pendência de sincronização ao contrário) aparece como diferença na conferência, nunca escondida', async () => {
    const result = await execute({}, {}, { posSales: [] });
    expect(result.totals.faturamentoCents).toBe(50000);
    const consolidated = result.reconciliation.find((line) => line.label.includes('relatório de vendas (com'));
    expect(consolidated).toMatchObject({ reportCents: 50000, sourceCents: 62000, differenceCents: -12000 });
  });

  it('vendedora Ana ("só os seus" em vendas e no caixa) só vê 50000', async () => {
    const result = await execute({}, { access: ANA, actorId: 'u-ana' });
    expect(result.totals.faturamentoCents).toBe(50000);
    expect(result.totals.faturamentoPdvCents).toBe(0);
    expect(result.partial).toBe(true);
    expect(result.limitations.join(' ')).toContain('só as vendas de que você é dono');
    // "Só os seus" esconde a conferência do consolidado (a visão não é completa).
    expect(result.reconciliation.some((line) => line.label.includes('Faturamento consolidado'))).toBe(false);
  });

  it('sem pos.view o canal PDV sai restricted e o total é só do canal Vendas', async () => {
    const result = await execute({}, { access: SALES_ONLY, actorId: 'u-gerente' });
    expect(result.restricted).toEqual(['canal_pdv']);
    expect(result.partial).toBe(true);
    expect(result.totals).toMatchObject({ faturamentoCents: 50000, faturamentoPdvCents: null, vendasPdv: null, vendas: 1 });
    expect(result.rows.map((row) => row.chave)).toEqual(['vendas']);
  });

  it('perfil sem sales.view: o relatório nega no acesso (a rota responde 403 antes de ler a consulta)', () => {
    expect(salesReport.access('u-caixa', NO_SALES).allowed).toBe(false);
    expect(salesReport.access('u-fin', FULL).allowed).toBe(true);
    expect(salesReport.access('u-ana', ANA).allowed).toBe(true);
  });

  it('caixa com unidade: o dono lê todas as unidades da empresa; quem não é dono, só a sua lista (vazia = só sem unidade)', async () => {
    const owner = await execute({}, {}, { units: [UNIT_1] });
    expect(owner.calls.posScopes).toEqual([[UNIT_1]]);
    const member = await execute({}, { access: FULL, actorId: 'u-fin', units: [] }, { units: [UNIT_1] });
    expect(member.calls.posScopes).toEqual([[]]);
    expect(member.partial).toBe(true);
    expect(member.limitations.join(' ')).toContain('só as vendas sem unidade de negócio');
  });

  it('por dia: 05/12 Vendas 50000 e 06/12 PDV 12000 (a venda espelhada não duplica o dia)', async () => {
    const result = await execute({ agruparPor: 'dia' });
    expect(result.rows).toEqual([
      { chave: '2026-12-05', rotulo: '05/12/2026', canal: 'vendas', vendas: 1, faturamentoCents: 50000, devolucoesCents: 0, faturamentoLiquidoCents: 50000 },
      { chave: '2026-12-06', rotulo: '06/12/2026', canal: 'pdv', vendas: 1, faturamentoCents: 12000, devolucoesCents: 0, faturamentoLiquidoCents: 12000 },
    ]);
  });

  it('por item: cada canal com a sua linha; Σ linhas = faturamento sem frete', async () => {
    const result = await execute({ agruparPor: 'item' });
    expect(result.rows).toEqual([
      { chave: `vendas:${P1}`, rotulo: 'Parafuso SINTETICO', canal: 'vendas', vendas: 1, faturamentoCents: 30000, devolucoesCents: null, faturamentoLiquidoCents: null },
      { chave: `vendas:${P2}`, rotulo: 'Porca SINTETICO', canal: 'vendas', vendas: 1, faturamentoCents: 20000, devolucoesCents: null, faturamentoLiquidoCents: null },
      { chave: `pdv:${P1}`, rotulo: 'Parafuso SINTETICO', canal: 'pdv', vendas: 1, faturamentoCents: 12000, devolucoesCents: null, faturamentoLiquidoCents: null },
    ]);
  });

  it('por vendedor: Ana (cadastro de vendedores) no canal Vendas; Bruno (quem abriu o turno) no canal PDV', async () => {
    const result = await execute({ agruparPor: 'vendedor' });
    expect(result.rows).toEqual([
      { chave: `vendas:${SP_ANA}`, rotulo: 'Ana SINTETICO', canal: 'vendas', vendas: 1, faturamentoCents: 50000, devolucoesCents: 0, faturamentoLiquidoCents: 50000 },
      { chave: 'pdv:u-bruno', rotulo: 'Bruno SINTETICO', canal: 'pdv', vendas: 1, faturamentoCents: 12000, devolucoesCents: 0, faturamentoLiquidoCents: 12000 },
    ]);
  });

  it('canal=vendas: só o canal Vendas (o PDV não é pedido, sai null sem restricted)', async () => {
    const result = await execute({ canal: 'vendas' });
    expect(result.totals).toMatchObject({ faturamentoCents: 50000, faturamentoPdvCents: null, vendas: 1 });
    expect(result.restricted).toEqual([]);
  });

  it('período sem venda: faturamento 0, quantidade 0, ticket médio "sem base" (null)', async () => {
    const result = await execute({ preset: 'personalizado', from: '2026-10-01', to: '2026-10-31' });
    expect(result.totals).toMatchObject({ faturamentoCents: 0, vendas: 0, ticketMedioCents: null });
  });

  it('filtro desconhecido ou fora da lista → 400 REPORT_QUERY_INVALID; período por dia acima de 366 dias → 422', async () => {
    await expect(execute({ canal: 'loja' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    await expect(execute({ agruparPor: 'regiao' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
    await expect(execute({ desconhecido: '1' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
    await expect(execute({ preset: 'personalizado', from: '2025-01-01', to: '2026-06-30', granularity: 'mes' })).rejects.toMatchObject({ code: 'REPORT_PERIOD_TOO_LONG', statusCode: 422 });
  });

  it('envelope: métricas do catálogo com base emissão, colunas tipadas e o catálogo inteiro válido', async () => {
    const result = await execute();
    expect(result.metrics).toEqual(['faturamento', 'total_cobrado', 'devolucoes_vendas', 'faturamento_liquido_devolucoes', 'vendas_quantidade', 'ticket_medio']);
    expect(result.metricBases).toEqual({ faturamento: 'emissao', total_cobrado: 'emissao', devolucoes_vendas: 'emissao', faturamento_liquido_devolucoes: 'emissao', vendas_quantidade: 'emissao', ticket_medio: 'emissao' });
    expect(result.columns.map((column) => [column.key, column.kind])).toEqual([['rotulo', 'texto'], ['canal', 'texto'], ['vendas', 'inteiro'], ['faturamentoCents', 'centavos'],
      ['devolucoesCents', 'centavos'], ['faturamentoLiquidoCents', 'centavos']]);
    expect(validateCatalog([...METRIC_CATALOG.filter((metric) => !SALES_METRICS.some((own) => own.key === metric.key)), ...SALES_METRICS])).toEqual([]);
    expect(() => assertLibrary([salesReport as unknown as AnyLibraryReport])).not.toThrow();
  });

  it('salesBaseExcludingMirrors: base do canal Vendas para o construtor — confirmada, não apagada e sem o espelho do caixa; a venda nascida de orçamento do caixa conta', () => {
    const query = new PgDialect().sqlToQuery(salesBaseExcludingMirrors({ tenantId: TENANT, companyId: COMPANY }, 'doc'));
    expect(query.sql).toContain('doc.kind = \'venda\'');
    expect(query.sql).toContain('doc.status = \'confirmada\'');
    expect(query.sql).toContain('doc.deleted_at IS NULL');
    expect(query.sql).toContain('doc.origin <>');
    expect(query.sql).toContain('doc.source_document_id IS NOT NULL');
    expect(query.params).toEqual([TENANT, COMPANY, 'pdv']);
    expect(() => salesBaseExcludingMirrors({ tenantId: TENANT, companyId: COMPANY }, 's; DROP TABLE x')).toThrow('REPORT_SALES_ALIAS_INVALID');
  });
});
