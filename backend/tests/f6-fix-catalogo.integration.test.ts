import { createHash, randomInt, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { ReportDefinitionsService } from '../api/src/reports/builder/definitions.service.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { metricLookupOf, postgresReportReadExecutor, reportRunContextOf, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { postgresOperationalSummaryReader } from '../api/src/reports/indicators/operational-summary.reader.js';
import { OPERATIONAL_BLOCKS, summarizeOperational } from '../api/src/reports/indicators/operational-summary.service.js';
import { cashFlowReport } from '../api/src/reports/library/cash-flow.report.js';
import { operationalLists } from '../api/src/reports/library/operational-lists.report.js';
import { salesReport } from '../api/src/reports/library/sales.report.js';
import { stockMovementsReport } from '../api/src/reports/library/stock-movements.report.js';
import { postgresDefinitionsRepository } from '../api/src/reports/views/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { businessDateIn } from '../shared/src/report-period.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { AnyLibraryReport } from '../api/src/reports/engine/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F6-FIX-CATALOGO (R-F6-84) no Postgres real, como dz23_app com RLS forçado: as métricas que a revisão do catálogo achou sem
 * valor conferido à mão. As contas estão escritas ao lado de cada cenário. Dados SINTETICOS.
 *   T: parcelas pelo construtor (outubro de 2026).      X: saídas previstas do fluxo de caixa.
 *   S: estoque, compras, contratos e vendas.            F: faturas do período e catálogo do resumo operacional (relógio do banco).
 *   Z (outro inquilino): um pouco de cada; nunca aparece.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const TIME_ZONE = 'America/Sao_Paulo';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const OCTOBER = { from: '2026-10-01', to: '2026-10-31' };
const DECEMBER = { from: '2026-12-01', to: '2026-12-21' };
const ACTOR: FinanceActor = { actorId: 'u-fixcat', access: 'system', via: 'api' };
const OWNER: EffectiveAccess = { profileId: 'teste', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const lookup = metricLookupOf(METRIC_CATALOG);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describeWithDatabase('F6-FIX-CATALOGO: valores à mão das métricas do catálogo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const finance = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
  const setup = new DrizzleFinanceSetupRepository();
  const stock = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-21' });
  let database: DatabaseService;
  let definitions: ReportDefinitionsService<DatabaseTransaction>;
  let T: EstoqueScope;
  let X: EstoqueScope;
  let S: EstoqueScope;
  let F: EstoqueScope;
  let Z: EstoqueScope;
  let number = 100;
  const next = () => (number += 1);
  const inCompany = <R>(scope: EstoqueScope, work: (tx: DatabaseTransaction) => Promise<R>) => database.withTenantScope(scope, work);

  async function insert(scope: EstoqueScope, table: string, values: Record<string, unknown>): Promise<string> {
    const row = { id: randomUUID(), tenant_id: scope.tenantId, company_id: scope.companyId, ...values };
    await adminCompanyScope(admin, scope);
    const columns = Object.keys(row);
    await admin.query(`INSERT INTO public.${table} (${columns.map((name) => `"${name}"`).join(', ')}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`, Object.values(row));
    return row.id;
  }
  const party = (scope: EstoqueScope) => insert(scope, 'parties', { kind: 'pj', roles: ['customer', 'supplier'], name: 'Pessoa SINTETICO Ltda', document_kind: 'cnpj',
    document_value: `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`, owner_id: 'dono', created_by: 'teste:fixcat', updated_by: 'teste:fixcat' });

  /** Título com uma ou mais parcelas, pelo serviço do Financeiro. Devolve os ids das parcelas. */
  async function title(scope: EstoqueScope, partyId: string, input: { direction: 'receber' | 'pagar'; competence: string; parcels: Array<[due: string, cents: number]> }): Promise<string[]> {
    const document = await inCompany(scope, (tx) => finance.createDocument(tx, ACTOR, scope, {
      direction: input.direction, partyId, description: 'Título SINTETICO', competenceDate: input.competence, origin: 'manual', ownerId: ACTOR.actorId,
      allocations: [{ categoryId: defaultCategoryId(scope, input.direction === 'receber' ? 'servicos' : 'aluguel'), amountCents: input.parcels.reduce((sum, [, cents]) => sum + cents, 0) }],
      installments: input.parcels.map(([dueDate, amountCents]) => ({ dueDate, amountCents })), idempotencyKey: `fixcat-titulo-${randomUUID()}`,
    }));
    return document.installments.map((installment) => installment.id);
  }
  const settle = (scope: EstoqueScope, bankAccountId: string, installmentId: string, paidOn: string, principalCents: number) => inCompany(scope, (tx) => finance.settle(tx, ACTOR, scope,
    { installmentId, paidOn, bankAccountId, method: 'pix', principalCents, source: 'manual', idempotencyKey: `fixcat-baixa-${randomUUID()}` }));
  const cancel = (scope: EstoqueScope, ...installmentIds: string[]) => inCompany(scope, (tx) => finance.cancelInstallments(tx, ACTOR, scope, { installmentIds, reason: 'Cancelada SINTETICO' }));
  const renegotiate = (scope: EstoqueScope, installmentIds: string[], parcels: Array<[due: string, cents: number]>) => inCompany(scope, (tx) => finance.renegotiate(tx, ACTOR, scope,
    { installmentIds, adjustmentCents: 0, reason: 'Acordo SINTETICO', installments: parcels.map(([dueDate, amountCents]) => ({ dueDate, amountCents })), idempotencyKey: `fixcat-reneg-${randomUUID()}` }));

  /** Mexe no razão de estoque (só-inserção) com o gatilho desligado só nesta transação. */
  async function onMovements(scope: EstoqueScope, statement: string, values: unknown[]): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
      expect((await admin.query(statement, values)).rowCount).toBe(1);
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }
  async function move(scope: EstoqueScope, at: string, request: Omit<StockMovementRequest, 'effectKey' | 'reason' | 'origin' | 'lotId'>): Promise<void> {
    const [row] = await inCompany(scope, (tx) => stock.post(tx, scope, 'semeio-fixcat', [{ lotId: null, origin: { kind: 'teste', id: randomUUID() }, reason: 'SINTETICO', effectKey: `fixcat:${randomUUID()}`, ...request }]));
    await onMovements(scope, 'UPDATE public.inventory_stock_movements SET created_at = $2::timestamptz WHERE id = $1::uuid', [row!.id, at]);
  }

  async function receipt(scope: EstoqueScope, supplierId: string, locationId: string, status: 'confirmado' | 'em_conferencia' | 'cancelado', at: string,
    lines: Array<{ productId: string; qty: string; unit: string; factor: string; stockQty: string; costCents: number }>): Promise<void> {
    const goods = lines.reduce((sum, line) => sum + line.costCents, 0);
    const id = await insert(scope, 'purchase_receipts', { supplier_party_id: supplierId, location_id: locationId, status, goods_cents: goods, total_cost_cents: goods,
      idempotency_key: `fixcat-receb-${randomUUID()}`, request_fingerprint: sha(at), created_by: 'u-fixcat',
      ...(status === 'confirmado' ? { confirm_idempotency_key: `fixcat-conf-${randomUUID()}`, confirm_fingerprint: sha(at), confirmed_at: at, confirmed_by: 'u-fixcat' } : {}),
      ...(status === 'cancelado' ? { cancelled_at: at, cancelled_by: 'u-fixcat', cancel_reason: 'Cancelado SINTETICO' } : {}) });
    for (const [index, line] of lines.entries()) {
      await insert(scope, 'purchase_receipt_lines', { receipt_id: id, line_no: index + 1, product_id: line.productId, qty: line.qty, purchase_unit: line.unit, conversion_factor: line.factor,
        stock_qty: line.stockQty, unit_price_cents: Math.round(line.costCents / Number(line.qty)), product_cents: line.costCents, cost_cents: line.costCents, created_by: 'u-fixcat' });
    }
  }

  async function contract(scope: EstoqueScope, partyId: string, billings: Array<[competence: string, status: 'gerada' | 'cancelada']>, deleted = false): Promise<void> {
    const id = await insert(scope, 'sales_contracts', { number: next(), party_id: partyId, status: 'ativo', billing_frequency: 'mensal', billing_day: 10, start_date: '2026-01-01', end_mode: 'sem_fim',
      payment_method: 'pix', activated_at: '2026-01-01T12:00:00Z', owner_id: 'u-fixcat', created_by: 'teste:fixcat', updated_by: 'teste:fixcat', ...(deleted ? { deleted_at: '2026-10-20T12:00:00Z' } : {}) });
    for (const [competence, status] of billings) {
      await insert(scope, 'sales_contract_billings', { contract_id: id, competence, due_date: `${competence}-10`, amount: '330.00', status, created_by: 'teste:fixcat', updated_by: 'teste:fixcat' });
    }
  }

  const scopeOf = (scope: EstoqueScope, now = NOW) => reportScopeOf({ ...scope, actorId: ACTOR.actorId, access: OWNER, memberBusinessUnitIds: [], timeZone: TIME_ZONE, now });
  const library = (report: unknown, scope: EstoqueScope, period: { from: string; to: string }, now = NOW) =>
    runReport(report as AnyLibraryReport, scopeOf(scope, now), { preset: 'personalizado', ...period }, { executor: postgresReportReadExecutor(database), now: () => now, metricLookup: lookup });
  const builder = (scope: EstoqueScope, dataset: string, dimensions: string[], measures: string[], period: { from: string; to: string }) =>
    definitions.preview(scopeOf(scope), { definition: { dataset, dimensions, measures, period } });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    definitions = new ReportDefinitionsService({ repository: postgresDefinitionsRepository(database), now: () => NOW, run: { executor: postgresReportReadExecutor(database), metricLookup: lookup } });
    [T, X, S, F] = (await createTenantWithCompanies(admin, 'fixcat', 4)).scopes as [EstoqueScope, EstoqueScope, EstoqueScope, EstoqueScope];
    [Z] = (await createTenantWithCompanies(admin, 'fixcatz', 1)).scopes as [EstoqueScope];
    for (const scope of [T, X, F, Z]) await inCompany(scope, (tx) => provisionFinanceDefaults(tx, scope));
  }, 120_000);

  // Os razões são só-inserção e o inquilino é aleatório: o banco descartável é apagado no fim da tarefa.
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  const account = async (scope: EstoqueScope) => (await inCompany(scope, (tx) => setup.saveBankAccount(tx, scope, { name: 'Conta SINTETICO', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 100_000 }, ACTOR.actorId))).id;

  it('parcelas pelo construtor: valor, em aberto e quantidade; cancelada, renegociada e fora do período não entram', async () => {
    const person = await party(T);
    const bank = await account(T);
    const [partial] = await title(T, person, { direction: 'receber', competence: '2026-10-05', parcels: [['2026-11-05', 30_000], ['2026-12-05', 20_000]] });
    await settle(T, bank, partial!, '2026-10-20', 12_000); // paga em parte: faltam 18000
    const [paid] = await title(T, person, { direction: 'receber', competence: '2026-10-10', parcels: [['2026-10-15', 10_000]] });
    await settle(T, bank, paid!, '2026-10-15', 10_000);
    await title(T, person, { direction: 'pagar', competence: '2026-10-31', parcels: [['2026-11-20', 25_000]] });
    await cancel(T, (await title(T, person, { direction: 'receber', competence: '2026-10-12', parcels: [['2026-11-12', 7_000]] }))[0]!);
    // O título novo do acordo nasce com a competência do dia do acordo (hoje), fora de outubro.
    await renegotiate(T, await title(T, person, { direction: 'receber', competence: '2026-10-12', parcels: [['2026-11-12', 9_000]] }), [['2027-01-10', 9_000]]);
    await title(T, person, { direction: 'receber', competence: '2026-09-30', parcels: [['2026-10-30', 5_555]] });
    await title(T, person, { direction: 'receber', competence: '2026-11-01', parcels: [['2026-11-30', 4_444]] });
    await title(Z, await party(Z), { direction: 'receber', competence: '2026-10-05', parcels: [['2026-11-05', 777_700]] });

    const result = await builder(T, 'titulos_financeiros', ['direcao'], ['valor_parcelas', 'em_aberto', 'parcelas_quantidade'], OCTOBER);
    // Receber: 30000 + 20000 + 10000 = 60000; em aberto 18000 + 20000 + 0 = 38000; 3 parcelas. Pagar: 25000, 25000, 1.
    expect(Object.fromEntries(result.rows.map((row) => [String(row.direcao), [row.valor_parcelas, row.em_aberto, row.parcelas_quantidade]])))
      .toEqual({ receber: [60_000, 38_000, 3], pagar: [25_000, 25_000, 1] });
    expect(result.totals).toEqual({ valor_parcelas: 85_000, em_aberto: 63_000, parcelas_quantidade: 4 });
    expect(result.metrics).toEqual(['titulos_valor', 'titulos_em_aberto', 'titulos_quantidade']);
  });

  it('fluxo previsto de saídas: só o que falta pagar, pela data prevista (fim de semana vai ao próximo dia útil)', async () => {
    const now = new Date('2026-10-20T15:00:00.000Z');
    const person = await party(X);
    const bank = await account(X);
    await title(X, person, { direction: 'pagar', competence: '2026-10-01', parcels: [['2026-10-28', 25_000]] });
    const [partial] = await title(X, person, { direction: 'pagar', competence: '2026-10-01', parcels: [['2026-10-30', 40_000]] });
    await settle(X, bank, partial!, '2026-10-15', 18_000); // faltam 22000
    await title(X, person, { direction: 'pagar', competence: '2026-10-01', parcels: [['2026-10-25', 1_000]] }); // domingo → segunda 26/10
    await title(X, person, { direction: 'pagar', competence: '2026-10-01', parcels: [['2026-10-31', 6_000]] }); // sábado → novembro, fora
    await title(X, person, { direction: 'pagar', competence: '2026-10-01', parcels: [['2026-10-10', 3_000]] }); // já vencida, fora do previsto
    await title(X, person, { direction: 'pagar', competence: '2026-10-01', parcels: [['2026-11-10', 8_000]] }); // fora do período
    await title(X, person, { direction: 'receber', competence: '2026-10-01', parcels: [['2026-10-29', 50_000]] });
    await cancel(X, (await title(X, person, { direction: 'pagar', competence: '2026-10-01', parcels: [['2026-10-29', 9_999]] }))[0]!);

    const result = await library(cashFlowReport, X, OCTOBER, now);
    // Saídas previstas: 25000 + (40000 − 18000) + 1000 = 48000. Saldo: 100000 − 18000.
    expect(result.totals).toEqual({ fluxo_entradas_realizadas: 0, fluxo_saidas_realizadas: 18_000, fluxo_previsto_entradas: 50_000, fluxo_previsto_saidas: 48_000, saldo_contas: 82_000 });
  });

  it('estoque pelo construtor: o movimento anterior à abertura aparece e não soma de novo; quantidade e valor iguais aos da biblioteca (R-F6-84 d)', async () => {
    const productId = await createCatalogProduct(admin, S, { name: 'Farinha' });
    const locationId = (await inCompany(S, (tx) => stock.resolveDefaultSalesLocation(tx, S, 'semeio', null))).id;
    // Antes da F5: entrada de 7,000 sem depósito e sem valor. A abertura recolocou o mesmo saldo de 7,000, com valor.
    await onMovements(S, `INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, reason, created_by, created_at)
      VALUES ($1, $2, $3, $4, 'entry', 7.000, 0, 7.000, 'Antigo SINTETICO', 'teste:fixcat', '2026-12-01T12:00:00Z')`, [randomUUID(), S.tenantId, S.companyId, productId]);
    await move(S, '2026-12-02T12:00:00Z', { kind: 'opening_balance', productId, locationId, qtyMilli: 7_000, valueCents: 7_000 });
    await move(S, '2026-12-03T12:00:00Z', { kind: 'purchase_receipt', productId, locationId, qtyMilli: 3_000, valueCents: 5_000 });
    await move(S, '2026-12-05T12:00:00Z', { kind: 'sale_output', productId, locationId, qtyMilli: 4_000 });

    const result = await builder(S, 'movimentos_estoque', ['tipo'], ['quantidade_movimentada', 'valor_estoque'], DECEMBER);
    // Saldo 10,000 a 12000 → médio 1200; a saída de 4,000 custa 4800. Quantidade: 7 + 3 − 4 = 6,000. Valor: 7000 + 5000 − 4800 = 7200.
    expect(Object.fromEntries(result.rows.map((row) => [String(row.tipo), [row.quantidade_movimentada, row.valor_estoque]])))
      .toEqual({ entry: [0, 0], opening_balance: [7_000, 7_000], purchase_receipt: [3_000, 5_000], sale_output: [-4_000, -4_800] });
    expect(result.totals).toEqual({ quantidade_movimentada: 6_000, valor_estoque: 7_200 });
    expect((await library(stockMovementsReport, S, DECEMBER)).totals).toMatchObject({ movimentacoes_estoque_total: 4, movimentacoes_estoque_quantidade_variacao: 6_000, estoque_valor_movimentado: 7_200 });
    const byLocation = await builder(S, 'movimentos_estoque', ['deposito'], ['quantidade_movimentada'], DECEMBER);
    expect(byLocation.rows.find((row) => row.deposito === 'Sem depósito (movimento antigo)')).toMatchObject({ quantidade_movimentada: 0 });
  });

  it('compras pelo construtor: quantidade em unidade de estoque e cada recebimento confirmado uma vez', async () => {
    const supplier = await party(S);
    const [a, b] = [await createCatalogProduct(admin, S, { name: 'Leite' }), await createCatalogProduct(admin, S, { name: 'Café' })];
    const locationId = (await inCompany(S, (tx) => stock.resolveDefaultSalesLocation(tx, S, 'semeio', null))).id;
    const unit = (productId: string, qty: string, costCents: number) => ({ productId, qty, unit: 'UN', factor: '1', stockQty: qty, costCents });
    // Duas linhas no mesmo recebimento: 10 un + 2 caixas de 12 (24 un).
    await receipt(S, supplier, locationId, 'confirmado', '2026-10-05T12:00:00Z', [unit(a, '10', 50_000), { productId: b, qty: '2', unit: 'CX', factor: '12', stockQty: '24', costCents: 10_000 }]);
    await receipt(S, supplier, locationId, 'confirmado', '2026-10-31T23:30:00-03:00', [unit(a, '4.5', 9_000)]); // último minuto de outubro em Brasília
    await receipt(S, supplier, locationId, 'confirmado', '2026-11-01T00:30:00-03:00', [unit(a, '50', 5_000)]);
    await receipt(S, supplier, locationId, 'em_conferencia', '2026-10-06T12:00:00Z', [unit(a, '99', 9_900)]);
    await receipt(S, supplier, locationId, 'cancelado', '2026-10-07T12:00:00Z', [unit(a, '88', 8_800)]);

    const total = await builder(S, 'compras_recebimentos', [], ['quantidade_recebida', 'recebimentos_quantidade'], OCTOBER);
    // 10 + 24 + 4,5 = 38,500 un em 2 recebimentos (3 linhas).
    expect(total.totals).toEqual({ quantidade_recebida: 38_500, recebimentos_quantidade: 2 });
    const byProduct = await builder(S, 'compras_recebimentos', ['produto'], ['quantidade_recebida', 'recebimentos_quantidade'], OCTOBER);
    expect(Object.fromEntries(byProduct.rows.map((row) => [String(row.produto).split(' ')[0], [row.quantidade_recebida, row.recebimentos_quantidade]]))).toEqual({ Leite: [14_500, 2], Café: [24_000, 1] });
    expect(byProduct.totals).toEqual({ quantidade_recebida: 38_500, recebimentos_quantidade: 2 });
  });

  it('cobranças de contratos pelo construtor: cancelada, de contrato excluído e de outro mês não contam', async () => {
    const person = await party(S);
    await contract(S, person, [['2026-09', 'gerada'], ['2026-10', 'gerada'], ['2026-11', 'cancelada']]);
    await contract(S, person, [['2026-10', 'gerada'], ['2026-11', 'gerada'], ['2026-12', 'gerada']]);
    await contract(S, person, [['2026-10', 'gerada'], ['2026-11', 'gerada']], true); // excluído
    const result = await builder(S, 'contratos', ['competencia'], ['cobrancas_quantidade'], { from: '2026-10-01', to: '2026-11-30' });
    expect(Object.fromEntries(result.rows.map((row) => [String(row.competencia), row.cobrancas_quantidade]))).toEqual({ '2026-10': 2, '2026-11': 1 });
    expect(result.totals).toEqual({ cobrancas_quantidade: 3 });
  });

  it('faturamento: por item no construtor é sem frete e outros custos; o da venda, na biblioteca, continua com eles (R-F6-78, R-F6-84 e)', async () => {
    const itemId = await createCatalogProduct(admin, S, { name: 'Mesa' });
    const partyId = await party(S);
    await inCompany(S, (tx) => new DrizzleSalesRepository(database).create(tx, S, { kind: 'venda', number: next(), status: 'confirmada', partyId, ownerId: 'u-ana', issueDate: '2026-10-08',
      items: [{ itemId, description: 'Mesa SINTETICO', quantity: '2', unitPriceCents: 25_000 }], freightCents: 1_500, otherCostsCents: 500 } as SalesDocumentDraft, 'teste:fixcat'));
    // Itens: 2 × 25000 = 50000. Total da venda: 50000 + 1500 + 500 = 52000.
    const result = await builder(S, 'vendas_itens', [], ['faturamento_liquido'], OCTOBER);
    expect(result.totals).toEqual({ faturamento_liquido: 50_000 });
    expect((await library(salesReport, S, OCTOBER)).totals).toMatchObject({ faturamentoCents: 52_000, vendas: 1 });
    expect(result.metrics).toEqual(['vendas_itens_faturamento']);
    expect(lookup('vendas_itens_faturamento').formula).toMatch(/soma dos itens vendidos, sem frete e outros custos/iu);
  });

  it('faturas do período contam também as canceladas e as renegociadas (as antigas e as novas); serviços e kits do catálogo', async () => {
    const now = new Date();
    const today = businessDateIn(now, TIME_ZONE);
    const later = new Date(Date.parse(`${today}T12:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10);
    const person = await party(F);
    await title(F, person, { direction: 'receber', competence: today, parcels: [[later, 10_000], [later, 10_000], [later, 10_000]] }); // 3
    await cancel(F, (await title(F, person, { direction: 'receber', competence: today, parcels: [[later, 5_000]] }))[0]!); // 1 cancelada
    // 2 antigas viram 3 novas: contam as 5.
    await renegotiate(F, await title(F, person, { direction: 'pagar', competence: today, parcels: [[later, 6_000], [later, 6_000]] }), [[later, 4_000], [later, 4_000], [later, 4_000]]);
    for (const name of ['Corte', 'Barba', 'Escova']) await createCatalogProduct(admin, F, { name, type: 'servico' });
    await adminCompanyScope(admin, F);
    await admin.query('UPDATE public.catalog_items SET active = false WHERE tenant_id = $1 AND company_id = $2 AND name = $3', [F.tenantId, F.companyId, 'Escova SINTETICO']);
    await createCatalogProduct(admin, F, { name: 'Pente' });
    await insert(F, 'catalog_items', { type: 'kit', kit_pricing: 'soma', name: 'Cesta SINTETICO', sku: `KIT-${randomUUID()}`, sale_price: '10.00', owner_id: 'dono' });

    const period = { from: new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10), to: today };
    const scope = scopeOf(F, now);
    const summary = await postgresReportReadExecutor(database).run({ ...F, businessUnitIds: scope.businessUnitIds, statementTimeoutMs: 15_000 }, (snapshot) =>
      summarizeOperational({ ctx: reportRunContextOf(scope, snapshot, now), period, enabledBlocks: new Set(OPERATIONAL_BLOCKS), reader: postgresOperationalSummaryReader }));
    // 3 abertas + 1 cancelada + 2 renegociadas + 3 novas = 9.
    expect(summary.blocks.financeiro!.periodTitlesCount).toBe(9);
    // 3 serviços (um inativo) + 1 produto + 1 kit; ativos: 2 + 1 + 1.
    expect(summary.blocks.produtos).toMatchObject({ totalCount: 5, activeCount: 4, productsCount: 1, servicesCount: 3 });
    const listOf = (key: string) => operationalLists.find((report) => report.key === key)!;
    const invoices = await library(listOf('contas_do_periodo'), F, period, now);
    expect([invoices.totals.operacional_faturas_periodo, invoices.page?.total]).toEqual([9, 9]);
    expect((await library(listOf('catalogo_itens'), F, period, now)).totals).toMatchObject({ operacional_catalogo_servicos: 3 });
  });
});
