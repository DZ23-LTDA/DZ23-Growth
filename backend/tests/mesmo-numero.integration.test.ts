import { createHash, randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresCashFlowBackend } from '../api/src/finance/cash-flow/index.js';
import { postgresDreBackend } from '../api/src/finance/dre/dre.service.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { defaultFinanceTitlesBackend } from '../api/src/plugins/finance-titles.js';
import { metricByKey } from '../api/src/reports/catalog/index.js';
import { postgresCompanyTimeZone, postgresReportReadExecutor } from '../api/src/reports/engine/index.js';
import { postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { abrirTurno, espelhoDe, gravarClientes, gravarVendas } from './helpers/f6-vendas-em-massa.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { COMPARADOS } from './helpers/mesmo-numero.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { FinanceTitlesBackend } from '../api/src/plugins/finance-titles.js';
import type { ReportExportStorage } from '../api/src/reports/export/export.service.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { NumeroComparado } from './helpers/mesmo-numero.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';
import type { VendaCaixa, VendaVendas } from './helpers/f6-vendas-em-massa.js';

/*
 * PEND-231: o mesmo número em telas, relatórios e arquivo exportado, pela rota HTTP do app montado, no PostgreSQL e com RLS. O valor certo é
 * escrito à mão em `helpers/mesmo-numero.ts`; cada lugar é comparado com ele, e não um com o outro.
 *
 * Empresa A, São Paulo, terça 12/01/2027, 12h. Vendas: uma de mercadoria com desconto, frete e CBS/IBS separados; uma de serviço sem separação;
 * uma do caixa, com o espelho dela em Vendas; uma cancelada; uma de 31/12/2026. A empresa B tem venda e título no mesmo período e não aparece.
 * A API pública e as fichas para IA não existem nesta base: entram na lista quando existirem. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const ZONE = 'America/Sao_Paulo';
const noon = (day: string) => new Date(`${day}T15:00:00.000Z`);
const [FROM, TODAY] = ['2027-01-01', '2027-01-12'];
const until = (day: string) => `preset=personalizado&from=${FROM}&to=${day}`;
/** A DRE só aceita mês inteiro; depois do dia 12 não há fato no cenário. */
const MONTH = until('2027-01-31');
const OWNER: EffectiveAccess = { profileId: 'teste', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const ACTOR: FinanceActor = { actorId: 'u-mesmo-numero', access: 'system', via: 'api' };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const sum = (values: ReadonlyArray<number | null | undefined>): number => values.reduce<number>((total, value) => total + (value ?? 0), 0);
/** O Início fala em reais; aqui volta a centavos inteiros. */
const centsOf = (reais: number | null): number => Math.round((reais ?? Number.NaN) * 100);

type Row = Record<string, number | string | null>;
type Report = { totals: Record<string, number | null>; rows: Row[] };
type Place = readonly [where: string, value: number | null | undefined];

class SemArmazenamento implements ReportExportStorage {
  async putObject() { /* a exportação na hora não relê o arquivo */ }
  async deleteObject() { /* idem */ }
  async createSignedDownloadUrl(input: { key: string }) { return `https://armazenamento.sintetico.test/${input.key}`; }
}

/** Relê o CSV: valor em centavos (ou pontos-base) de cada linha da coluna com este rótulo. */
function csvColumn(csv: string, label: string): Array<{ first: string; value: number | null }> {
  const table = csv.replace(/^\uFEFF/u, '').split('\r\n').map((line) => line.split(';').map((cell) => cell.replace(/^"|"$/gu, '')));
  const header = table.findIndex((cells) => cells.includes(label));
  expect(header, `coluna "${label}" no arquivo`).toBeGreaterThanOrEqual(0);
  const column = table[header]!.indexOf(label);
  const rows = [];
  for (const cells of table.slice(header + 1)) {
    if (cells.length !== table[header]!.length) break;
    const text = cells[column]!;
    if (text !== '') expect(text, `${label} em ${cells[0]}`).toMatch(/^-?\d+,\d{2}$/u);
    rows.push({ first: cells[0]!, value: text === '' ? null : Number(text.replace(',', '')) });
  }
  return rows;
}

describeWithDatabase('PEND-231: o mesmo número em todo lugar', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const stock = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => TODAY });
  const finance = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
  const ownerId = `u-dono-${randomUUID().slice(0, 8)}`;
  let database: DatabaseService;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let token = '';

  const get = async (url: string) => {
    const response = await context.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode, `${url}\n${response.body.slice(0, 600)}`).toBe(200);
    return response;
  };
  const data = async <T>(url: string): Promise<T> => (await get(url)).json().data as T;
  const report = async (key: string, extra = '', period = until(TODAY)): Promise<Report> => (await data<{ report: Report }>(`/api/reports/library/${key}?${period}${extra}`)).report;
  const csv = async (key: string, extra = '', period = until(TODAY)): Promise<string> => (await get(`/api/reports/library/${key}/export?format=csv&${period}${extra}`)).body;

  /** Tudo o que as telas, os relatórios e os arquivos mostram no mesmo instante. */
  async function readEverything(day: string = TODAY) {
    const period = until(day);
    const summary = (await data<{ summary: { blocks: { financeiro: Record<string, number>; caixa: Record<string, number> } } }>(`/api/reports/indicators/operational-summary?${period}`)).summary;
    const home = await data<{ metrics: Array<{ key: string; value: number | null }>; financeOverview: Record<string, number | null> }>(
      `/api/dashboard/summary?from=${FROM}T03:00:00.000Z&to=${new Date().toISOString()}&timezone=${encodeURIComponent(ZONE)}`);
    const flow = await data<{ rows: Array<Record<string, number>> }>(`/api/finance/cash-flow?from=${FROM}&to=${day}&granularity=dia`);
    const dre = async (basis: string) => (await data<{ report: { ledgerCheck: { ledgerResultCents: number } } }>(`/api/finance/dre?from=2027-01&to=2027-01&basis=${basis}`)).report;
    const grouped = async (key: string, groups: readonly string[]) => Promise.all(groups.map(async (group) => [group, await report(key, `&agruparPor=${group}`, period), await csv(key, `&agruparPor=${group}`, period)] as const));
    return {
      vendas: await grouped('vendas', ['canal', 'dia', 'mes', 'vendedor', 'cliente']), cmv: await grouped('cmv', ['produto', 'mes']),
      indicadores: await report('indicadores', '', period), indicadoresCsv: await csv('indicadores', '', period), estoque: await report('estoque', '', period), estoqueCsv: await csv('estoque', '', period),
      fluxo: await report('fluxo_caixa', '&granularity=dia', period), fluxoCsv: await csv('fluxo_caixa', '&granularity=dia', period),
      dreCompetencia: await report('dre_gerencial', '&basis=competencia', MONTH), dreCaixa: await report('dre_gerencial', '&basis=caixa', MONTH),
      dreTela: { competencia: await dre('competencia'), caixa: await dre('caixa') },
      contas: await report('contas_do_periodo', '', period), caixa: await report('vendas_do_caixa', '', period), caixaCsv: await csv('vendas_do_caixa', '', period),
      titulos: await data<{ totals: { openCents: number; overdueCents: number } }>('/api/finance/titles?direction=receber'),
      saldos: await data<{ totalCents: number }>(`/api/finance/balances?date=${day}`),
      comissoes: await data<{ items: Array<{ expectedCents: number }>; totals: { expectedCents: number } }>(`/api/commissions/summary?from=${FROM}&to=${day}`),
      comissoesLista: await data<{ items: Array<{ kind: string; status: string; amountCents: number }> }>(`/api/commissions?from=${FROM}&to=${day}`),
      home, summary, flow: flow.rows,
    };
  }
  type Everything = Awaited<ReturnType<typeof readEverything>>;

  const label = (key: string) => metricByKey(key).label;
  const homeMetric = (all: Everything, key: string): number => centsOf(all.home.metrics.find((metric) => metric.key === key)?.value ?? null);
  const kpi = (all: Everything, key: string, column: 'valorCentavos' | 'valorPontosBase', heading: string): Place[] => [
    ['relatório Indicadores, total', all.indicadores.totals[key]],
    ['relatório Indicadores, linha', all.indicadores.rows.find((row) => row.indicador === key)?.[column] as number],
    ['arquivo de Indicadores', csvColumn(all.indicadoresCsv, heading).find((row) => row.first === label(key))?.value],
  ];
  const fromSales = (all: Everything, metric: string, total: string, column: string): Place[] => all.vendas.flatMap(([group, result, file]): Place[] => [
    [`relatório Vendas por ${group}, total`, result.totals[total]],
    [`relatório Vendas por ${group}, soma das linhas`, sum(result.rows.map((row) => row[column] as number))],
    [`arquivo de Vendas por ${group}`, sum(csvColumn(file, label(metric)).map((row) => row.value))],
  ]);
  const fromFlow = (all: Everything, key: string, column: string): Place[] => [
    ['relatório Fluxo de caixa', all.fluxo.totals[key]],
    ['relatório Fluxo de caixa, soma das linhas', sum(all.fluxo.rows.map((row) => row[column] as number))],
    ['tela Fluxo de caixa', sum(all.flow.map((row) => row[column]))],
  ];
  const receivedPlaces = (all: Everything): Place[] => [
    ['Início, recebido', homeMetric(all, 'revenue_received')], ['Início, visão financeira', centsOf(all.home.financeOverview.received!)],
    ['Resumo operacional', all.summary.blocks.financeiro.receivedCents], ['relatório Contas do período', all.contas.totals.operacional_recebido],
    ...fromFlow(all, 'fluxo_entradas_realizadas', 'realizedInCents'), ['relatório DRE por caixa', all.dreCaixa.totals.dre_caixa_entradas],
  ];
  const paidPlaces = (all: Everything): Place[] => [
    ['Início, despesas pagas', centsOf(all.home.financeOverview.expensesPaid!)], ...fromFlow(all, 'fluxo_saidas_realizadas', 'realizedOutCents'),
    ['relatório DRE por caixa', all.dreCaixa.totals.dre_caixa_saidas],
  ];
  const openPlaces = (all: Everything): Place[] => [
    ['Início', homeMetric(all, 'receivables_open')], ['Resumo operacional', all.summary.blocks.financeiro.openCents], ['tela Contas a receber', all.titulos.totals.openCents],
    ['relatório Contas do período', all.contas.totals.operacional_contas_a_receber_em_aberto],
  ];
  const overduePlaces = (all: Everything): Place[] => [
    ['Início', centsOf(all.home.financeOverview.receivableOverdue!)], ['Resumo operacional', all.summary.blocks.financeiro.overdueCents], ['tela Contas a receber', all.titulos.totals.overdueCents],
    ['relatório Contas do período', all.contas.totals.operacional_contas_a_receber_vencidas],
  ];

  const plannedPlaces = (all: Everything): Place[] => fromFlow(all, 'fluxo_previsto_entradas', 'plannedInCents');

  const PLACES: Readonly<Record<NumeroComparado, (all: Everything) => Place[]>> = {
    faturamento: (all) => fromSales(all, 'faturamento', 'faturamentoCents', 'faturamentoCents'),
    total_cobrado: (all) => all.vendas.map(([group, result]) => [`relatório Vendas por ${group}`, result.totals.totalCobradoCents]),
    impostos_cobrados_cliente: (all) => all.vendas.map(([group, result]) => [`relatório Vendas por ${group}, cobrado menos faturamento`, result.totals.totalCobradoCents! - result.totals.faturamentoCents!]),
    faturamento_liquido_devolucoes: (all) => fromSales(all, 'faturamento_liquido_devolucoes', 'faturamentoLiquidoCents', 'faturamentoLiquidoCents'),
    ticket_medio: (all) => [...all.vendas.map(([group, result]): Place => [`relatório Vendas por ${group}`, result.totals.ticketMedioCents]), ...kpi(all, 'ticket_medio', 'valorCentavos', 'Valor (R$)')],
    operacional_caixa_vendas: (all) => [
      ['Resumo operacional', all.summary.blocks.caixa.salesCents], ['relatório Vendas, canal PDV', all.vendas[0]![1].totals.faturamentoPdvCents],
      ['relatório Vendas do caixa', all.caixa.totals.totalCents],
    ],
    cmv: (all) => all.cmv.flatMap(([group, result, file]): Place[] => [
      [`relatório CMV por ${group}`, result.totals.cmvCents], [`relatório CMV por ${group}, soma das linhas`, sum(result.rows.map((row) => row.cmvCents as number))],
      [`arquivo do CMV por ${group}`, sum(csvColumn(file, label('cmv')).map((row) => row.value))],
    ]),
    estoque_valor: (all) => [
      ['relatório Estoque', all.estoque.totals.estoqueValorCents], ['relatório Estoque, soma das linhas', sum(all.estoque.rows.map((row) => row.valorCents as number))],
      ['arquivo de Estoque', sum(csvColumn(all.estoqueCsv, label('estoque_valor')).map((row) => row.value))],
    ],
    margem_bruta_gerencial_bp: (all) => kpi(all, 'margem_bruta_gerencial_bp', 'valorPontosBase', 'Valor (%)'),
    margem_mercadoria_bp: (all) => kpi(all, 'margem_mercadoria_bp', 'valorPontosBase', 'Valor (%)'),
    inadimplencia_bp: (all) => kpi(all, 'inadimplencia_bp', 'valorPontosBase', 'Valor (%)'),
    revenue_received: receivedPlaces, operacional_recebido: receivedPlaces, fluxo_entradas_realizadas: receivedPlaces, dre_caixa_entradas: receivedPlaces,
    fluxo_saidas_realizadas: paidPlaces, dre_caixa_saidas: paidPlaces,
    saldo_contas: (all) => [
      ['relatório Fluxo de caixa', all.fluxo.totals.saldo_contas], ['tela Fluxo de caixa, último dia', all.flow.at(-1)?.closingRealizedCents], ['tela Contas bancárias', all.saldos.totalCents],
    ],
    fluxo_previsto_entradas: plannedPlaces,
    fluxo_previsto_saidas: (all) => fromFlow(all, 'fluxo_previsto_saidas', 'plannedOutCents'),
    receivables_open: openPlaces, operacional_contas_a_receber_em_aberto: openPlaces, operacional_contas_a_receber_vencidas: overduePlaces,
    // A receita bruta da tela é a linha do modelo escolhido: o relatório lê a mesma linha; aqui vale o total dele.
    dre_receita_bruta: (all) => [['relatório DRE por competência', all.dreCompetencia.totals.dre_receita_bruta]],
    dre_resultado: (all) => [['relatório DRE por competência', all.dreCompetencia.totals.dre_resultado], ['tela DRE, conferida com o razão', all.dreTela.competencia.ledgerCheck.ledgerResultCents]],
    comissoes_previstas: (all) => [
      ['tela Comissões, total', all.comissoes.totals.expectedCents], ['tela Comissões, soma dos vendedores', sum(all.comissoes.items.map((row) => row.expectedCents))],
      ['tela Comissões, uma a uma', sum(all.comissoesLista.items.filter((row) => row.kind === 'comissao' && row.status !== 'estornada').map((row) => row.amountCents))],
    ],
  };

  async function insert(table: string, values: Record<string, unknown>): Promise<void> {
    const names = Object.keys(values);
    await admin.query(`INSERT INTO public.${table} (${names.join(', ')}) VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')})`, Object.values(values));
  }
  const title = async (scope: EstoqueScope, input: { direction: 'receber' | 'pagar'; party: string; cents: number; due: string; account?: string }): Promise<void> => {
    const document = await database.withTenantScope(scope, (tx) => finance.createDocument(tx, ACTOR, scope, {
      direction: input.direction, partyId: input.party, description: 'Título SINTETICO', competenceDate: '2027-01-04', origin: 'manual', ownerId: ACTOR.actorId,
      allocations: [{ categoryId: defaultCategoryId(scope, input.direction === 'receber' ? 'servicos' : 'aluguel'), amountCents: input.cents }],
      installments: [{ dueDate: input.due, amountCents: input.cents }], idempotencyKey: `mesmo-titulo-${randomUUID()}`,
    }));
    const { account } = input;
    if (account) await database.withTenantScope(scope, (tx) => finance.settle(tx, ACTOR, scope, { installmentId: document.installments[0]!.id, paidOn: input.due, bankAccountId: account, method: 'pix', source: 'manual', idempotencyKey: `mesmo-baixa-${randomUUID()}` }));
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: noon(TODAY) });
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    [A, B] = (await createTenantWithCompanies(admin, 'mesmo-numero', 2)).scopes as [EstoqueScope, EstoqueScope];
    const setup = new DrizzleFinanceSetupRepository();
    for (const scope of [A, B]) {
      await admin.query('UPDATE public.companies SET timezone = $2 WHERE id::text = $1', [scope.companyId, ZONE]);
      await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    }

    /* Vendas da empresa A */
    const [mesa, montagem, client, seller] = [await createCatalogProduct(admin, A, { name: 'Mesa' }), await createCatalogProduct(admin, A, { name: 'Montagem', type: 'servico' }), randomUUID(), randomUUID()];
    await gravarClientes(admin, A, [client]);
    await insert('salespeople', { id: seller, tenant_id: A.tenantId, company_id: A.companyId, name: 'Vendedora SINTETICO', active: true, created_by: 'teste' });
    const venda = (number: number, day: string, item: string, cents: number, extra: Partial<VendaVendas> = {}, discount = 0): VendaVendas => ({
      id: randomUUID(), number, party_id: client, salesperson_id: seller, issue_date: day, origin: 'manual', owner_id: 'u-ana',
      lines: [{ id: randomUUID(), item_id: item, description: 'Item SINTETICO', line_cents: cents, allocated_cents: discount }], ...extra,
    });
    const goods = venda(1, '2027-01-05', mesa, 100_000, { freight_cents: 3_000 }, 10_001);
    const cancelled = venda(3, '2027-01-07', mesa, 20_000, { status: 'cancelada' });
    const turn = { terminal: randomUUID(), register: randomUUID() };
    await abrirTurno(admin, A, turn, { openedAt: '2027-01-06T11:00:00Z' });
    const till: VendaCaixa = {
      id: randomUUID(), register_id: turn.register, terminal_id: turn.terminal, business_unit_id: null, client_id: client, status: 'concluida', discount_cents: 0, total_cents: 12_000,
      created_at: '2027-01-06T15:00:00Z', business_date: '2027-01-06',
      lines: [{ id: randomUUID(), product_id: mesa, name: 'Mesa SINTETICO', quantity: '1.000', unit_price_cents: 12_000, discount_cents: 0, created_at: '2027-01-06T15:00:00Z' }],
    };
    await gravarVendas(admin, A, { caixa: [till], vendas: [
      goods, venda(2, '2027-01-08', montagem, 50_000), cancelled, venda(4, '2026-12-31', mesa, 40_000),
      espelhoDe(A, till, { id: randomUUID(), number: 5, party: client, item: mesa }),
    ] });

    /* A conta do preço da venda de mercadoria: 929,99 = 856,00 + 73,00 de CBS + 0,99 de IBS */
    const [establishment, composition] = [randomUUID(), randomUUID()];
    const money = { agreed_cents: 92_999, net_cents: 85_600, cbs_cents: 7_300, ibs_uf_cents: 50, ibs_mun_cents: 49, ipi_cents: 0, icms_st_cents: 0, payable_cents: 92_999, unadjusted_cents: 0 };
    const own = { tenant_id: A.tenantId, company_id: A.companyId };
    await adminCompanyScope(admin, A);
    await insert('company_establishments', { id: establishment, ...own, is_head_office: true, name: 'Matriz SINTETICO', cnpj: '11222333000181', time_zone: ZONE, created_by: 'teste' });
    await admin.query('BEGIN');
    await adminCompanyScope(admin, A, true);
    await insert('fiscal_price_compositions', { id: composition, ...own, establishment_id: establishment, origin_kind: 'venda', origin_id: goods.id, sales_document_id: goods.id, version: 1, mode: 'inclui',
      fact_date: '2027-01-05', known_at: '2027-01-05T12:00:00Z', engine_version: 'fiscal-engine:v2', rules: JSON.stringify([{ id: 'r', version: 1 }]), input: '{}', input_sha256: sha('entrada'),
      composition_hash: sha('conta'), line_count: 1, created_by: 'teste', ...money });
    await insert('fiscal_price_composition_lines', { ...own, composition_id: composition, line_index: 0, item_id: goods.lines[0]!.id, document_model: 'nfe', ...money,
      product_cents: 92_600, discount_cents: 10_000, freight_cents: 3_000, insurance_cents: 0, other_cents: 0 });
    await admin.query('COMMIT');

    /* Comissão: 5 % de 856,00 prevista; a da venda cancelada ficou estornada */
    const commission = (sale: VendaVendas, base: string, amount: string, status: string) => insert('commission_entries', { ...own, sale_id: sale.id, sale_number: sale.number, sale_issue_date: sale.issue_date,
      sale_item_id: sale.lines[0]!.id, item_id: mesa, salesperson_id: seller, kind: 'comissao', base_mode: 'faturamento', base, percent_bp: 500, amount, status, owner_id: 'u-ana' });
    await adminCompanyScope(admin, A);
    await commission(goods, '856.00', '42.80', 'prevista');
    await commission(cancelled, '200.00', '10.00', 'estornada');

    /* Estoque: 10 peças a 30,00; saem 2 na venda e 1 no caixa */
    const location = (await database.withTenantScope(A, (tx) => stock.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
    const move = async (day: string, request: Pick<StockMovementRequest, 'kind' | 'qtyMilli'> & Partial<StockMovementRequest>) => {
      const [movement] = await database.withTenantScope(A, (tx) => stock.post(tx, A, 'teste', [{ productId: mesa, locationId: location, lotId: null, origin: { kind: 'venda', id: goods.id }, effectKey: `mesmo:${randomUUID()}`, reason: 'SINTETICO', ...request } as StockMovementRequest]));
      await admin.query('BEGIN');
      await adminCompanyScope(admin, A, true);
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER USER');
      await admin.query('UPDATE public.inventory_stock_movements SET created_at = $2 WHERE id = $1', [movement!.id, noon(day)]);
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    };
    await move('2027-01-02', { kind: 'entry', qtyMilli: 10_000, valueCents: 30_000, origin: { kind: 'teste', id: randomUUID() } });
    await move('2027-01-05', { kind: 'sale_output', qtyMilli: 2_000 });
    await move('2027-01-06', { kind: 'pos_sale', qtyMilli: 1_000, origin: { kind: 'venda', id: till.id } });

    /* Financeiro: recebido 600,00, pago 300,00, 150,01 que vence no sábado 09/01 e 250,00 que vence dia 20 */
    const account = async (scope: EstoqueScope, cents: number) => (await database.withTenantScope(scope, (tx) => setup.saveBankAccount(tx, scope, { name: 'Conta SINTETICO', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: cents }, ACTOR.actorId))).id;
    const bank = await account(A, 50_000);
    await title(A, { direction: 'receber', party: client, cents: 60_000, due: '2027-01-05', account: bank });
    await title(A, { direction: 'receber', party: client, cents: 15_001, due: '2027-01-09' });
    await title(A, { direction: 'receber', party: client, cents: 25_000, due: '2027-01-20' });
    await title(A, { direction: 'pagar', party: client, cents: 30_000, due: '2027-01-11', account: bank });

    /* Empresa B: nada disto pode aparecer na A */
    const [otherClient, otherItem] = [randomUUID(), await createCatalogProduct(admin, B, { name: 'Outra' })];
    await gravarClientes(admin, B, [otherClient]);
    await gravarVendas(admin, B, { vendas: [{ ...venda(1, '2027-01-05', otherItem, 7_777), party_id: otherClient, salesperson_id: null }] });
    await title(B, { direction: 'receber', party: otherClient, cents: 7_777, due: '2027-01-05', account: await account(B, 100) });

    const executor = postgresReportReadExecutor(database);
    const timeZoneOf = postgresCompanyTimeZone(database);
    const stamp = '2026-12-01T00:00:00.000Z';
    context = await buildTestApp({}, {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      usersFallbackData: { users: [{ id: ownerId, email: 'dono-mesmo@exemplo.test', status: 'active', profile: { displayName: 'Dono SINTETICO' }, createdAt: stamp, updatedAt: stamp }] },
      companiesFallbackData: { companies: [{ id: A.companyId, tenantId: A.tenantId, slug: `mn-${A.companyId.slice(0, 8)}`, name: 'Empresa A SINTETICO', status: 'active', type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: {
        tenantMemberships: [{ actorId: ownerId, tenantId: A.tenantId, role: 'operator', status: 'active' }],
        companyMemberships: [{ actorId: ownerId, tenantId: A.tenantId, companyId: A.companyId, role: 'company_owner', status: 'active' }],
      },
      commissions: { store: drizzleCommissionStore(database) as never, receivables: createLedgerReceivablesAdapter(database) as never },
      financeTitles: { backend: defaultFinanceTitlesBackend(database) as FinanceTitlesBackend<unknown> },
      financeCashFlow: { backend: postgresCashFlowBackend(database) as never },
      financeDre: { backend: postgresDreBackend(database) as never },
      reportsLibrary: { executor, timeZoneOf },
      reportsOperationalSummary: { executor, timeZoneOf },
      reportsExports: { backend: postgresReportExportBackend(database), storage: new SemArmazenamento(), executor, timeZoneOf },
    });
    // O Início lê o fuso da empresa pelo banco do app, que no app de teste não tem conexão: aqui é o mesmo banco do resto.
    vi.spyOn(context.app.database, 'withTenantScope').mockImplementation(database.withTenantScope.bind(database) as typeof database.withTenantScope);
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(OWNER);
    // O crachá vale da véspera do sábado conferido até o dia 13.
    token = await new SignJWT({ tenantId: A.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId: A.tenantId, companyId: A.companyId }] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(ownerId).setIssuedAt(noon('2027-01-09')).setExpirationTime(noon('2027-01-13'))
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }, 240_000);

  afterEach(() => { vi.setSystemTime(noon(TODAY)); });
  // Sem limpeza linha a linha: os razões são só-inserção, o inquilino é aleatório e o banco é descartável.
  afterAll(async () => {
    await context?.close().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }, 60_000);

  describe('terça 12/01/2027', () => {
    let all: Everything;
    beforeAll(async () => { all = await readEverything(); }, 120_000);

    it.each(Object.entries(COMPARADOS) as Array<[NumeroComparado, number]>)('%s = %i em cada lugar onde aparece', (key, expected) => {
      const places = PLACES[key](all);
      expect(places.length).toBeGreaterThan(0);
      expect(Object.fromEntries(places)).toEqual(Object.fromEntries(places.map(([where]) => [where, expected])));
    });

    it('a margem usa o mesmo faturamento e o mesmo custo dos relatórios deles', () => {
      const [revenue, cost] = [all.vendas[0]![1].totals.faturamentoLiquidoCents!, all.cmv[0]![1].totals.cmvCents!];
      expect(all.indicadores.totals.margem_bruta_gerencial_bp).toBe(Math.round(((revenue - cost) * 10_000) / revenue));
    });
  });

  it.each([['2027-01-10', 'domingo', 0, 0, 0], ['2027-01-11', 'segunda', 15_001, 0, 0], ['2027-01-12', 'terça', 0, 15_001, 2_000]] as const)(
    'parcela de sábado 09/01 vista em %s (%s): previsto %i e vencido %i em todo lugar, inadimplência %i bp', async (day, _name, planned, overdue, rate) => {
      vi.setSystemTime(noon(day));
      const all = await readEverything(day);
      expect(Object.fromEntries(overduePlaces(all))).toEqual(Object.fromEntries(overduePlaces(all).map(([where]) => [where, overdue])));
      expect(Object.fromEntries(plannedPlaces(all))).toEqual(Object.fromEntries(plannedPlaces(all).map(([where]) => [where, planned])));
      expect(all.indicadores.totals.inadimplencia_bp).toBe(rate);
    }, 120_000);
});