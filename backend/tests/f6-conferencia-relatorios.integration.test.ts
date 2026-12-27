import { createHash, randomInt, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { businessDateOf, businessToday, zonedInstant } from '../shared/src/business-date.js';
import { EXTRA_REPORT_TOTALS } from '../shared/src/report-totals.js';
import { buildAccountingEvent } from '../api/src/accounting-events/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FINANCE_SYSTEM_CATEGORIES } from '../api/src/finance/setup/system-categories.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import {
  REPORT_CHECKS, REPORTS_NOT_RECONCILED, createReportsReconciliationJob, defaultReportsReconciliationRuntime, reconcileCompanyReports, reconciliationPeriods, reportsReconciliationJob,
} from '../api/src/reports/reconciliation/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { financeWorkerJobHealth, resetFinanceWorkerHealth } from '../api/src/scheduler/finance-worker.runtime.js';
import { ReportsWorkerRuntime } from '../api/src/scheduler/reports-worker.runtime.js';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { awayFromMidnight } from './helpers/away-from-midnight.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { RawTotals, ReportCheck, ReportsReconciliationReport, ReportsReconciliationRuntime } from '../api/src/reports/reconciliation/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

await awayFromMidnight();

/*
 * F6-H1 no Postgres REAL (banco descartável, todas as migrações; leituras como dz23_app com RLS forçado): a rotina
 * `conferencia-relatorios` com a biblioteca de verdade e o SQL bruto de verdade.
 *
 * O cenário é gravado HOJE pelos serviços (razão de estoque com evento contábil, razão financeiro) e a rotina roda com o
 * relógio de AMANHÃ às 09:00: hoje vira "ontem" e cai no mês corrente ou, no dia 1, no mês fechado. Dados SINTETICOS.
 *   Empresa A: venda 50000, espelho do caixa 12000 (não soma de novo), venda cancelada, caixa 12000 (com espelho) e 3000 (sem
 *     espelho, na unidade U1); CMV 5500 + 1100 + 2200 − 5500 = 3300; compra 50000 e devolução 10000; ajuste de estoque;
 *     títulos com baixa, estorno e vencido; transferência entre contas; contrato com cobrança de 33000.
 *   Empresa B: um pouco de cada, com outros números.   Empresa M: fuso de Manaus, venda do caixa às 23:30 locais.
 *   Empresa V: a virada do dia no fuso da rodada (caixa e estoque às 23:30 de hoje e à 00:30 de amanhã).
 * JUNCAO-W6: a suíte inteira roda duas vezes, com as empresas em São Paulo e em Rio Branco (R-F6-31): fora de São Paulo a
 * conferência também tem de fechar em zero.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const SAO_PAULO = 'America/Sao_Paulo';
const shift = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const ACTOR: FinanceActor = { actorId: 'u-h1', access: 'system', via: 'api' };
const OWNER: EffectiveAccess = { profileId: 'teste', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const checkOf = (key: string): ReportCheck => REPORT_CHECKS.find((item) => item.reportKey === key)!;
const divergent = (report: ReportsReconciliationReport) => report.divergences.map((item) => item.reportKey);
/** Os relatórios com conferência própria (os de `REPORTS_NOT_RECONCILED` têm o motivo escrito e o teste de cobertura os cobra). */
const CHECKED_REPORTS = REPORTS_LIBRARY.filter((report) => !Object.hasOwn(REPORTS_NOT_RECONCILED, report.key));
type AuditRow = { action: string; record_id: string; summary: string; changes: Record<string, [unknown, unknown]>; actor_kind: string };

describeWithDatabase.each([SAO_PAULO, 'America/Rio_Branco'])('F6-H1: conferência diária dos relatórios no PostgreSQL (empresas em %s)', (ZONE) => {
  const TODAY = businessToday(new Date(), ZONE);
  const TOMORROW = shift(TODAY, 1);
  const NOW = zonedInstant(TOMORROW, 9 * 60, ZONE);
  const PERIOD = reconciliationPeriods(TOMORROW).find((period) => period.from <= TODAY && TODAY <= period.to)!;
  const COMPETENCE = TODAY.slice(0, 7);
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let M: EstoqueScope;
  let V: EstoqueScope;
  const ids: Record<string, string> = {};
  let number = 100;
  const stock = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => TODAY });
  const finance = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
  const inCompany = <T>(scope: EstoqueScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const next = () => (number += 1);
  const post = async (scope: EstoqueScope, request: Omit<StockMovementRequest, 'effectKey' | 'reason' | 'lotId'>) =>
    (await inCompany(scope, (tx) => stock.post(tx, scope, 'semeio-h1', [{ ...request, lotId: null, effectKey: `h1:${randomUUID()}`, reason: 'SINTETICO F6-H1' }])))[0]!;
  const origin = (kind = 'venda', id: string = randomUUID()) => ({ kind, id });

  async function party(scope: EstoqueScope): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer', 'supplier']::text[], 'Pessoa SINTETICO Ltda', 'cnpj', $4, 'dono', 'teste:h1', 'teste:h1')`,
    [id, scope.tenantId, scope.companyId, `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`]);
    return id;
  }

  async function sale(scope: EstoqueScope, partyId: string, itemId: string, cents: number, extra: Partial<SalesDocumentDraft> = {}, cancel = false): Promise<void> {
    const repository = new DrizzleSalesRepository(database);
    await inCompany(scope, async (tx) => {
      const created = await repository.create(tx, scope, {
        kind: 'venda', number: next(), status: 'confirmada', partyId, ownerId: 'u-ana', issueDate: TODAY,
        items: [{ itemId, description: 'Item SINTETICO', quantity: '1', unitPriceCents: cents }], ...extra,
      } as SalesDocumentDraft, 'teste:h1');
      if (cancel) await repository.transition(tx, scope, created.id, 'cancelada', 'teste:h1', 'Cancelada SINTETICO');
    });
  }

  async function shiftOf(scope: EstoqueScope, unitId: string | null): Promise<{ terminal: string; register: string }> {
    const [terminal, register] = [randomUUID(), randomUUID()];
    await adminCompanyScope(admin, scope);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unitId ?? '']);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, $4, 'Caixa SINTETICO', $5, 'teste:h1', 'teste:h1')`, [terminal, scope.tenantId, scope.companyId, unitId, `H1-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, $4, $5, 'Bruno SINTETICO', 'fechado', 0, 0, now(), 'u-bruno')`, [register, scope.tenantId, scope.companyId, unitId, terminal]);
    return { terminal, register };
  }

  async function posSale(scope: EstoqueScope, at: { terminal: string; register: string }, unitId: string | null, productId: string, cents: number, createdAt: Date): Promise<void> {
    const id = randomUUID();
    const reais = `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
    await adminCompanyScope(admin, scope);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unitId ?? '']);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, discount, subtotal, total, status,
        discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $7, 'concluida', 0, $8, $8, 0, $9, 'teste:h1')`,
    [id, scope.tenantId, scope.companyId, unitId, at.register, at.terminal, reais, cents, createdAt]);
    await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents)
      VALUES ($1, $2, $3, $4, $5, 'Item SINTETICO', '1.000', $6, $7, 0, 0)`, [randomUUID(), scope.tenantId, scope.companyId, id, productId, reais, cents]);
    await admin.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents) VALUES ($1, $2, $3, $4, 'dinheiro', $5, $6)`,
      [randomUUID(), scope.tenantId, scope.companyId, id, reais, cents]);
  }

  async function purchase(scope: EstoqueScope, supplierId: string, productId: string, locationId: string): Promise<void> {
    const [orderId, orderLine, receiptId, receiptLine, returnId, returnLine] = Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string];
    const sequence = next();
    const base = [scope.tenantId, scope.companyId];
    const received = await post(scope, { kind: 'purchase_receipt', productId, locationId, qtyMilli: 10_000, valueCents: 50_000, origin: { kind: 'purchase_receipt', id: receiptId, lineId: receiptLine } });
    const returned = await post(scope, { kind: 'purchase_return', productId, locationId, qtyMilli: 2_000, returnsMovementId: received.id, origin: { kind: 'purchase_return', id: returnId, lineId: returnLine } });
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.purchase_orders (id, tenant_id, company_id, number, sequence_number, status, supplier_party_id, location_id, payment_terms, goods_cents, total_cents,
        idempotency_key, request_fingerprint, version, submitted_at, submitted_by, approved_at, approved_by, created_by)
      VALUES ($1, $2, $3, $4, $5, 'recebido', $6, $7, '[{"days":30,"percentPpm":1000000}]'::jsonb, 50000, 50000, $8, $9, 2, now(), 'u-h1', now(), 'u-h1', 'u-h1')`,
    [orderId, ...base, `PC-${String(sequence).padStart(6, '0')}`, sequence, supplierId, locationId, `h1-pedido-${randomUUID()}`, sha(orderId)]);
    await admin.query(`INSERT INTO public.purchase_order_lines (id, tenant_id, company_id, order_id, line_no, product_id, description, qty, purchase_unit, conversion_factor, unit_price_cents, line_total_cents, created_by)
      VALUES ($1, $2, $3, $4, 1, $5, 'Item SINTETICO', 10, 'UN', 1, 5000, 50000, 'u-h1')`, [orderLine, ...base, orderId, productId]);
    await admin.query(`INSERT INTO public.purchase_receipts (id, tenant_id, company_id, purchase_order_id, supplier_party_id, location_id, status, goods_cents, total_cost_cents,
        idempotency_key, request_fingerprint, confirm_idempotency_key, confirm_fingerprint, version, confirmed_at, confirmed_by, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'confirmado', 50000, 50000, $7, $8, $9, $8, 3, now(), 'u-h1', 'u-h1')`,
    [receiptId, ...base, orderId, supplierId, locationId, `h1-receb-${randomUUID()}`, sha(receiptId), `h1-confirma-${randomUUID()}`]);
    await admin.query(`INSERT INTO public.purchase_receipt_lines (id, tenant_id, company_id, receipt_id, line_no, order_line_id, product_id, qty, purchase_unit, conversion_factor, stock_qty,
        unit_price_cents, product_cents, cost_cents, stock_movement_id, created_by)
      VALUES ($1, $2, $3, $4, 1, $5, $6, 10, 'UN', 1, 10, 5000, 50000, 50000, $7, 'u-h1')`, [receiptLine, ...base, receiptId, orderLine, productId, received.id]);
    await admin.query(`INSERT INTO public.purchase_returns (id, tenant_id, company_id, receipt_id, supplier_party_id, location_id, status, value_cents, finance_outcome, idempotency_key, request_fingerprint, confirmed_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'confirmada', 10000, 'sem_financeiro', $7, $8, now(), 'u-h1')`, [returnId, ...base, receiptId, supplierId, locationId, `h1-devol-${randomUUID()}`, sha(returnId)]);
    await admin.query(`INSERT INTO public.purchase_return_lines (id, tenant_id, company_id, return_id, line_no, receipt_line_id, product_id, qty, stock_movement_id, value_cents, created_by)
      VALUES ($1, $2, $3, $4, 1, $5, $6, 2, $7, 10000, 'u-h1')`, [returnLine, ...base, returnId, receiptLine, productId, returned.id]);
  }

  async function title(scope: EstoqueScope, input: { direction: 'receber' | 'pagar'; partyId: string; cents: number; competence: string; due: string; paidOn?: string; account?: string; undo?: boolean }): Promise<void> {
    const document = await inCompany(scope, (tx) => finance.createDocument(tx, ACTOR, scope, {
      direction: input.direction, partyId: input.partyId, description: 'Título SINTETICO', competenceDate: input.competence, origin: 'manual', ownerId: ACTOR.actorId,
      allocations: [{ categoryId: defaultCategoryId(scope, input.direction === 'receber' ? 'servicos' : 'aluguel'), costCenterId: ids[`centro${scope.companyId}`]!, amountCents: input.cents }],
      installments: [{ dueDate: input.due, amountCents: input.cents }], idempotencyKey: `h1-titulo-${randomUUID()}`,
    }));
    if (!input.paidOn) return;
    const settled = await inCompany(scope, (tx) => finance.settle(tx, ACTOR, scope, { installmentId: document.installments[0]!.id, paidOn: input.paidOn!, bankAccountId: input.account!, method: 'pix', source: 'manual', idempotencyKey: `h1-baixa-${randomUUID()}` }));
    if (input.undo) await inCompany(scope, (tx) => finance.reverseSettlement(tx, ACTOR, scope, { settlementId: settled.settlement.id, reason: 'Estorno SINTETICO', idempotencyKey: `h1-estorno-${randomUUID()}` }));
  }

  /** Contrato mensal de R$ 330,00 com a cobrança da competência, a venda e o título, como o gerador grava. Devolve o título. */
  async function contract(scope: EstoqueScope, partyId: string, itemId: string): Promise<string> {
    const [contractId, saleId, documentId] = [randomUUID(), randomUUID(), randomUUID()];
    const base = [scope.tenantId, scope.companyId];
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_frequency, billing_day, start_date, end_mode, payment_method, activated_at, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, $4, $5, 'ativo', 'mensal', 10, '2026-01-01', 'sem_fim', 'pix', '2026-01-01T12:00:00Z', 'u-h1', 'teste:h1', 'teste:h1')`, [contractId, ...base, next(), partyId]);
      await admin.query(`INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price)
        VALUES ($1, $2, $3, 1, $4, 'Mensalidade SINTETICO', 1, 330.00)`, [...base, contractId, itemId]);
      await admin.query(`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, origin, contract_id, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'venda', $4, 'confirmada', $5, $6::date, 330.00, 330.00, 'contrato', $7, 'u-h1', 'teste:h1', 'teste:h1')`, [saleId, ...base, next(), partyId, TODAY, contractId]);
      await admin.query(`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total, created_by)
        VALUES ($1, $2, $3, 1, $4, 'Mensalidade SINTETICO', 1, 330.00, 330.00, 'teste:h1')`, [...base, saleId, itemId]);
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, origin_ref, total_cents, installments_count, owner_id, created_by)
        VALUES ($1, $2, $3, 'receber', $4, 'Venda SINTETICO de contrato', $5::date, 'contrato', $6, 33000, 1, 'u-h1', 'teste:h1')`, [documentId, ...base, partyId, TODAY, saleId]);
      await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, 33000, 'teste:h1')`,
        [...base, documentId, defaultCategoryId(scope, 'servicos')]);
      await admin.query(`INSERT INTO public.fin_installments (tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by) VALUES ($1, $2, $3, 1, $4::date, 33000, 'u-h1', 'teste:h1')`,
        [...base, documentId, TODAY]);
      await admin.query(`INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount, sales_document_id, status, created_by, updated_by)
        VALUES ($1, $2, $3, $4, $5::date, 330.00, $6, 'gerada', 'teste:h1', 'teste:h1')`, [...base, contractId, COMPETENCE, TODAY, saleId]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    return documentId;
  }

  /** Mudança plantada direto no banco, com os gatilhos da tabela desligados só nesta transação. */
  async function plant(scope: EstoqueScope, table: string, statement: string, values: unknown[]): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      expect((await admin.query(statement, values)).rowCount).toBe(1);
      await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  const runtime = (extra: Partial<ReportsReconciliationRuntime> = {}): ReportsReconciliationRuntime => ({ ...defaultReportsReconciliationRuntime({ database }), ...extra });
  const conference = (scope: EstoqueScope, extra: Partial<ReportsReconciliationRuntime> = {}, now = NOW) => reconcileCompanyReports(runtime(extra), scope, now);
  /** Os totais brutos de uma visão, como dz23_app, no período do cenário. */
  const raw = (scope: EstoqueScope, key: string, variant = 0, extra: { from?: string; to?: string; timeZone?: string } = {}): Promise<RawTotals> =>
    postgresReportReadExecutor(database).run({ ...scope, businessUnitIds: 'all', statementTimeoutMs: 30_000 }, ({ tx }) =>
      checkOf(key).variants[variant]!.read(tx, { ...scope, timeZone: ZONE, today: TOMORROW, now: NOW.toISOString(), ...PERIOD, ...extra }));
  async function trail(scope: EstoqueScope): Promise<AuditRow[]> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<AuditRow>(`SELECT action, record_id, summary, changes, actor_kind FROM public.audit_trail
      WHERE tenant_id = $1 AND company_id = $2 AND resource = 'report_reconciliation' ORDER BY occurred_at, id`, [scope.tenantId, scope.companyId])).rows;
  }

  beforeAll(async () => {
    for (const [name, value] of Object.entries(validEnv())) vi.stubEnv(name, value);
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    [A, B, M, V] = (await createTenantWithCompanies(admin, 'f6h1', 4)).scopes as [EstoqueScope, EstoqueScope, EstoqueScope, EstoqueScope];
    for (const scope of [A, B, V]) await admin.query('UPDATE public.companies SET timezone = $2 WHERE id::text = $1', [scope.companyId, ZONE]);
    await admin.query("UPDATE public.companies SET timezone = 'America/Manaus' WHERE id::text = $1", [M.companyId]);
    const setup = new DrizzleFinanceSetupRepository();
    for (const scope of [A, B, M, V]) {
      await inCompany(scope, (tx) => provisionFinanceDefaults(tx, scope));
      ids[`centro${scope.companyId}`] = (await inCompany(scope, (tx) => setup.saveCostCenter(tx, scope, { name: 'Centro SINTETICO' }, ACTOR.actorId))).id;
    }
    const account = (scope: EstoqueScope, name: string, cents: number) => inCompany(scope, (tx) => setup.saveBankAccount(tx, scope, { name: `Conta SINTETICO ${name}`, kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: cents }, ACTOR.actorId));

    /* Empresa A */
    const unit = await createBusinessUnit(admin, A, `H1U${randomUUID().slice(0, 4).toUpperCase()}`);
    const [productP, productR, service] = [await createCatalogProduct(admin, A, { name: 'Produto P' }), await createCatalogProduct(admin, A, { name: 'Produto R' }), await createCatalogProduct(admin, A, { name: 'Mensalidade', type: 'servico' })];
    const person = await party(A);
    ids.itemA = productP;
    await sale(A, person, productP, 50_000);
    await sale(A, person, productP, 12_000, { origin: 'pdv', ownerId: 'sistema:pdv' });
    await sale(A, person, productP, 20_000, {}, true);
    ids.terminalA = '';
    const front = await shiftOf(A, null);
    ids.terminalA = front.terminal;
    ids.registerA = front.register;
    await posSale(A, front, null, productP, 12_000, new Date());
    await posSale(A, await shiftOf(A, unit), unit, productP, 3_000, new Date());

    const main = (await inCompany(A, (tx) => stock.resolveDefaultSalesLocation(tx, A, 'semeio', null))).id;
    const store = (await inCompany(A, (tx) => stock.resolveDefaultSalesLocation(tx, A, 'semeio', unit))).id;
    await post(A, { kind: 'entry', productId: productP, locationId: main, qtyMilli: 10_000, valueCents: 10_000, origin: origin('teste') });
    await post(A, { kind: 'entry', productId: productP, locationId: main, qtyMilli: 10_000, valueCents: 12_000, origin: origin('teste') });
    const sold = await post(A, { kind: 'sale_output', productId: productP, locationId: main, qtyMilli: 5_000, origin: origin() });
    ids.posMovement = (await post(A, { kind: 'pos_sale', productId: productP, locationId: main, qtyMilli: 1_000, origin: origin() })).id;
    await post(A, { kind: 'sale_reversal', productId: productP, locationId: main, qtyMilli: 5_000, reversesMovementId: sold.id, origin: origin('venda_cancelada') });
    await post(A, { kind: 'service_order_consume', productId: productP, locationId: main, qtyMilli: 2_000, origin: origin() });
    await post(A, { kind: 'adjustment', direction: 'out', productId: productP, locationId: main, qtyMilli: 1_500, origin: origin('teste') });
    await post(A, { kind: 'entry', productId: productR, locationId: store, qtyMilli: 3_333, valueCents: 777, origin: origin('teste') });
    await purchase(A, person, productR, main);

    const [bank, savings] = [(await account(A, 'X', 50_000)).id, (await account(A, 'Y', 0)).id];
    await title(A, { direction: 'receber', partyId: person, cents: 60_000, competence: shift(TODAY, -10), due: TODAY, paidOn: TODAY, account: bank });
    await title(A, { direction: 'receber', partyId: person, cents: 15_000, competence: shift(TODAY, -40), due: shift(TODAY, -3) });
    await title(A, { direction: 'receber', partyId: person, cents: 5_000, competence: shift(TODAY, -5), due: shift(TODAY, -1), paidOn: TODAY, account: bank, undo: true });
    await title(A, { direction: 'pagar', partyId: person, cents: 30_000, competence: shift(TODAY, -15), due: TODAY, paidOn: TODAY, account: bank });
    await inCompany(A, (tx) => finance.transfer(tx, ACTOR, A, { fromAccountId: bank, toAccountId: savings, amountCents: 7_000, transferDate: TODAY, description: 'Transferência SINTETICO', idempotencyKey: `h1-transf-${randomUUID()}` }));
    ids.contractTitle = await contract(A, person, service);

    /* Empresa B */
    const productB = await createCatalogProduct(admin, B, { name: 'Produto B' });
    const personB = await party(B);
    await sale(B, personB, productB, 7_777);
    const mainB = (await inCompany(B, (tx) => stock.resolveDefaultSalesLocation(tx, B, 'semeio', null))).id;
    await post(B, { kind: 'entry', productId: productB, locationId: mainB, qtyMilli: 4_000, valueCents: 8_000, origin: origin('teste') });
    await post(B, { kind: 'sale_output', productId: productB, locationId: mainB, qtyMilli: 1_000, origin: origin() });
    await title(B, { direction: 'receber', partyId: personB, cents: 7_777, competence: TODAY, due: TODAY, paidOn: TODAY, account: (await account(B, 'B', 100)).id });

    /* Empresa M: 05/12/2026 23:30 em Manaus = 06/12 00:30 em São Paulo. */
    const productM = await createCatalogProduct(admin, M, { name: 'Produto M' });
    await posSale(M, await shiftOf(M, null), null, productM, 4_321, new Date('2026-12-06T03:30:00.000Z'));

    /* Empresa V: caixa e estoque nos dois lados da meia-noite DELA. O que é de amanhã fica fora do período conferido. */
    const productV = await createCatalogProduct(admin, V, { name: 'Produto V' });
    const frontV = await shiftOf(V, null);
    const late = zonedInstant(TODAY, 23 * 60 + 30, ZONE);
    const early = zonedInstant(TOMORROW, 30, ZONE);
    await posSale(V, frontV, null, productV, 11_100, late);
    await posSale(V, frontV, null, productV, 22_200, early);
    const mainV = (await inCompany(V, (tx) => stock.resolveDefaultSalesLocation(tx, V, 'semeio', null))).id;
    const postAt = async (request: Parameters<typeof post>[1], day: string, at: Date) => {
      const service = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => day });
      const [movement] = await inCompany(V, (tx) => service.post(tx, V, 'semeio-h1', [{ ...request, lotId: null, effectKey: `h1:${randomUUID()}`, reason: 'SINTETICO F6-H1' }]));
      await plant(V, 'inventory_stock_movements', 'UPDATE public.inventory_stock_movements SET created_at = $4 WHERE tenant_id = $1 AND company_id = $2 AND id = $3', [V.tenantId, V.companyId, movement!.id, at]);
      // O gravador de eventos data o fato pelo instante do movimento no fuso da empresa (`inventory.events.ts`): aqui o banco gravou agora.
      const date = businessDateOf(at, ZONE);
      expect(date).toBe(day);
      await adminCompanyScope(admin, V);
      const events = await admin.query("SELECT id FROM public.accounting_events WHERE tenant_id = $1 AND company_id = $2 AND source_domain = 'inventory' ORDER BY seq DESC LIMIT 1", [V.tenantId, V.companyId]);
      await plant(V, 'accounting_events', 'UPDATE public.accounting_events SET occurred_on = $4::date, competence = $5, recorded_at = $6 WHERE tenant_id = $1 AND company_id = $2 AND id = $3', [V.tenantId, V.companyId, events.rows[0]!.id, date, date.slice(0, 7), at]);
    };
    await postAt({ kind: 'entry', productId: productV, locationId: mainV, qtyMilli: 10_000, valueCents: 10_000, origin: origin('teste') }, TODAY, late);
    await postAt({ kind: 'pos_sale', productId: productV, locationId: mainV, qtyMilli: 1_000, origin: origin() }, TODAY, late);
    await postAt({ kind: 'pos_sale', productId: productV, locationId: mainV, qtyMilli: 2_000, origin: origin() }, TOMORROW, early);
    // Compra de 50000 às 23:30 de hoje e a devolução de 10000 à 00:30 de amanhã.
    await purchase(V, await party(V), await createCatalogProduct(admin, V, { name: 'Produto W' }), mainV);
    await adminCompanyScope(admin, V);
    for (const [kind, table, at] of [['purchase_receipt', 'purchase_receipts', late], ['purchase_return', 'purchase_returns', early]] as const) {
      const { rows } = await admin.query('SELECT id FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND movement_type = $3', [V.tenantId, V.companyId, kind]);
      expect(rows).toHaveLength(1);
      await plant(V, 'inventory_stock_movements', 'UPDATE public.inventory_stock_movements SET created_at = $4 WHERE tenant_id = $1 AND company_id = $2 AND id = $3', [V.tenantId, V.companyId, rows[0]!.id, at]);
      await plant(V, table, `UPDATE public.${table} SET confirmed_at = $3 WHERE tenant_id = $1 AND company_id = $2`, [V.tenantId, V.companyId, at]);
    }
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false), set_config('dz23.business_unit_ids', '', false)");
  }, 180_000);

  // Sem limpeza linha a linha: os razões e a trilha são só-inserção; o inquilino é aleatório e o banco é descartável.
  afterAll(async () => {
    vi.unstubAllEnvs();
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);
  afterEach(() => resetFinanceWorkerHealth());

  it('os totais brutos são os do cenário, calculados à mão', async () => {
    // Venda 50000 + contrato 33000 + caixa 12000 e 3000; o espelho de 12000 e a cancelada não contam.
    expect(await raw(A, 'vendas')).toEqual({ faturamentoCents: 98_000, totalCobradoCents: 98_000, vendas: 4, faturamentoVendasCents: 83_000, vendasVendas: 2, faturamentoPdvCents: 15_000, vendasPdv: 2, devolucoesCents: 0, faturamentoLiquidoCents: 98_000 });
    expect(await raw(A, 'cmv')).toEqual({ saidasCents: 8_800, estornosCents: 5_500, cmvCents: 3_300 });
    expect(await raw(A, 'compras')).toEqual({ entradasCents: 50_000, devolvidoCents: 10_000, entradasLiquidasCents: 40_000, pedidosEmitidos: 1, valorPedidoCents: 50_000 });
    expect(await raw(A, 'contratos')).toEqual({ faturadoCents: 33_000, contratosAtivos: 1, contratosCancelados: 0 });
    // Entradas: 60000 + 5000 − 5000 (estorno na mesma direção); a transferência se anula. Saldo: 50000 + 60000 − 30000.
    expect(await raw(A, 'fluxo_caixa')).toEqual({ fluxo_entradas_realizadas: 60_000, fluxo_saidas_realizadas: 30_000, saldo_contas: 80_000 });
    // P: 20000 − 5000 − 1000 + 5000 − 2000 − 1500 = 15,5 un a 1100 = 17050; R: 3,333 un (777) + 8 un (40000).
    expect(await raw(A, 'estoque')).toEqual({ estoqueQuantidadeMilli: 26_833, estoqueValorCents: 57_827 });
    expect(await raw(A, 'movimentacoes_estoque')).toMatchObject({ movimentacoes_estoque_total: 10, movimentacoes_estoque_entradas: 5, movimentacoes_estoque_saidas: 4,
      movimentacoes_estoque_ajustes: 1, movimentacoes_estoque_quantidade_variacao: 26_833, estoque_valor_movimentado: 57_827 });
    expect(await raw(A, 'indicadores')).toMatchObject({ ticket_medio: 24_500, margem_bruta_gerencial_bp: 9_663, pmr_dias: 10, pmp_dias: 15 });
    expect(await raw(B, 'cmv')).toMatchObject({ cmvCents: 2_000 });
  });

  it('biblioteca inteira sem divergência na A e na B; um "ok" por dia, mesmo rodando de novo', async () => {
    for (const scope of [A, B]) {
      const report = await conference(scope);
      expect(report.failures).toEqual([]);
      expect(report.divergences).toEqual([]);
      const perPeriod = REPORT_CHECKS.reduce((sum, check) => sum + check.variants.length, 0);
      expect(report.checked).toBe(perPeriod * reconciliationPeriods(TOMORROW).length);
      await conference(scope);
      const rows = await trail(scope);
      expect(rows.map((row) => [row.action, row.record_id, row.actor_kind])).toEqual([['reports.reconciliation.ok', TOMORROW, 'system']]);
    }
  }, 180_000);

  it('R-F6-84 (b): devolução e retenção (baixa sem dinheiro) não entram no PMR nem no PMP, nem no relatório nem na conferência', async () => {
    const [N] = (await createTenantWithCompanies(admin, 'f6h1n', 1)).scopes as [EstoqueScope];
    await admin.query('UPDATE public.companies SET timezone = $2 WHERE id::text = $1', [N.companyId, ZONE]);
    const setup = new DrizzleFinanceSetupRepository();
    await inCompany(N, (tx) => provisionFinanceDefaults(tx, N));
    ids[`centro${N.companyId}`] = (await inCompany(N, (tx) => setup.saveCostCenter(tx, N, { name: 'Centro SINTETICO' }, ACTOR.actorId))).id;
    const bank = (await inCompany(N, (tx) => setup.saveBankAccount(tx, N, { name: 'Conta SINTETICO N', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 0 }, ACTOR.actorId))).id;
    const person = await party(N);
    const due = shift(TODAY, 60);
    await title(N, { direction: 'receber', partyId: person, cents: 60_000, competence: shift(TODAY, -10), due, paidOn: TODAY, account: bank });
    await title(N, { direction: 'pagar', partyId: person, cents: 30_000, competence: shift(TODAY, -15), due, paidOn: TODAY, account: bank });
    for (const [direction, source] of [['receber', 'devolucao'], ['receber', 'retencao'], ['pagar', 'devolucao']] as const) {
      const document = await inCompany(N, (tx) => finance.createDocument(tx, ACTOR, N, { direction, partyId: person, description: 'Título SINTETICO', competenceDate: TODAY, origin: 'manual', ownerId: ACTOR.actorId,
        allocations: [{ categoryId: defaultCategoryId(N, direction === 'receber' ? 'servicos' : 'aluguel'), costCenterId: ids[`centro${N.companyId}`]!, amountCents: 60_000 }],
        installments: [{ dueDate: due, amountCents: 60_000 }], idempotencyKey: `h1-titulo-${randomUUID()}` }));
      await inCompany(N, (tx) => finance.recordNoCashSettlement(tx, ACTOR, N, {
        id: randomUUID(), installmentId: document.installments[0]!.id, source, sourceRef: randomUUID(), amountCents: 60_000, paidOn: TODAY, categoryKey: FINANCE_SYSTEM_CATEGORIES.returns.key,
        event: ({ settlement, document: row, entries }) => buildAccountingEvent(N, {
          type: 'finance.settlement.created', occurredOn: settlement.paidOn, competence: settlement.paidOn.slice(0, 7),
          source: { domain: 'finance', entity: 'fin_settlements', entityId: settlement.id, eventId: settlement.id }, direction: row.direction,
          lines: entries.map((entry) => ({ role: 'desconto' as const, amountCents: entry.amountCents, basis: entry.basis, categoryId: entry.categoryId, costCenterId: entry.costCenterId, bankAccountId: null, ledgerEntryId: entry.id })),
          refs: { documentId: row.id, installmentIds: [settlement.installmentId], settlementId: settlement.id, partyId: row.partyId, origin: source },
          actor: { actorId: ACTOR.actorId, actorKind: 'system' }, auditAction: 'finance.settlement.create',
        }),
      }));
    }
    // Só o dinheiro: 60000 em 10 dias e 30000 em 15 dias. Com as baixas sem dinheiro (0 dias) daria 3 e 5.
    expect(await raw(N, 'indicadores')).toMatchObject({ pmr_dias: 10, pmp_dias: 15 });
    const report = await conference(N);
    expect(report.failures).toEqual([]);
    expect(report.divergences).toEqual([]);
  }, 120_000);

  it('todo total do envelope de cada relatório é conferido ou tem o motivo escrito', async () => {
    const scope = reportScopeOf({ ...A, actorId: 'u-h1', access: OWNER, memberBusinessUnitIds: [], timeZone: ZONE, now: NOW });
    for (const report of CHECKED_REPORTS) {
      const check = checkOf(report.key);
      const seen = new Set<string>();
      const labels: string[] = [];
      for (const variant of check.variants) {
        const period = reconciliationPeriods(TOMORROW, variant.wholeMonth)[0]!;
        const result = await runReport(report, scope, { ...variant.query, preset: 'personalizado', ...period }, { executor: postgresReportReadExecutor(database), now: () => NOW });
        for (const key of Object.keys(result.totals)) {
          seen.add(key);
          // JUNCAO-W6: todo total tem nome em português (coluna, métrica ou a tabela comum do PDF e da tela).
          expect(result.columns.some((column) => column.key === key) || METRIC_CATALOG.some((metric) => metric.key === key) || EXTRA_REPORT_TOTALS.has(key), `total sem rótulo: ${report.key}.${key}`).toBe(true);
        }
        labels.push(...result.reconciliation.map((line) => line.label));
        for (const total of variant.totals) expect(Object.keys(result.totals), `${report.key}/${variant.name}`).toContain(total.total);
      }
      const known = new Set([...check.variants.flatMap((variant) => variant.totals.map((total) => total.total)), ...Object.keys(check.notReconciled)]);
      expect([...known].sort(), report.key).toEqual([...seen].sort());
      // A linha ignorada tem de existir: se o rótulo mudar, a exceção cai fora em vez de esconder outra coisa.
      for (const ignored of check.ignoredLines ?? []) expect(labels.some((label) => ignored.label.test(label)), report.key).toBe(true);
    }
  }, 120_000);

  it('virada do dia no fuso da empresa: nenhuma divergência falsa; o relatório que conta a venda de amanhã é acusado', async () => {
    const report = await conference(V);
    expect(report.failures).toEqual([]);
    expect(report.divergences).toEqual([]);
    // Só o que é de hoje no relógio da empresa: caixa 11100, compra de 50000 (a devolução é de amanhã) e uma saída de 1000.
    expect(await raw(V, 'vendas')).toMatchObject({ faturamentoPdvCents: 11_100, vendasPdv: 1 });
    expect(await raw(V, 'cmv')).toMatchObject({ cmvCents: 1_000 });
    expect(await raw(V, 'compras')).toMatchObject({ entradasCents: 50_000, devolvidoCents: 0 });
    // Contraprova: um relatório de vendas que conta também a venda de amanhã é acusado. FIX-F6-RISCO: o dia da venda do caixa é o gravado
    // nela, então rodar o relatório com o fuso de Brasília já não muda o dia (a linha de baixo prova) e a contraprova passou a errar o período.
    const sales = CHECKED_REPORTS.find((item) => item.key === 'vendas')!;
    const inBrasilia = { ...sales, async run(ctx, filters) {
      return { ...(await sales.run({ ...ctx, timeZone: SAO_PAULO }, filters)), timeZone: ctx.timeZone };
    } } satisfies (typeof REPORTS_LIBRARY)[number];
    const otherZone = await conference(V, { reports: [inBrasilia] });
    expect([otherZone.failures, otherZone.divergences]).toEqual([[], []]);
    const withTomorrow = { ...sales, async run(ctx, filters) {
      return { ...(await sales.run(ctx, { ...filters, period: { ...filters.period, to: TOMORROW } })), period: filters.period };
    } } satisfies (typeof REPORTS_LIBRARY)[number];
    const wrongDay = await conference(V, { reports: [withTomorrow] });
    expect(wrongDay.failures).toEqual([]);
    expect(new Set(divergent(wrongDay))).toEqual(new Set(['vendas']));
  }, 120_000);

  it('FIX-F6-W6: compra confirmada no instante da meia-noite (o recebimento com a hora da API, o movimento com a do banco) não vira divergência falsa', async () => {
    const midnight = zonedInstant(TOMORROW, 0, ZONE);
    const late = zonedInstant(TODAY, 23 * 60 + 30, ZONE);
    const at = async (confirmed: Date, moved: Date) => {
      await plant(V, 'purchase_receipts', 'UPDATE public.purchase_receipts SET confirmed_at = $3 WHERE tenant_id = $1 AND company_id = $2', [V.tenantId, V.companyId, confirmed]);
      await plant(V, 'inventory_stock_movements', "UPDATE public.inventory_stock_movements SET created_at = $3 WHERE tenant_id = $1 AND company_id = $2 AND movement_type = 'purchase_receipt'", [V.tenantId, V.companyId, moved]);
    };
    await at(new Date(midnight.getTime() - 200), new Date(midnight.getTime() + 200));
    try {
      expect(await raw(V, 'compras')).toMatchObject({ entradasCents: 50_000, devolvidoCents: 0 });
      expect((await conference(V)).divergences).toEqual([]);
      // Movimento longe do documento continua sendo diferença de verdade.
      await at(late, new Date(midnight.getTime() + 3 * 86_400_000));
      expect(divergent(await conference(V))).toContain('compras');
    } finally {
      await at(late, late);
    }
  }, 120_000);

  it('FIX-F6-W6: a empresa troca de fuso: o fato gravado com o dia do fuso antigo não vira divergência falsa no CMV', async () => {
    const setZone = async (zone: string) => { await adminCompanyScope(admin, V); await admin.query('UPDATE public.companies SET timezone = $2 WHERE id::text = $1', [V.companyId, zone]); };
    // 23:30 no fuso antigo já é o dia seguinte em Noronha: o movimento e o evento têm de sair juntos do período.
    await setZone('America/Noronha');
    try {
      const report = await conference(V);
      expect(report.failures).toEqual([]);
      expect(report.divergences).toEqual([]);
    } finally {
      await setZone(ZONE);
    }
  }, 120_000);

  it('divergência plantada no CMV: acusa 100 centavos, degrada a saúde só da A, a B segue, e nada é corrigido', async () => {
    const planted = `UPDATE public.inventory_stock_movements SET value_cents = value_cents - $4::bigint, resulting_value_cents = resulting_value_cents - $4::bigint
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3`;
    await plant(A, 'inventory_stock_movements', planted, [A.tenantId, A.companyId, ids.posMovement, 100]);
    try {
      const store = new PostgresSchedulerLeaseStore(database);
      const worker = new ReportsWorkerRuntime({
        jobs: [reportsReconciliationJob], lease: new SchedulerLeaseCoordinator(store, 10 * 60_000), slots: store, database, force: true, clock: () => NOW,
        listCompanies: async () => [{ ...A, timeZone: ZONE }, { ...B, timeZone: ZONE }], logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      });
      const { ran } = await worker.tick();
      expect(ran.map((item) => [item.companyId, item.error])).toEqual([[A.companyId, 'REPORTS_RECONCILIATION_DIVERGENT'], [B.companyId, undefined]]);
      expect(financeWorkerJobHealth(A)[0]).toMatchObject({ job: 'conferencia-relatorios', consecutiveFailures: 1 });
      expect(financeWorkerJobHealth(B)[0]).toMatchObject({ consecutiveFailures: 0 });

      const rows = (await trail(A)).filter((row) => row.action === 'reports.reconciliation.divergent');
      const cmv = rows.find((row) => row.changes.report?.[1] === 'cmv')!;
      expect(cmv.changes.differenceCents?.[1]).toBe(100);
      expect([cmv.changes.from?.[1], cmv.changes.to?.[1]]).toEqual([PERIOD.from, PERIOD.to]);
      expect(cmv.changes.lines?.[1]).toEqual(expect.arrayContaining([expect.objectContaining({ check: 'fonte_bruta', label: 'CMV', reportCents: 3_400, sourceCents: 3_300, differenceCents: 100 })]));
      expect(cmv.summary).not.toMatch(/3.?400|3.?300/u);
      // Rodar de novo no mesmo dia não repete a divergência.
      await conference(A);
      expect((await trail(A)).filter((row) => row.action === 'reports.reconciliation.divergent')).toHaveLength(rows.length);
      await adminCompanyScope(admin, A);
      expect((await admin.query('SELECT value_cents::text AS v FROM public.inventory_stock_movements WHERE id = $1', [ids.posMovement])).rows).toEqual([{ v: '-1200' }]);
    } finally {
      await plant(A, 'inventory_stock_movements', planted, [A.tenantId, A.companyId, ids.posMovement, -100]);
    }
    expect((await conference(A)).divergences).toEqual([]);
    expect((await trail(A)).at(-1)?.action).toBe('reports.reconciliation.ok');
  }, 180_000);

  it('divergência plantada nos contratos: título cancelado com a cobrança de pé acusa 33000', async () => {
    const planted = 'UPDATE public.fin_documents SET status = $4 WHERE tenant_id = $1 AND company_id = $2 AND id = $3';
    await plant(A, 'fin_documents', planted, [A.tenantId, A.companyId, ids.contractTitle, 'cancelado']);
    try {
      const report = await conference(A);
      expect(report.divergences.find((item) => item.reportKey === 'contratos')).toMatchObject({ differenceCents: 33_000 });
    } finally {
      await plant(A, 'fin_documents', planted, [A.tenantId, A.companyId, ids.contractTitle, 'ativo']);
    }
  }, 120_000);

  it('defeito no relatório (não na base) também é pego: cada relatório com um total trocado é acusado', async () => {
    const wrong = CHECKED_REPORTS.map((report) => ({ ...report, async run(ctx, filters) {
      const result = await report.run(ctx, filters);
      // O resumo não tem `totals`: o número trocado aparece no bloco dele.
      if (checkOf(report.key).requiresBlock) {
        const [line, ...others] = result.reconciliation;
        return { ...result, reconciliation: [{ ...line!, reportCents: line!.reportCents + 1, differenceCents: line!.differenceCents + 1 }, ...others] };
      }
      const first = checkOf(report.key).variants.find((variant) => variant.totals.every((total) => total.total in result.totals))!.totals[0]!.total;
      return { ...result, totals: { ...result.totals, [first]: (result.totals[first] ?? 0) + 1 } };
    } }) satisfies (typeof REPORTS_LIBRARY)[number]);
    const report = await conference(A, { reports: wrong });
    expect(new Set(divergent(report))).toEqual(new Set(CHECKED_REPORTS.map((item) => item.key)));
  }, 120_000);

  it('venda gravada entre o relatório e a leitura bruta não vira divergência (um retrato só)', async () => {
    let written = 0;
    const sales = REPORTS_LIBRARY.find((item) => item.key === 'vendas')!;
    const racing = { ...sales, async run(ctx, filters) {
      const result = await sales.run(ctx, filters);
      // Outra conexão grava e confirma depois que o relatório terminou de ler.
      await posSale(A, { terminal: ids.terminalA!, register: ids.registerA! }, null, ids.itemA!, 1_111, new Date());
      written += 1;
      return result;
    } } satisfies (typeof REPORTS_LIBRARY)[number];
    const report = await conference(A, { reports: [racing] });
    expect(written).toBeGreaterThan(0);
    expect(report).toMatchObject({ divergences: [], failures: [] });
    expect((await conference(A)).divergences).toEqual([]);
  }, 120_000);

  it('a leitura é só leitura e tem tempo-limite; a falha de um relatório não para os outros', async () => {
    const base = checkOf('cmv');
    const withRead = (read: (tx: DatabaseTransaction) => Promise<unknown>): ReportCheck[] => REPORT_CHECKS.map((check) => (check.reportKey !== 'cmv' ? check
      : { ...base, variants: [{ ...base.variants[0]!, read: async (tx) => { await read(tx); return {}; } }] }));
    const writing = await conference(B, { checks: withRead((tx) => tx.execute(sql`UPDATE public.companies SET name = name`)) });
    expect(new Set(writing.failures.map((item) => item.reportKey))).toEqual(new Set(['cmv']));
    expect(writing.checked).toBeGreaterThan(10);
    const slow = await conference(B, { checks: withRead((tx) => tx.execute(sql`SELECT pg_catalog.pg_sleep(5)`)), statementTimeoutMs: 1_500 });
    expect(new Set(slow.failures.map((item) => `${item.reportKey}:${item.code}`))).toEqual(new Set(['cmv:REPORT_TIMEOUT']));
  }, 120_000);

  it('uma empresa não lê a outra: a rodada da B não vê nada da A', async () => {
    const job = createReportsReconciliationJob(() => runtime());
    expect(job.name).toBe('conferencia-relatorios');
    expect(await raw(B, 'vendas')).toMatchObject({ faturamentoCents: 7_777, vendas: 1, faturamentoPdvCents: 0 });
    // Contexto da B pedindo os números da A: o RLS devolve vazio.
    const crossed = await postgresReportReadExecutor(database).run({ ...B, businessUnitIds: 'all', statementTimeoutMs: 30_000 }, ({ tx }) =>
      checkOf('vendas').variants[0]!.read(tx, { ...A, timeZone: ZONE, today: TOMORROW, now: NOW.toISOString(), ...PERIOD }));
    expect(crossed).toMatchObject({ faturamentoCents: 0, faturamentoPdvCents: 0 });
  });

  it('o dia do caixa é o da empresa: 23:30 em Manaus conta no dia 5, não no 6', async () => {
    const day = (date: string, timeZone: string) => raw(M, 'vendas', 0, { from: date, to: date, timeZone });
    expect(await day('2026-12-05', 'America/Manaus')).toMatchObject({ faturamentoPdvCents: 4_321, vendasPdv: 1 });
    expect(await day('2026-12-06', 'America/Manaus')).toMatchObject({ faturamentoPdvCents: 0 });
    // FIX-F6-RISCO: o dia está gravado na venda; ler com outro fuso não o muda (antes, em São Paulo ela ia para o dia 6).
    expect(await day('2026-12-05', SAO_PAULO)).toMatchObject({ faturamentoPdvCents: 4_321, vendasPdv: 1 });
    expect(await day('2026-12-06', SAO_PAULO)).toMatchObject({ faturamentoPdvCents: 0 });
    // "Hoje" e os períodos seguem o fuso gravado: à 01:00 de São Paulo ainda é o dia anterior em Manaus.
    const report = await conference(M, { reports: [], checks: [] }, new Date('2026-12-06T04:00:00.000Z'));
    expect(report.businessDate).toBe('2026-12-06');
    expect((await conference(M, { reports: [], checks: [] }, new Date('2026-12-06T03:59:00.000Z'))).businessDate).toBe('2026-12-05');
  });
});
