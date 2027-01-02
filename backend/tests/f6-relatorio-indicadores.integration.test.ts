import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryAnalyticsService, postgresInventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { INDICATORS_METRICS } from '../api/src/reports/catalog/metrics/indicadores.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { REPORT_CHECKS } from '../api/src/reports/reconciliation/raw-totals.reader.js';
import { metricLookupOf, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { cmvReport } from '../api/src/reports/library/cmv.report.js';
import { createKpisReport, hundredthsToDays, hundredthsToMilli } from '../api/src/reports/library/kpis.report.js';
import { salesReport } from '../api/src/reports/library/sales.report.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { KpiRow } from '../api/src/reports/library/kpis.report.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F6-C6 no Postgres REAL (banco descartável dz23_f6_c6, todas as migrações; leituras como dz23_app com RLS forçado). Os
 * indicadores rodam PELO MOTOR da B2 (`runReport` + `postgresReportReadExecutor`: UMA transação READ ONLY REPEATABLE READ) com
 * as fontes REAIS: relatórios da C5 (vendas) e da C2 (CMV), da C3 (contratos), o adaptador da F5-B7 (giro e cobertura) e o
 * leitor do financeiro.
 *
 * Cenário fechado do plano (empresa A, fuso America/Sao_Paulo, "agora" 21/12/2026 12h, período 2026-12-01..2026-12-21):
 *   - vendas (o cenário da C5): V1 50000 (Vendas) + PDV 12000 (espelhado em Vendas, conta uma vez) = faturamento 62000 em 2
 *     vendas; V2 20000 cancelada; V0 40000 em 15/11;
 *   - estoque (o cenário da C2/ADR-0007 no razão real): CMV 5500 + 1100 + 2200 − 5500 = 3300;
 *   - a receber, com vencimento no período: R1 30000 (pago), C1 15000 (vencido em aberto), D1 55000 (vence 21/12, ainda não
 *     vencido) = 100000; título cancelado G 7777 fora; baixas a receber do período: R1 30000 em 10 dias e R2 70000 em 40
 *     dias (R2 vence em 30/11, fora do vencimento do período); baixa estornada E 5000 fora; adiantamento F 8000 fora da média;
 *     baixas SEM dinheiro (R-F6-84 b), fora da média: devolução de 50000 em 29 dias e retenção de 10000 no dia da emissão;
 *   - a pagar: P1 20000 em 15 dias e P2 20000 em 45 dias; devolução de compra de 40000 no dia da emissão, fora da média;
 *   - contrato mensal ativo de R$ 300,00 → 30000.
 *   Esperado: ticket 31000, margem sem base (nenhum item vendido tem custo lançado; o CMV é de outro produto), inadimplência 1500 bp, PMR 31, PMP 30.
 *   Empresa B (mesmo inquilino): um título a receber vencido de 5000 e nada mais — nunca aparece na A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const TIME_ZONE = 'America/Sao_Paulo';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const PERIOD = { from: '2026-12-01', to: '2026-12-21' } as const;
const CATALOG = [...METRIC_CATALOG, ...INDICATORS_METRICS.filter((metric) => !METRIC_CATALOG.some((existing) => existing.key === metric.key))];
const LOOKUP = metricLookupOf(CATALOG);
const report = createKpisReport({ metricLookup: LOOKUP });

const access = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const view = (resource: EffectiveAccess['grants'][number]['resource']) => ({ resource, actions: ['view' as const], ownOnly: false });
const OWNER = access([], true);
const FINANCEIRO = access([view('reports'), view('finance_receivables'), view('finance_payables'), view('bank_accounts'), view('sales'), view('pos'), view('contracts')]);
const GERENTE = access([view('reports'), view('finance_receivables'), view('finance_payables'), view('sales'), view('pos'), view('contracts'),
  { resource: 'inventory', actions: ['view', 'edit'], ownOnly: false }]);

const rowOf = (rows: KpiRow[], key: string): KpiRow => rows.find((row) => row.indicador === key)!;

describeWithDatabase('F6-C6: indicadores no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  const ids: Record<string, string> = {};
  let number = 9000;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-21' });
  let keyCount = 0;

  function run(scope: EstoqueScope, options: { access?: EffectiveAccess; actorId?: string; units?: string[]; query?: Record<string, unknown>; now?: Date } = {}) {
    const now = options.now ?? NOW;
    const reportScope = reportScopeOf({ ...scope, actorId: options.actorId ?? 'u-dono', access: options.access ?? OWNER, memberBusinessUnitIds: options.units ?? [],
      timeZone: TIME_ZONE, now });
    return runReport(report, reportScope, { preset: 'personalizado', ...PERIOD, ...(options.query ?? {}) },
      { executor: postgresReportReadExecutor(database), now: () => now, metricLookup: LOOKUP });
  }

  async function sale(scope: EstoqueScope, draft: Partial<SalesDocumentDraft> & Pick<SalesDocumentDraft, 'issueDate' | 'items'>, cancel = false): Promise<string> {
    number += 1;
    const repository = new DrizzleSalesRepository(database);
    return database.withTenantScope(scope, async (tx) => {
      const created = await repository.create(tx, scope, {
        kind: 'venda', number, status: 'confirmada', partyId: ids.clienteA!, ownerId: 'u-ana', ...draft,
      } as SalesDocumentDraft, 'teste:f6c6');
      if (cancel) await repository.transition(tx, scope, created.id, 'cancelada', 'teste:f6c6', 'Cancelada no cenário SINTETICO');
      return created.id;
    });
  }

  async function posSale(input: { at: string; productId: string; totalCents: number }): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [ids.u1]);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, vendor, discount, subtotal, total, status,
        discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, $5, NULL, 0, $6, $6, 'concluida', 0, $7, $7, 0, $8, 'teste:f6c6')`,
    [id, A.tenantId, A.companyId, ids.shift, ids.terminal, (input.totalCents / 100).toFixed(2), input.totalCents, input.at]);
    await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents)
      VALUES ($1, $2, $3, $4, $5, 'Parafuso SINTETICO', '1.000', $6, $7, 0, 0)`,
    [randomUUID(), A.tenantId, A.companyId, id, input.productId, (input.totalCents / 100).toFixed(2), input.totalCents]);
    await admin.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents) VALUES ($1, $2, $3, $4, 'dinheiro', $5, $6)`,
      [randomUUID(), A.tenantId, A.companyId, id, (input.totalCents / 100).toFixed(2), input.totalCents]);
    return id;
  }

  const post = (phase: string, requests: Array<Omit<StockMovementRequest, 'effectKey' | 'reason'>>) => database.withTenantScope(A, (tx) => ledger.post(tx, A, 'semeio-c6',
    requests.map((request) => ({ ...request, effectKey: `c6i:${phase}:${keyCount += 1}`, reason: 'SINTETICO F6-C6' }))));

  /** Data os movimentos de uma fase (o razão grava o instante do relógio; o cenário precisa de dezembro). */
  async function datePhase(phase: string, instant: string): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('UPDATE public.inventory_stock_movements SET created_at = $3::timestamptz WHERE tenant_id = $1 AND company_id = $2 AND effect_key LIKE $4',
        [A.tenantId, A.companyId, instant, `c6i:${phase}:%`]);
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  /** Título com uma parcela (documento, rateio e parcela numa transação, como o serviço do financeiro grava). Devolve a parcela. */
  async function title(scope: EstoqueScope, input: { direction: 'receber' | 'pagar'; competence: string; due: string; cents: number }): Promise<string> {
    const documentId = randomUUID();
    const installmentId = randomUUID();
    const categoryId = scope === A ? (input.direction === 'receber' ? ids.catReceitaA! : ids.catDespesaA!) : ids.catReceitaB!;
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, description, competence_date, total_cents, installments_count, owner_id, created_by)
        VALUES ($1, $2, $3, $4, 'Título SINTETICO F6-C6', $5::date, $6, 1, 'u-dono', 'teste:f6c6')`, [documentId, scope.tenantId, scope.companyId, input.direction, input.competence, input.cents]);
      await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by)
        VALUES ($1, $2, $3, 1, $4, $5, 'teste:f6c6')`, [scope.tenantId, scope.companyId, documentId, categoryId, input.cents]);
      await admin.query(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by)
        VALUES ($1, $2, $3, $4, 1, $5::date, $6, 'u-dono', 'teste:f6c6')`, [installmentId, scope.tenantId, scope.companyId, documentId, input.due, input.cents]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await adminCompanyScope(admin, scope);
    return installmentId;
  }

  async function settle(scope: EstoqueScope, installmentId: string, paidOn: string, cents: number, reversalOf?: string, noCash?: 'devolucao' | 'retencao'): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.fin_settlements (id, tenant_id, company_id, installment_id, kind, reversal_of, paid_on, bank_account_id, principal_cents, total_cents,
        method, source, reason, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, $9, $11, $12, $10, 'teste:f6c6')`,
    [id, scope.tenantId, scope.companyId, installmentId, reversalOf ? 'estorno' : 'baixa', reversalOf ?? null, paidOn, noCash ? null : scope === A ? ids.bankA : ids.bankB, cents,
      reversalOf ? 'Estorno SINTETICO F6-C6' : null, noCash ? 'outro' : 'pix', noCash ?? 'manual']);
    return id;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'f6c6', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    ids.u1 = await createBusinessUnit(admin, A, `C6U1${randomUUID().slice(0, 4).toUpperCase()}`);
    ids.p1 = await createCatalogProduct(admin, A, { name: 'Parafuso' });
    ids.p2 = await createCatalogProduct(admin, A, { name: 'Porca' });
    ids.P = await createCatalogProduct(admin, A, { name: 'Produto P' });
    ids.Q = await createCatalogProduct(admin, A, { name: 'Produto Q' });
    ids.item = await createCatalogProduct(admin, A, { name: 'Mensalidade', type: 'servico' });
    ids.clienteA = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer']::text[], 'Cliente SINTETICO', 'dono', 'teste:f6c6', 'teste:f6c6')`, [ids.clienteA, A.tenantId, A.companyId]);

    // Vendas (o cenário da C5): V1 50000, o espelho da venda do PDV (origem pdv), V2 cancelada, V0 em novembro.
    ids.v1 = await sale(A, { issueDate: '2026-12-05', items: [
      { itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '2', unitPriceCents: 15000 },
      { itemId: ids.p2!, description: 'Porca SINTETICO', quantity: '1', unitPriceCents: 20000 }] });
    ids.mirror = await sale(A, { issueDate: '2026-12-06', origin: 'pdv', ownerId: 'sistema:pdv', internalNotes: '{"pdvSaleId":"SINTETICO"}',
      items: [{ itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '1', unitPriceCents: 12000 }] });
    ids.v2 = await sale(A, { issueDate: '2026-12-07', items: [{ itemId: ids.p2!, description: 'Porca SINTETICO', quantity: '1', unitPriceCents: 20000 }] }, true);
    ids.v0 = await sale(A, { issueDate: '2026-11-15', items: [{ itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '1', unitPriceCents: 40000 }] });

    // Caixa: terminal, turno e a venda de 06/12 12h em Brasília.
    ids.terminal = randomUUID();
    ids.shift = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [ids.u1]);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Caixa SINTETICO', $4, 'teste:f6c6', 'teste:f6c6')`, [ids.terminal, A.tenantId, A.companyId, `C6-${ids.terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, 'Bruno SINTETICO', 'fechado', 0, 0, '2026-12-06T11:00:00Z', 'u-bruno')`, [ids.shift, A.tenantId, A.companyId, ids.terminal]);
    ids.pos1 = await posSale({ at: '2026-12-06T15:00:00Z', productId: ids.p1!, totalCents: 12000 });

    // Estoque: o cenário da C2/ADR-0007 no razão real, datado em dezembro; Q no depósito da unidade U1.
    ids.main = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', null))).id;
    ids.store = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', ids.u1!))).id;
    const P = ids.P!;
    const main = ids.main!;
    await post('r1', [{ kind: 'purchase_receipt', productId: P, locationId: main, lotId: null, qtyMilli: 10_000, valueCents: 10_000, origin: { kind: 'teste', id: randomUUID() } }]);
    await post('r2', [{ kind: 'purchase_receipt', productId: P, locationId: main, lotId: null, qtyMilli: 10_000, valueCents: 12_000, origin: { kind: 'teste', id: randomUUID() } }]);
    await post('r3', [{ kind: 'purchase_receipt', productId: ids.Q!, locationId: ids.store!, lotId: null, qtyMilli: 5_000, valueCents: 5_000, origin: { kind: 'teste', id: randomUUID() } }]);
    const [saleOut] = await post('v1', [{ kind: 'sale_output', productId: P, locationId: main, lotId: null, qtyMilli: 5_000, origin: { kind: 'venda', id: randomUUID() } }]);
    await post('p1', [{ kind: 'pos_sale', productId: P, locationId: main, lotId: null, qtyMilli: 1_000, origin: { kind: 'venda', id: randomUUID() } }]);
    await post('e1', [{ kind: 'sale_reversal', productId: P, locationId: main, lotId: null, qtyMilli: 5_000, reversesMovementId: saleOut!.id, origin: { kind: 'venda_cancelada', id: randomUUID() } }]);
    await post('o1', [{ kind: 'service_order_consume', productId: P, locationId: main, lotId: null, qtyMilli: 2_000, origin: { kind: 'venda', id: randomUUID() } }]);
    for (const [phase, instant] of [['r1', '2026-12-02T12:00:00Z'], ['r2', '2026-12-03T12:00:00Z'], ['r3', '2026-12-03T13:00:00Z'], ['v1', '2026-12-05T15:00:00Z'],
      ['p1', '2026-12-06T15:00:00Z'], ['e1', '2026-12-07T15:00:00Z'], ['o1', '2026-12-08T15:00:00Z']] as const) await datePhase(phase, instant);

    // Financeiro: contas e categorias.
    for (const [scope, key] of [[A, 'A'], [B, 'B']] as const) {
      ids[`bank${key}`] = randomUUID();
      await adminCompanyScope(admin, scope);
      await admin.query(`INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_date, created_by)
        VALUES ($1, $2, $3, 'Banco SINTETICO', 'corrente', '2026-01-01', 'teste:f6c6')`, [ids[`bank${key}`], scope.tenantId, scope.companyId]);
      ids[`catReceita${key}`] = randomUUID();
      await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by)
        VALUES ($1, $2, $3, 'Vendas SINTETICO', 'receita', 'receita_bruta', 'teste:f6c6')`, [ids[`catReceita${key}`], scope.tenantId, scope.companyId]);
    }
    ids.catDespesaA = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by)
      VALUES ($1, $2, $3, 'Fornecedores SINTETICO', 'despesa', 'despesas_operacionais', 'teste:f6c6')`, [ids.catDespesaA, A.tenantId, A.companyId]);

    // A receber (empresa A).
    const r1 = await title(A, { direction: 'receber', competence: '2026-11-21', due: '2026-12-03', cents: 30000 });
    await settle(A, r1, '2026-12-01', 30000); // 10 dias
    const r2 = await title(A, { direction: 'receber', competence: '2026-11-01', due: '2026-11-30', cents: 70000 });
    await settle(A, r2, '2026-12-11', 70000); // 40 dias
    await title(A, { direction: 'receber', competence: '2026-11-25', due: '2026-12-10', cents: 15000 }); // vencido em aberto
    await title(A, { direction: 'receber', competence: '2026-12-01', due: '2026-12-21', cents: 55000 }); // vence no dia da posição
    const e = await title(A, { direction: 'receber', competence: '2026-11-20', due: '2026-11-25', cents: 5000 });
    const eBaixa = await settle(A, e, '2026-12-02', 5000);
    await settle(A, e, '2026-12-03', 5000, eBaixa); // estornada: fora do PMR
    const f = await title(A, { direction: 'receber', competence: '2026-12-15', due: '2026-12-30', cents: 8000 });
    await settle(A, f, '2026-12-10', 8000); // adiantamento: antes da emissão
    ids.g = await title(A, { direction: 'receber', competence: '2026-12-01', due: '2026-12-09', cents: 7777 });
    await adminCompanyScope(admin, A);
    await admin.query(`UPDATE public.fin_installments SET status = 'cancelada', cancelled_at = now(), cancel_reason = 'Cancelada SINTETICO F6-C6', updated_by = 'teste:f6c6'
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3`, [A.tenantId, A.companyId, ids.g]);

    // A pagar (empresa A).
    const p1 = await title(A, { direction: 'pagar', competence: '2026-11-20', due: '2026-12-05', cents: 20000 });
    await settle(A, p1, '2026-12-05', 20000); // 15 dias
    const p2 = await title(A, { direction: 'pagar', competence: '2026-10-31', due: '2026-12-15', cents: 20000 });
    await settle(A, p2, '2026-12-15', 20000); // 45 dias

    // Baixas sem dinheiro (devolução e retenção), com vencimento fora do período para não mexer na inadimplência. Se entrassem,
    // o PMR seria (3.100.000 + 50000 × 29) ÷ 160.000 = 28 e o PMP 1.200.000 ÷ 80.000 = 15.
    await settle(A, await title(A, { direction: 'receber', competence: '2026-11-21', due: '2027-01-10', cents: 50000 }), '2026-12-20', 50000, undefined, 'devolucao');
    await settle(A, await title(A, { direction: 'receber', competence: '2026-12-01', due: '2027-01-10', cents: 10000 }), '2026-12-01', 10000, undefined, 'retencao');
    await settle(A, await title(A, { direction: 'pagar', competence: '2026-12-10', due: '2027-01-10', cents: 40000 }), '2026-12-10', 40000, undefined, 'devolucao');

    // Empresa B: um título vencido em aberto.
    await title(B, { direction: 'receber', competence: '2026-11-01', due: '2026-12-05', cents: 5000 });
    // PEND-217 (fora de dezembro): sábado 28/11/2026; sábado 02/01, terça 05/01 e sábado 30/01/2027.
    await title(B, { direction: 'receber', competence: '2026-11-01', due: '2026-11-28', cents: 4000 });
    await title(B, { direction: 'receber', competence: '2026-12-01', due: '2027-01-02', cents: 3000 });
    await title(B, { direction: 'receber', competence: '2026-12-01', due: '2027-01-05', cents: 7000 });
    await title(B, { direction: 'receber', competence: '2026-12-01', due: '2027-01-30', cents: 10_000 });

    // Contrato mensal ativo de R$ 300,00 (empresa A).
    ids.contract = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_frequency, billing_day, start_date, end_mode,
        payment_method, activated_at, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 1, $4, 'ativo', 'mensal', 10, '2026-01-01'::date, 'sem_fim', 'pix', '2026-01-01T12:00:00Z'::timestamptz, 'u-dono', 'teste:f6c6', 'teste:f6c6')`,
    [ids.contract, A.tenantId, A.companyId, ids.clienteA]);
    await admin.query(`INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price)
      VALUES ($1, $2, $3, 1, $4, 'Mensalidade SINTETICO', 1, 300.00::numeric)`, [A.tenantId, A.companyId, ids.contract, ids.item]);
  }, 180_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    await admin.end();
  }, 120_000);

  it('o catálogo inteiro com os indicadores passa no validateCatalog', () => {
    expect(validateCatalog(CATALOG)).toEqual([]);
  });

  it('cenário fechado: ticket 31000, margem sem base com o aviso do que ficou de fora, inadimplência 1500 bp, PMR 31, PMP 30, receita recorrente 30000', async () => {
    const result = await run(A);
    expect(result.period).toEqual(PERIOD);
    expect(result.totals).toMatchObject({
      ticket_medio: 31000, inadimplencia_bp: 1500, pmr_dias: 31, pmp_dias: 30, contratos_receita_recorrente_mensal: 30000,
      // PEND-218: o parafuso e a porca vendidos não tiveram saída de estoque com valor (as saídas são de outro produto): sem base, com o aviso.
      margem_mercadoria_bp: null, margem_bruta_gerencial_bp: null,
    });
    expect(result.limitations.join(' ')).toMatch(/Margem da mercadoria: faltam custos de 2 itens\. .*: Parafuso SINTETICO; Porca SINTETICO\./u);
    expect(result.notices?.join(' ')).toMatch(/R\$\s620,00 vendidos \(100,00\s?% do faturamento líquido\) ficaram de fora/u);
    expect(result.restricted).toEqual([]);
    expect(result.partial).toBe(false);
    expect(result.timeZone).toBe(TIME_ZONE);
  });

  it('as fontes são os relatórios da biblioteca: ticket = vendas por canal (C5) e o CMV da margem = relatório de CMV (C2)', async () => {
    const scope = reportScopeOf({ ...A, actorId: 'u-dono', access: OWNER, memberBusinessUnitIds: [], timeZone: TIME_ZONE, now: NOW });
    const options = { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: LOOKUP };
    const query = { preset: 'personalizado', ...PERIOD };
    const sales = await runReport(salesReport, scope, query, options);
    const cmv = await runReport(cmvReport, scope, query, options);
    expect(sales.totals).toMatchObject({ faturamentoCents: 62000, vendas: 2, ticketMedioCents: 31000 });
    expect(cmv.totals.cmvCents).toBe(3300);
    const result = await run(A);
    expect(result.totals.ticket_medio).toBe(sales.totals.ticketMedioCents);
    expect(result.reconciliation.map((line) => [line.reportCents, line.sourceCents, line.differenceCents])).toEqual([
      [0, 0, 0], [108000, 108000, 0], [40000, 40000, 0],
    ]);
    expect(result.limitations.join(' ')).toMatch(/1 baixa\(s\) a receber paga\(s\) antes da emissão/u);
  });

  it('giro e cobertura = indicadores do estoque da F5-B7 (serviço com o backend do Postgres), convertidos sem recálculo', async () => {
    const service = new InventoryAnalyticsService({ backend: postgresInventoryAnalyticsBackend(database), now: () => NOW });
    const turnover = await service.turnover({ scope: A, canViewCost: true, visible: () => true }, { ...PERIOD, page: 1, pageSize: 200 });
    expect(turnover.valueBasis).toBe('empresa');
    const totals = turnover.totals!;
    expect(totals.turns).not.toBeNull();
    const result = await run(A);
    expect(result.totals.giro_estoque).toBe(hundredthsToMilli(totals.turns!));
    expect(result.totals.cobertura_dias).toBe(totals.coverageDays === null ? null : hundredthsToDays(totals.coverageDays));
    expect(rowOf(result.rows, 'giro_estoque').situacao).toBe('calculado');
  });

  it('financeiro sem inventory vê margem null e restricted inventory; inadimplência, PMR e PMP aparecem', async () => {
    const result = await run(A, { access: FINANCEIRO, actorId: 'u-financeiro', units: [ids.u1!] });
    expect(result.totals).toMatchObject({ margem_bruta_gerencial_bp: null, giro_estoque: null, cobertura_dias: null, ticket_medio: 31000, inadimplencia_bp: 1500,
      pmr_dias: 31, pmp_dias: 30 });
    expect(result.restricted).toEqual(expect.arrayContaining(['margem_bruta_gerencial_bp', 'inventory']));
    expect(rowOf(result.rows, 'margem_bruta_gerencial_bp').fontesSemAcesso).toEqual(['inventory']);
    // Sem a unidade U1, o caixa dela fica de fora: o ticket médio da empresa sairia de um recorte — vem null (parcial).
    const withoutUnit = await run(A, { access: FINANCEIRO, actorId: 'u-financeiro', units: [] });
    expect(withoutUnit.totals.ticket_medio).toBeNull();
    expect(rowOf(withoutUnit.rows, 'ticket_medio').situacao).toBe('parcial_pelo_acesso');
  });

  it('membro sem unidade não vê o depósito da U1: margem, giro e cobertura saem null (parcial), nunca o CMV de um recorte', async () => {
    const without = await run(A, { access: GERENTE, actorId: 'u-gerente', units: [] });
    expect(without.totals).toMatchObject({ margem_bruta_gerencial_bp: null, giro_estoque: null, cobertura_dias: null });
    expect(rowOf(without.rows, 'margem_bruta_gerencial_bp').situacao).toBe('parcial_pelo_acesso');
    expect(without.partial).toBe(true);
    const withUnit = await run(A, { access: GERENTE, actorId: 'u-gerente', units: [ids.u1!] });
    // Com a unidade, a leitura é completa: só falta o custo dos itens vendidos.
    expect(rowOf(withUnit.rows, 'margem_bruta_gerencial_bp').situacao).toBe('sem_base');
    expect(withUnit.totals.giro_estoque).not.toBeNull();
  });

  it('empresa B só vê o próprio título (inadimplência 10000 bp) e nada da A', async () => {
    const result = await run(B);
    expect(result.totals).toMatchObject({ inadimplencia_bp: 10000, pmr_dias: null, pmp_dias: null, ticket_medio: null, margem_bruta_gerencial_bp: null,
      contratos_receita_recorrente_mensal: 0 });
  });

  it.each([
    ['novembro fechado segue com a véspera: a parcela do sábado 28/11 já estava vencida em 30/11', '2026-11-01', '2026-11-30', '2027-02-10', 10_000],
    ['segunda 04/01/2027: a parcela do sábado 02/01 ainda pode ser paga em dia', '2027-01-01', '2027-01-31', '2027-01-04', 0],
    ['terça 05/01/2027: só a do sábado 02/01 está vencida (3000 de 20000)', '2027-01-01', '2027-01-31', '2027-01-05', 1500],
    ['janeiro fechado no domingo 31/01: a do sábado 30/01 ainda não venceu (10000 de 20000)', '2027-01-01', '2027-01-31', '2027-02-10', 5000],
  ])('PEND-217: %s; a conferência diária dá o mesmo', async (_name, from, to, today, expected) => {
    const now = new Date(`${today}T15:00:00.000Z`);
    const result = await run(B, { query: { from, to }, now });
    expect(result.totals.inadimplencia_bp).toBe(expected);
    const check = REPORT_CHECKS.find((item) => item.reportKey === 'indicadores')!.variants[0]!;
    const raw = await database.withTenantScope(B, (tx) => check.read(tx, { ...B, timeZone: TIME_ZONE, today, now: now.toISOString(), from, to }));
    expect(raw.inadimplencia_bp).toBe(expected);
  });

  it('comparação com o período anterior no mesmo retrato: ticket de novembro 40000 (V0)', async () => {
    const result = await run(A, { query: { comparison: 'periodo_anterior' } });
    expect(result.comparison.period).toEqual({ from: '2026-11-10', to: '2026-11-30' });
    expect(result.totalsComparison?.ticket_medio).toMatchObject({ currentCents: 31000, previousCents: 40000, deltaCents: -9000 });
  });
});
