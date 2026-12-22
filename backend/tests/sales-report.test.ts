import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { salesReportsRouteAccess } from '../api/src/access-control/route-inventory/f2-relatorios-vendas.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerSalesReportsRoutes } from '../api/src/plugins/sales-reports.js';
import { registerSalesRoutes } from '../api/src/plugins/sales.js';
import {
  PartySummaryService,
  SALES_REPORT_CSV_HEADER,
  SALES_REPORT_MAX_SALES,
  SalesReportService,
  assertReportPeriod,
  canSeeAllReceivables,
  salesReportCsv,
} from '../api/src/sales-reports/index.js';
import { inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { SalesReportReaders } from '../api/src/sales-reports/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { SaleReceivableStatus } from '../api/src/sales/sales.ports.js';
import type { SalesDocument } from '../shared/src/sales.js';
import '../api/src/plugins/auth.js';

/*
 * F2-C8: relatório de vendas e resumo do cliente (sem banco; o Postgres real está em
 * sales-report.integration.test.ts).
 *   - só venda confirmada entra: 3 vendas (uma cancelada) → total = soma das 2 confirmadas;
 *   - o relatório reconcilia com os recebíveis (differenceCents 0); diferença real aparece, nunca some;
 *   - ticket médio pela NBR 5891 (F3-FIX9, L-11: empate → par); bruto − descontos = líquido;
 *   - vendedor "só os seus" não soma venda do colega (totais, grupos e groupBy=vendedor);
 *   - sem finance_receivables (ou com escopo de conta/centro de custo) → colunas de recebíveis null + restricted;
 *   - CSV com BOM, `;`, cabeçalho fixo e sem fórmula de planilha;
 *   - resumo do cliente: vendas, em aberto, vencido, orçamentos abertos e crédito, cada parte com o seu acesso.
 */
const scope = { tenantId: 'tenant-c8', companyId: 'company-a' };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PARTY_X = uuid(1);
const PARTY_Y = uuid(2);
const ITEM_1 = uuid(11);
const ITEM_2 = uuid(12);
const SELLER_A = uuid(21);
const SELLER_B = uuid(22);
const NOW = new Date('2026-12-20T15:00:00.000Z');
const BOM = String.fromCharCode(0xfeff);

/* ------------------------------------------------------------------------------------------------
 * Serviço (repositórios em memória)
 * ---------------------------------------------------------------------------------------------- */

type ServiceFixture = Awaited<ReturnType<typeof serviceFixture>>;

async function serviceFixture() {
  const store = inMemorySalesStore();
  const receivables = new RecordingReceivablesPort(scope);
  const names = new Map<string, string>([[PARTY_X, 'Xis Comércio'], [PARTY_Y, '=Ypsilon Serviços']]);
  const sellers = new Map<string, string>([[SELLER_A, 'Ana'], [SELLER_B, 'Bruno']]);
  const readers: SalesReportReaders = {
    sales: store.repository,
    receivables,
    parties: { get: async (_scope, id) => (names.has(id) ? { name: names.get(id)! } : null) },
    salespeople: { getSalesperson: async (_scope, id) => (sellers.has(id) ? { name: sellers.get(id)! } : null) },
    now: () => NOW,
  };
  let number = 0;
  async function sale(overrides: Partial<SalesDocumentDraft>, options: { cancel?: boolean; receivables?: boolean } = {}): Promise<SalesDocument> {
    number += 1;
    const draft: SalesDocumentDraft = {
      kind: 'venda',
      number,
      partyId: PARTY_X,
      issueDate: '2026-12-01',
      ownerId: 'user-a',
      items: [{ itemId: ITEM_1, description: 'Consultoria', quantity: '1', unitPriceCents: 1000 }],
      ...overrides,
    };
    const created = await store.transaction(scope, (tx) => store.repository.create(tx, scope, draft, 'user-dono'));
    if (created.kind === 'venda' && options.receivables !== false) {
      await receivables.createForSale(undefined, { sale: created, party: { id: created.partyId, name: 'x' }, effectKey: `sale:${created.id}` });
    }
    if (options.cancel) {
      await store.transaction(scope, (tx) => store.repository.transition(tx, scope, created.id, 'cancelada', 'user-dono', 'desistiu'));
      await receivables.cancelForSale(undefined, { saleId: created.id, reason: 'desistiu' });
    }
    return created;
  }
  return { store, receivables, readers, sale };
}

/** Venda 1 (Ana, Xis, 01/12): 2 × R$ 50,00 − R$ 10,00 + frete R$ 5,00 = R$ 95,00 em 2 parcelas. Venda 2 (Bruno, Ypsilon, 15/12): R$ 50,01. */
async function threeSales(f: ServiceFixture) {
  const first = await f.sale({
    salespersonId: SELLER_A,
    items: [{ itemId: ITEM_1, description: 'Consultoria', quantity: '2', unitPriceCents: 5000 }],
    discount: { type: 'valor', value: 1000 },
    freightCents: 500,
    installments: [
      { number: 1, dueDate: '2026-12-10', amountCents: 4750, method: 'pix' },
      { number: 2, dueDate: '2027-01-10', amountCents: 4750, method: 'boleto' },
    ],
  });
  const second = await f.sale({
    salespersonId: SELLER_B,
    partyId: PARTY_Y,
    issueDate: '2026-12-15',
    ownerId: 'user-b',
    items: [{ itemId: ITEM_2, description: 'Instalação', quantity: '1', unitPriceCents: 5001 }],
    installments: [{ number: 1, dueDate: '2027-01-15', amountCents: 5001, method: 'boleto' }],
  });
  const cancelled = await f.sale({
    salespersonId: SELLER_A,
    issueDate: '2026-12-10',
    items: [{ itemId: ITEM_1, description: 'Consultoria', quantity: '7', unitPriceCents: 1000 }],
    installments: [{ number: 1, dueDate: '2027-01-10', amountCents: 7000, method: 'pix' }],
  }, { cancel: true });
  // Fora do período e fora do tipo: não entram.
  await f.sale({ issueDate: '2026-11-30', installments: [{ number: 1, dueDate: '2026-12-30', amountCents: 1000, method: 'pix' }] });
  await f.sale({ kind: 'orcamento', items: [{ itemId: ITEM_1, description: 'Consultoria', quantity: '50', unitPriceCents: 1000 }] });
  return { first, second, cancelled };
}

const DECEMBER = { from: '2026-12-01', to: '2026-12-31', kind: 'venda' as const };
const FULL = { canSeeReceivables: true };

describe('F2-C8: SalesReportService (relatório de vendas)', () => {
  let f: ServiceFixture;
  beforeEach(async () => {
    f = await serviceFixture();
  });

  it('só venda confirmada entra: 3 vendas (uma cancelada) → total = soma das 2 confirmadas; bruto − descontos = líquido', async () => {
    await threeSales(f);
    const report = await new SalesReportService(f.readers).summary(scope, { ...DECEMBER, groupBy: 'dia' }, FULL);
    expect(report.totals).toEqual({
      count: 2,
      grossCents: 15501,
      discountCents: 1000,
      netCents: 14501,
      averageTicketCents: 7250,
      receivableOpenCents: 14501,
      receivedCents: 0,
    });
    expect(report.totals.grossCents - report.totals.discountCents).toBe(report.totals.netCents);
    expect(report.source).toBe('vendas confirmadas + contas a receber vinculadas');
    expect(report.generatedAt).toBe(NOW.toISOString());
    expect(report.restricted).toBe(false);
    expect(report).toMatchObject({ from: '2026-12-01', to: '2026-12-31', groupBy: 'dia', kind: 'venda' });
  });

  it('relatório reconcilia com recebíveis: differenceCents 0, em aberto e recebido batem com as parcelas', async () => {
    const { first } = await threeSales(f);
    f.receivables.markPaid(first.id, 1);
    const report = await new SalesReportService(f.readers).summary(scope, { ...DECEMBER, groupBy: 'dia' }, FULL);
    expect(report.reconciliation).toEqual({ salesNetCents: 14501, receivablesCents: 14501, differenceCents: 0 });
    expect(report.totals.receivedCents).toBe(4750);
    expect(report.totals.receivableOpenCents).toBe(9751);
    expect(report.totals.receivedCents! + report.totals.receivableOpenCents!).toBe(report.reconciliation.receivablesCents);
  });

  it('diferença real com o financeiro aparece (parcela cancelada no Financeiro, venda sem título), nunca escondida', async () => {
    const { first } = await threeSales(f);
    await f.sale({ issueDate: '2026-12-20', installments: [{ number: 1, dueDate: '2027-01-20', amountCents: 1000, method: 'pix' }] }, { receivables: false });
    const base = f.readers.receivables;
    const readers: SalesReportReaders = {
      ...f.readers,
      receivables: {
        statusForSale: async (s, saleId): Promise<SaleReceivableStatus[]> => (await base.statusForSale(s, saleId))
          .map((row) => (saleId === first.id && row.installment === 2 ? { ...row, status: 'cancelada' } : row)),
      },
    };
    const report = await new SalesReportService(readers).summary(scope, { ...DECEMBER, groupBy: 'dia' }, FULL);
    expect(report.reconciliation).toEqual({ salesNetCents: 15501, receivablesCents: 9751, differenceCents: 5750 });
  });

  it('ticket médio pela NBR 5891 (F3-FIX9, L-11: 7250,5 → 7250, o par); sem venda no período → zeros, sem dividir por zero', async () => {
    await threeSales(f);
    const service = new SalesReportService(f.readers);
    expect((await service.summary(scope, { ...DECEMBER, groupBy: 'dia' }, FULL)).totals.averageTicketCents).toBe(7250); // 14501 / 2 = 7250,5 → 7250 (par; antes 7251, meio para cima)
    const empty = await service.summary(scope, { from: '2027-03-01', to: '2027-03-31', kind: 'venda', groupBy: 'mes' }, FULL);
    expect(empty.totals).toEqual({ count: 0, grossCents: 0, discountCents: 0, netCents: 0, averageTicketCents: 0, receivableOpenCents: 0, receivedCents: 0 });
    expect(empty.groups).toEqual([]);
    expect(empty.reconciliation).toEqual({ salesNetCents: 0, receivablesCents: 0, differenceCents: 0 });
  });

  it('agrupa por dia, mês, vendedor, cliente e item (rótulos legíveis; item = linha − desconto rateado, sem frete)', async () => {
    await threeSales(f);
    await f.sale({ issueDate: '2026-12-15', items: [{ itemId: ITEM_2, description: 'Instalação', quantity: '1', unitPriceCents: 300 }], installments: [{ number: 1, dueDate: '2027-01-15', amountCents: 300, method: 'pix' }] });
    const service = new SalesReportService(f.readers);
    const by = async (groupBy: 'dia' | 'mes' | 'vendedor' | 'cliente' | 'item') => (await service.summary(scope, { ...DECEMBER, groupBy }, FULL)).groups;

    expect(await by('dia')).toEqual([
      { key: '2026-12-01', label: '01/12/2026', count: 1, netCents: 9500 },
      { key: '2026-12-15', label: '15/12/2026', count: 2, netCents: 5301 },
    ]);
    expect(await by('mes')).toEqual([{ key: '2026-12', label: 'dezembro de 2026', count: 3, netCents: 14801 }]);
    expect(await by('vendedor')).toEqual([
      { key: SELLER_A, label: 'Ana', count: 1, netCents: 9500 },
      { key: SELLER_B, label: 'Bruno', count: 1, netCents: 5001 },
      { key: 'sem-vendedor', label: 'Sem vendedor', count: 1, netCents: 300 },
    ]);
    expect(await by('cliente')).toEqual([
      { key: PARTY_X, label: 'Xis Comércio', count: 2, netCents: 9800 },
      { key: PARTY_Y, label: '=Ypsilon Serviços', count: 1, netCents: 5001 },
    ]);
    expect(await by('item')).toEqual([
      { key: ITEM_1, label: 'Consultoria', count: 1, netCents: 9000 },
      { key: ITEM_2, label: 'Instalação', count: 2, netCents: 5301 },
    ]);
  });

  it('vendedor "só os seus" não soma venda do colega: totais, grupos e groupBy=vendedor só com as dele', async () => {
    await threeSales(f);
    const report = await new SalesReportService(f.readers).summary(scope, { ...DECEMBER, groupBy: 'vendedor' }, { ownerIds: ['user-a'], canSeeReceivables: false });
    expect(report.totals).toMatchObject({ count: 1, netCents: 9500, grossCents: 10500, discountCents: 1000, averageTicketCents: 9500 });
    expect(report.groups).toEqual([{ key: SELLER_A, label: 'Ana', count: 1, netCents: 9500 }]);
    const nobody = await new SalesReportService(f.readers).summary(scope, { ...DECEMBER, groupBy: 'cliente' }, { ownerIds: [], canSeeReceivables: false });
    expect(nobody.totals.count).toBe(0);
    expect(nobody.groups).toEqual([]);
  });

  it('sem acesso aos recebíveis: colunas de recebíveis null, restricted true e nenhuma leitura do financeiro', async () => {
    await threeSales(f);
    let reads = 0;
    const readers: SalesReportReaders = { ...f.readers, receivables: { statusForSale: async () => { reads += 1; return []; } } };
    const report = await new SalesReportService(readers).summary(scope, { ...DECEMBER, groupBy: 'dia' }, { canSeeReceivables: false });
    expect(report.totals.receivableOpenCents).toBeNull();
    expect(report.totals.receivedCents).toBeNull();
    expect(report.reconciliation).toEqual({ salesNetCents: 14501, receivablesCents: null, differenceCents: null });
    expect(report.restricted).toBe(true);
    expect(reads).toBe(0);
  });

  it('período: de depois de até → 422; mais de 366 dias → 422; venda demais no período → 422 (diminua o período)', async () => {
    const service = new SalesReportService(f.readers);
    await expect(service.summary(scope, { from: '2026-12-31', to: '2026-12-01', kind: 'venda', groupBy: 'dia' }, FULL))
      .rejects.toMatchObject({ statusCode: 422, code: 'SALES_REPORT_PERIOD_INVALID' });
    await expect(service.summary(scope, { from: '2025-01-01', to: '2026-01-02', kind: 'venda', groupBy: 'dia' }, FULL))
      .rejects.toMatchObject({ statusCode: 422, code: 'SALES_REPORT_PERIOD_TOO_LONG' });
    const huge: SalesReportReaders = { ...f.readers, sales: { list: async () => ({ items: [], total: SALES_REPORT_MAX_SALES + 1 }), get: async () => null } };
    await expect(new SalesReportService(huge).summary(scope, { ...DECEMBER, groupBy: 'dia' }, FULL))
      .rejects.toMatchObject({ statusCode: 422, code: 'SALES_REPORT_TOO_LARGE' });
  });

  it('CSV: BOM, cabeçalho fixo com `;`, valores em reais com vírgula, linha Total e sem fórmula de planilha', async () => {
    await threeSales(f);
    const report = await new SalesReportService(f.readers).summary(scope, { ...DECEMBER, groupBy: 'cliente' }, FULL);
    const csv = salesReportCsv(report);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(SALES_REPORT_CSV_HEADER).toBe('Grupo;Vendas;Valor líquido (R$)');
    expect(csv.split('\r\n')).toEqual([
      `${BOM}${SALES_REPORT_CSV_HEADER}`,
      'Xis Comércio;1;95,00',
      "'=Ypsilon Serviços;1;50,01",
      'Total;2;145,01',
      '',
    ]);
    expect(salesReportCsv({ ...report, groups: [{ key: 'k', label: 'Loja; "A"', count: 1, netCents: -5 }] }).split('\r\n')[1]).toBe('"Loja; ""A""";1;-0,05');
  });
});

/* ------------------------------------------------------------------------------------------------
 * Quem vê os recebíveis (função pura sobre o perfil)
 * ---------------------------------------------------------------------------------------------- */

describe('F2-C8: canSeeAllReceivables (falha fechada)', () => {
  const access = (grants: EffectiveAccess['grants'], scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }, isOwner = false): EffectiveAccess =>
    ({ profileId: 'p', profileName: 'Perfil', isOwner, grants, scopes } as unknown as EffectiveAccess);

  it('dono e finance_receivables.view sem restrição veem; "só os seus", conta ou centro de custo limitados, ou sem concessão, não', () => {
    expect(canSeeAllReceivables('u', access([], undefined, true))).toBe(true);
    expect(canSeeAllReceivables('u', access([{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }]))).toBe(true);
    expect(canSeeAllReceivables('u', access([{ resource: 'finance_receivables', actions: ['view'], ownOnly: true }]))).toBe(false);
    expect(canSeeAllReceivables('u', access([{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }], { bankAccountIds: ['b1'], costCenterIds: 'all' }))).toBe(false);
    expect(canSeeAllReceivables('u', access([{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }], { bankAccountIds: 'all', costCenterIds: ['c1'] }))).toBe(false);
    expect(canSeeAllReceivables('u', access([{ resource: 'finance_payables', actions: ['view'], ownOnly: false }]))).toBe(false);
    expect(canSeeAllReceivables('u', null as unknown as EffectiveAccess)).toBe(false);
  });
});

describe('F2-FIX9: relatório falha fechado em perfil malformado e período inválido', () => {
  const access = (grants: unknown[]): EffectiveAccess =>
    ({ profileId: 'p', profileName: 'Perfil', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess);

  it('concessão malformada (nula, sem lista de ações, sem "só os seus" explícito) nega em vez de estourar ou liberar', () => {
    expect(canSeeAllReceivables('u', access([null, { resource: 'finance_receivables', actions: ['view'], ownOnly: false }]))).toBe(false);
    expect(canSeeAllReceivables('u', access([{ resource: 'finance_receivables', actions: 'view', ownOnly: false }]))).toBe(false);
    expect(canSeeAllReceivables('u', access([{ resource: 'finance_receivables', actions: ['view'] }]))).toBe(false);
  });

  it('data que não é AAAA-MM-DD real → SALES_REPORT_PERIOD_INVALID (NaN não passa pelo limite de 366 dias)', () => {
    for (const [from, to] of [['2026-13-01', '2026-12-31'], ['ontem', 'hoje'], ['2026-01-01', '9999-99-99'], ['', '2026-01-01']]) {
      expect(() => assertReportPeriod(from!, to!), `${from}..${to}`).toThrow(expect.objectContaining({ code: 'SALES_REPORT_PERIOD_INVALID' }));
    }
    expect(() => assertReportPeriod('2026-01-01', '2026-12-31')).not.toThrow();
  });
});

/* ------------------------------------------------------------------------------------------------
 * Resumo do cliente (serviço)
 * ---------------------------------------------------------------------------------------------- */

describe('F2-C8: PartySummaryService (resumo do cliente)', () => {
  it('vendas confirmadas, última venda, total, em aberto, vencido (parcela vencida da venda), orçamentos abertos e crédito', async () => {
    const f = await serviceFixture();
    const { first } = await threeSales(f);
    await f.sale({ kind: 'orcamento', items: [{ itemId: ITEM_1, description: 'Consultoria', quantity: '1', unitPriceCents: 1000 }] });
    f.receivables.addOpen(PARTY_X, 777); // título de outra origem: conta no em aberto, não nas vendas
    // FIX-O18C (T-O17-05): "vencido" é o status que o Financeiro gravou (corte de dia útil no fuso da empresa), não a data
    // comparada aqui; a parcela de 10/12 está vencida porque o Financeiro a marcou.
    f.receivables.markOverdue(first.id, 1);
    const service = new PartySummaryService({
      sales: f.store.repository,
      receivables: f.receivables,
      creditChecks: { list: async () => [{ createdAt: '2026-12-05T10:00:00.000Z' }] },
    });
    const party = { id: PARTY_X, creditStatus: 'ok' as const };
    const summary = await service.summary(scope, party, { sales: { mode: 'all' }, receivables: true, creditChecks: true });
    expect(summary).toEqual({
      partyId: PARTY_X,
      salesCount: 2,
      lastSaleAt: '2026-12-01',
      totalSoldCents: 10500,
      openReceivablesCents: 9500 + 1000 + 777,
      overdueReceivablesCents: 4750,
      quotesOpen: 2,
      creditStatus: 'ok',
      lastCreditCheckAt: '2026-12-05T10:00:00.000Z',
      anonymized: false,
      restricted: [],
    });
    expect(first.partyId).toBe(PARTY_X);
  });

  it('FIX-O18C (T-O17-05): parcela `aberta` com data passada NÃO é vencida (o status é do Financeiro); `vencida` segue somando', async () => {
    const f = await serviceFixture();
    const { first } = await threeSales(f); // parcela 1 de 10/12 (4750) e parcela 2 de 10/01/2027, ambas abertas
    const service = new PartySummaryService({
      sales: f.store.repository,
      receivables: f.receivables,
      creditChecks: { list: async () => [] },
    });
    const access = { sales: { mode: 'all' as const }, receivables: true, creditChecks: true };
    const party = { id: PARTY_X, creditStatus: 'ok' as const };
    expect((await service.summary(scope, party, access)).overdueReceivablesCents).toBe(0);
    f.receivables.markOverdue(first.id, 1);
    expect((await service.summary(scope, party, access)).overdueReceivablesCents).toBe(4750);
  });

  it('cada parte só com o seu acesso: "só os seus" nas vendas, sem financeiro → null, sem consulta de crédito → null', async () => {
    const f = await serviceFixture();
    await threeSales(f);
    await f.sale({ ownerId: 'user-b', issueDate: '2026-12-18', installments: [{ number: 1, dueDate: '2027-01-18', amountCents: 1000, method: 'pix' }] });
    let creditReads = 0;
    const service = new PartySummaryService({
      sales: f.store.repository,
      receivables: f.receivables,
      creditChecks: { list: async () => { creditReads += 1; return []; } },
    });
    const party = { id: PARTY_X, creditStatus: 'atencao' as const };
    const own = await service.summary(scope, party, { sales: { mode: 'own', ownerId: 'user-a' }, receivables: false, creditChecks: false });
    expect(own).toMatchObject({ salesCount: 2, lastSaleAt: '2026-12-01', totalSoldCents: 10500, quotesOpen: 1, openReceivablesCents: null, overdueReceivablesCents: null, creditStatus: 'atencao', lastCreditCheckAt: null });
    expect(own.restricted).toEqual(['receivables', 'credit_checks']);
    expect(creditReads).toBe(0);
    const blind = await service.summary(scope, party, { sales: { mode: 'none' }, receivables: false, creditChecks: false });
    expect(blind).toMatchObject({ salesCount: null, lastSaleAt: null, totalSoldCents: null, quotesOpen: null });
    expect(blind.restricted).toEqual(['sales', 'receivables', 'credit_checks']);
  });

  it('LGPD: pessoa anonimizada não traz nada de consulta de crédito (nem situação, nem data) e a consulta nem é lida', async () => {
    const f = await serviceFixture();
    await threeSales(f);
    let creditReads = 0;
    const service = new PartySummaryService({
      sales: f.store.repository,
      receivables: f.receivables,
      creditChecks: { list: async () => { creditReads += 1; return [{ createdAt: '2026-12-05T10:00:00.000Z' }]; } },
    });
    const anonymized = { id: PARTY_X, creditStatus: 'bloqueado' as const, anonymizedAt: '2026-12-19T10:00:00.000Z' };
    const summary = await service.summary(scope, anonymized, { sales: { mode: 'all' }, receivables: true, creditChecks: true });
    expect(summary).toMatchObject({ anonymized: true, creditStatus: null, lastCreditCheckAt: null, salesCount: 2 });
    expect(summary.restricted).toEqual([]);
    expect(creditReads).toBe(0);
    const normal = await service.summary(scope, { id: PARTY_X, creditStatus: 'ok' }, { sales: { mode: 'all' }, receivables: true, creditChecks: true });
    expect(normal).toMatchObject({ anonymized: false, creditStatus: 'ok', lastCreditCheckAt: '2026-12-05T10:00:00.000Z' });
  });
});

/* ------------------------------------------------------------------------------------------------
 * API (Fastify com as rotas de vendas e de relatórios, perfis prontos da A2)
 * ---------------------------------------------------------------------------------------------- */

const tenant = 'tenant-c8';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());
const TODAY = '2026-12-02';

const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' | 'financeiro-restrito' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  admin: { id: 'user-admin', companyRole: 'operator', tenantRole: 'operator', preset: 'administrador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vendedor2: { id: 'user-vendedor-2', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  atendente: { id: 'user-atendente', companyRole: 'operator', tenantRole: 'operator', preset: 'atendente' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  restrito: { id: 'user-restrito', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro-restrito' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildApi() {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  const restricted = access.addProfile(scopeA, {
    name: 'Financeiro de uma conta',
    grants: [{ resource: 'sales', actions: ['view'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: false }, { resource: 'customers', actions: ['view'], ownOnly: false }],
    scopes: { bankAccountIds: ['conta-1'], costCenterIds: 'all' },
  });
  for (const actor of Object.values(actors)) {
    const profile = actor.preset === 'vazio' ? empty : actor.preset === 'financeiro-restrito' ? restricted : presets[actor.preset];
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const store = inMemorySalesStore();
  const receivables = new RecordingReceivablesPort(scopeA);

  const cliente = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente Bom Ltda', creditStatus: 'ok' }, 'user-dono');
  const fornecedor = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['supplier'], name: 'Fornecedor Só Ltda' }, 'user-dono');
  const item = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-1', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  const vera = await pricing.transaction((tx) => pricing.createSalesperson(tx, scopeA, { name: 'Vera', userId: 'user-vendedor', active: true }, 'user-dono'));
  const vitor = await pricing.transaction((tx) => pricing.createSalesperson(tx, scopeA, { name: 'Vitor', userId: 'user-vendedor-2', active: true }, 'user-dono'));
  const creditCalls: string[] = [];
  /** Pessoas tratadas como anonimizadas (LGPD) na leitura do relatório. */
  const anonymizedIds = new Set<string>();

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [companyA],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerSalesRoutes(app, {
    receivables,
    commissions: new RecordingCommissionsPort(),
    inventory: new RecordingInventoryPort(),
    store,
    lookups: { parties, catalog, pricing },
    audit: new AuditTrailService({ repository: new InMemoryAuditTrailStore(), nodeEnv: 'test' }),
    today: () => TODAY,
  });
  await registerSalesReportsRoutes(app, {
    receivables,
    sales: store.repository,
    parties: { get: async (s, id) => { const found = await parties.get(s, id); return found && anonymizedIds.has(id) ? { ...found, anonymizedAt: '2026-12-02T09:00:00.000Z' } : found; } },
    salespeople: pricing,
    creditChecks: { list: async (_scope, partyId) => { creditCalls.push(partyId); return [{ createdAt: '2026-12-01T12:00:00.000Z' }]; } },
    now: () => NOW,
    today: () => TODAY,
  });
  await app.ready();
  return { app, store, receivables, cliente, fornecedor, item, vera, vitor, creditCalls, anonymizedIds };
}

type Api = Awaited<ReturnType<typeof buildApi>>;
type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: string | null, method: 'GET' | 'POST', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {}, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, headers: response.headers, raw: response.body, body: (response.body && String(response.headers['content-type']).includes('json') ? response.json() : {}) as Body };
}

let keySequence = 0;
const key = () => `chave-c8-${String(++keySequence).padStart(6, '0')}`;

async function sell(api: Api, actor: string, salespersonId: string | undefined, quantity: string) {
  const response = await call(api.app, actor, 'POST', '/api/sales/documents', {
    kind: 'venda', idempotencyKey: key(), partyId: api.cliente.id, items: [{ itemId: api.item.id, quantity }], ...(salespersonId ? { salespersonId } : {}),
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data as { id: string; ownerId: string; totals: { totalCents: number } };
}

const REPORT = '/api/sales/reports/summary?from=2026-12-01&to=2026-12-31';

describe('F2-C8: API do relatório de vendas e do resumo do cliente', () => {
  it('administrador: totais das vendas confirmadas reconciliados com os recebíveis; cancelada sai', async () => {
    const api = await buildApi();
    await sell(api, 'vendedor', api.vera.id, '1');
    await sell(api, 'vendedor2', api.vitor.id, '2');
    const cancelled = await sell(api, 'admin', undefined, '5');
    expect((await call(api.app, 'admin', 'POST', `/api/sales/documents/${cancelled.id}/cancel`, { reason: 'Cliente desistiu da compra' })).status).toBe(200);

    const response = await call(api.app, 'admin', 'GET', `${REPORT}&groupBy=vendedor`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.totals).toEqual({ count: 2, grossCents: 30000, discountCents: 0, netCents: 30000, averageTicketCents: 15000, receivableOpenCents: 30000, receivedCents: 0 });
    expect(response.body.data.reconciliation).toEqual({ salesNetCents: 30000, receivablesCents: 30000, differenceCents: 0 });
    expect(response.body.data.groups).toEqual([
      { key: api.vitor.id, label: 'Vitor', count: 1, netCents: 20000 },
      { key: api.vera.id, label: 'Vera', count: 1, netCents: 10000 },
    ]);
    expect(response.body.data.restricted).toBe(false);
  });

  it('vendedor "só os seus": totais e groupBy=vendedor só com as vendas dele; sem financeiro → recebíveis null', async () => {
    const api = await buildApi();
    await sell(api, 'vendedor', api.vera.id, '1');
    await sell(api, 'vendedor2', api.vitor.id, '2');
    const response = await call(api.app, 'vendedor', 'GET', `${REPORT}&groupBy=vendedor`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.totals).toMatchObject({ count: 1, netCents: 10000, receivableOpenCents: null, receivedCents: null });
    expect(response.body.data.groups).toEqual([{ key: api.vera.id, label: 'Vera', count: 1, netCents: 10000 }]);
    expect(response.body.data.reconciliation).toEqual({ salesNetCents: 10000, receivablesCents: null, differenceCents: null });
    expect(response.body.data.restricted).toBe(true);
  });

  it('atendente (vendas: ver, sem financeiro) e financeiro restrito a uma conta recebem recebíveis null com restricted', async () => {
    const api = await buildApi();
    await sell(api, 'vendedor', api.vera.id, '1');
    for (const actor of ['atendente', 'restrito']) {
      const response = await call(api.app, actor, 'GET', `${REPORT}&groupBy=dia`);
      expect(response.status, `${actor}: ${JSON.stringify(response.body)}`).toBe(200);
      expect(response.body.data.totals).toMatchObject({ count: 1, netCents: 10000, receivableOpenCents: null, receivedCents: null });
      expect(response.body.data.restricted).toBe(true);
    }
  });

  it('sem sales.view (contador, perfil vazio) → 403 ACCESS_* antes de ler a consulta; consulta inválida → 400; período invertido → 422', async () => {
    const api = await buildApi();
    for (const actor of ['contador', 'vazio']) {
      for (const url of [REPORT, `/api/sales/reports/summary.csv?from=2026-12-01&to=2026-12-31`, '/api/sales/reports/summary?groupBy=nada']) {
        const response = await call(api.app, actor, 'GET', url);
        expect(response.status, `${actor} ${url}`).toBe(403);
        expect(response.body.error?.code).toMatch(/^ACCESS_/u);
      }
    }
    expect((await call(api.app, null, 'GET', REPORT)).status).toBe(401);
    expect((await call(api.app, 'admin', 'GET', `${REPORT}&groupBy=semana`)).status).toBe(400);
    expect((await call(api.app, 'admin', 'GET', '/api/sales/reports/summary?from=2026-02-30&to=2026-03-01')).status).toBe(400);
    const inverted = await call(api.app, 'admin', 'GET', '/api/sales/reports/summary?from=2026-12-31&to=2026-12-01');
    expect(inverted.status).toBe(422);
    expect(inverted.body.error?.code).toBe('SALES_REPORT_PERIOD_INVALID');
  });

  it('sem período: o mês corrente (de 1º até hoje, Brasília)', async () => {
    const api = await buildApi();
    const response = await call(api.app, 'admin', 'GET', '/api/sales/reports/summary');
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ from: '2026-12-01', to: TODAY, groupBy: 'dia', kind: 'venda' });
  });

  it('CSV: text/csv com BOM, cabeçalho fixo e nome do arquivo com o período; vendedor só os seus', async () => {
    const api = await buildApi();
    await sell(api, 'vendedor', api.vera.id, '1');
    await sell(api, 'vendedor2', api.vitor.id, '2');
    const response = await call(api.app, 'vendedor', 'GET', '/api/sales/reports/summary.csv?from=2026-12-01&to=2026-12-31&groupBy=vendedor');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toBe('attachment; filename="vendas-2026-12-01-a-2026-12-31.csv"');
    expect(response.raw.split('\r\n')).toEqual([`${BOM}${SALES_REPORT_CSV_HEADER}`, 'Vera;1;100,00', 'Total;1;100,00', '']);
  });

  it('resumo do cliente: administrador vê tudo; vendedor só as vendas dele e sem financeiro; atendente sem consulta de crédito', async () => {
    const api = await buildApi();
    const mine = await sell(api, 'vendedor', api.vera.id, '1');
    await sell(api, 'vendedor2', api.vitor.id, '2');
    api.receivables.markPaid(mine.id, 1);
    const url = `/api/parties/${api.cliente.id}/summary`;

    const admin = await call(api.app, 'admin', 'GET', url);
    expect(admin.status, JSON.stringify(admin.body)).toBe(200);
    expect(admin.body.data).toEqual({
      partyId: api.cliente.id, salesCount: 2, lastSaleAt: TODAY, totalSoldCents: 30000, openReceivablesCents: 20000,
      overdueReceivablesCents: 0, quotesOpen: 0, creditStatus: 'ok', lastCreditCheckAt: '2026-12-01T12:00:00.000Z', anonymized: false, restricted: [],
    });

    const seller = await call(api.app, 'vendedor', 'GET', url);
    expect(seller.status).toBe(200);
    // F2-FIX18: o vendedor perdeu credit_checks — vê a situação (creditStatus), não a data da consulta.
    expect(seller.body.data).toMatchObject({ salesCount: 1, totalSoldCents: 10000, openReceivablesCents: null, overdueReceivablesCents: null, creditStatus: 'ok', lastCreditCheckAt: null });
    expect(seller.body.data.restricted).toEqual(['receivables', 'credit_checks']);

    const before = api.creditCalls.length;
    const attendant = await call(api.app, 'atendente', 'GET', url);
    expect(attendant.status).toBe(200);
    expect(attendant.body.data).toMatchObject({ salesCount: 2, lastCreditCheckAt: null, creditStatus: 'ok' });
    expect(attendant.body.data.restricted).toEqual(['receivables', 'credit_checks']);
    expect(api.creditCalls.length).toBe(before);
  });

  it('LGPD: resumo de pessoa anonimizada não traz situação nem data de consulta de crédito (nem lê as consultas)', async () => {
    const api = await buildApi();
    api.anonymizedIds.add(api.cliente.id);
    const before = api.creditCalls.length;
    const response = await call(api.app, 'admin', 'GET', `/api/parties/${api.cliente.id}/summary`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data).toMatchObject({ anonymized: true, creditStatus: null, lastCreditCheckAt: null });
    expect(api.creditCalls.length).toBe(before);
  });

  it('resumo de pessoa que não se vê (fornecedor para o vendedor, inexistente, id inválido) → 404 igual; perfil vazio → 403', async () => {
    const api = await buildApi();
    for (const id of [api.fornecedor.id, '00000000-0000-4000-8000-000000009999', 'nao-e-uuid']) {
      const response = await call(api.app, 'vendedor', 'GET', `/api/parties/${id}/summary`);
      expect(response.status, id).toBe(404);
      expect(response.body.error?.code).toBe('PARTY_NOT_FOUND');
    }
    const empty = await call(api.app, 'vazio', 'GET', `/api/parties/${api.cliente.id}/summary`);
    expect(empty.status).toBe(403);
    expect(empty.body.error?.code).toMatch(/^ACCESS_/u);
  });

  it('o fragmento f2-relatorios-vendas tem decisão para exatamente as rotas registradas', async () => {
    const api = await buildApi();
    const routes = Object.keys(salesReportsRouteAccess.routes).sort();
    expect(routes).toEqual(['GET /api/parties/:id/summary', 'GET /api/sales/reports/summary', 'GET /api/sales/reports/summary.csv']);
    for (const route of routes) {
      const [method, path] = route.split(' ');
      expect(api.app.hasRoute({ method: method as 'GET', url: path! }), route).toBe(true);
    }
  });
});
