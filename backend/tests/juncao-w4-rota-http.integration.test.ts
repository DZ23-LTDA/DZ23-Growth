import { createHash, randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { DATASET_WORKSPACE_MODULE } from '../api/src/plugins/reports-builder.js';
import { definitionExportResolver } from '../api/src/reports/builder/definition-export.js';
import { postgresCompanyTimeZone, postgresReportReadExecutor } from '../api/src/reports/engine/index.js';
import { createPendingExportsJob, postgresRequesterAccess } from '../api/src/reports/export/export-jobs.js';
import { postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import { postgresDefinitionsRepository, postgresViewsRepository } from '../api/src/reports/views/index.js';
import { REPORTS_JOBS } from '../api/src/scheduler/reports-jobs.js';
import { workerAuditRequest } from '../api/src/scheduler/operations-worker.runtime.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { ReportExportStorage } from '../api/src/reports/export/export.service.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * JUNCAO-W4 (F6 onda 4): prova PELA ROTA HTTP do app montado (`buildApp` com as junções da C6, D1, D2 e I1 aplicadas), num
 * banco novo com todas as migrações, lendo como dz23_app com RLS forçado. O cenário é o fechado da C6 (empresa A, fuso
 * America/Sao_Paulo, "agora" 21/12/2026 12h, período 2026-12-01..2026-12-21). Pela rota:
 *   1. GET /api/reports/library/indicadores → ticket 31000, margem sem base (PEND-330), inadimplência 1500 bp, PMR 31, PMP 30 (C6);
 *   2. GET /api/reports/indicators/operational-summary → 200 com os blocos (I1);
 *   3. POST /api/reports/views + GET /api/reports/views/:id/run → a visão salva roda com os números da biblioteca (D1);
 *      POST /api/reports/definitions + GET /:id/run → o personalizado soma 62000 (D1);
 *   4. GET /api/reports/library/indicadores/export e /api/reports/definitions/:id/export → arquivo com SHA-256 igual ao da
 *      linha gravada em report_exports e ao da trilha (D2 + J13 da junção);
 *   5. POST /api/reports/exports → 202 pendente; a rotina `exportacoes-pendentes` do worker:relatorios (a MESMA lista
 *      `REPORTS_JOBS`, com armazenamento em memória no lugar do MinIO) gera o arquivo; GET /api/reports/exports/:id → pronto;
 *      download → 302.
 * Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;

const TIME_ZONE = 'America/Sao_Paulo';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const PERIODO = 'preset=personalizado&from=2026-12-01&to=2026-12-21';
const OWNER: EffectiveAccess = { profileId: 'teste', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const sha = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');

class MemoriaArmazenamento implements ReportExportStorage {
  readonly objects = new Map<string, Uint8Array>();
  async putObject(input: { key: string; body: Uint8Array }) { this.objects.set(input.key, input.body); }
  async deleteObject(key: string) { this.objects.delete(key); }
  async createSignedDownloadUrl(input: { key: string }) { return `https://armazenamento.sintetico.test/${input.key}`; }
}

describeWithDatabase('JUNCAO-W4: rotas HTTP da onda 4 no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let trail: AuditTrailService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  const ids: Record<string, string> = {};
  const storage = new MemoriaArmazenamento();
  const ownerId = `u-dono-w4-${randomUUID().slice(0, 8)}`;
  let number = 9000;
  let keyCount = 0;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-21' });
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let token = '';

  async function sale(scope: EstoqueScope, draft: Partial<SalesDocumentDraft> & Pick<SalesDocumentDraft, 'issueDate' | 'items'>, cancel = false): Promise<string> {
    number += 1;
    const repository = new DrizzleSalesRepository(database);
    return database.withTenantScope(scope, async (tx) => {
      const created = await repository.create(tx, scope, {
        kind: 'venda', number, status: 'confirmada', partyId: ids.clienteA!, ownerId: 'u-ana', ...draft,
      } as SalesDocumentDraft, 'teste:w4');
      if (cancel) await repository.transition(tx, scope, created.id, 'cancelada', 'teste:w4', 'Cancelada no cenário SINTETICO');
      return created.id;
    });
  }

  async function posSale(input: { at: string; productId: string; totalCents: number }): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [ids.u1]);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, vendor, discount, subtotal, total, status,
        discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, $5, NULL, 0, $6, $6, 'concluida', 0, $7, $7, 0, $8, 'teste:w4')`,
    [id, A.tenantId, A.companyId, ids.shift, ids.terminal, (input.totalCents / 100).toFixed(2), input.totalCents, input.at]);
    await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents)
      VALUES ($1, $2, $3, $4, $5, 'Parafuso SINTETICO', '1.000', $6, $7, 0, 0)`,
    [randomUUID(), A.tenantId, A.companyId, id, input.productId, (input.totalCents / 100).toFixed(2), input.totalCents]);
    await admin.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents) VALUES ($1, $2, $3, $4, 'dinheiro', $5, $6)`,
      [randomUUID(), A.tenantId, A.companyId, id, (input.totalCents / 100).toFixed(2), input.totalCents]);
    return id;
  }

  const post = (phase: string, requests: Array<Omit<StockMovementRequest, 'effectKey' | 'reason'>>) => database.withTenantScope(A, (tx) => ledger.post(tx, A, 'semeio-w4',
    requests.map((request) => ({ ...request, effectKey: `w4:${phase}:${keyCount += 1}`, reason: 'SINTETICO JUNCAO-W4' }))));

  async function datePhase(phase: string, instant: string): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('UPDATE public.inventory_stock_movements SET created_at = $3::timestamptz WHERE tenant_id = $1 AND company_id = $2 AND effect_key LIKE $4',
        [A.tenantId, A.companyId, instant, `w4:${phase}:%`]);
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  async function title(scope: EstoqueScope, input: { direction: 'receber' | 'pagar'; competence: string; due: string; cents: number }): Promise<string> {
    const documentId = randomUUID();
    const installmentId = randomUUID();
    const categoryId = scope === A ? (input.direction === 'receber' ? ids.catReceitaA! : ids.catDespesaA!) : ids.catReceitaB!;
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, description, competence_date, total_cents, installments_count, owner_id, created_by)
        VALUES ($1, $2, $3, $4, 'Título SINTETICO W4', $5::date, $6, 1, 'u-dono', 'teste:w4')`, [documentId, scope.tenantId, scope.companyId, input.direction, input.competence, input.cents]);
      await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by)
        VALUES ($1, $2, $3, 1, $4, $5, 'teste:w4')`, [scope.tenantId, scope.companyId, documentId, categoryId, input.cents]);
      await admin.query(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by)
        VALUES ($1, $2, $3, $4, 1, $5::date, $6, 'u-dono', 'teste:w4')`, [installmentId, scope.tenantId, scope.companyId, documentId, input.due, input.cents]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await adminCompanyScope(admin, scope);
    return installmentId;
  }

  async function settle(scope: EstoqueScope, installmentId: string, paidOn: string, cents: number, reversalOf?: string): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.fin_settlements (id, tenant_id, company_id, installment_id, kind, reversal_of, paid_on, bank_account_id, principal_cents, total_cents,
        method, source, reason, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, $9, 'pix', 'manual', $10, 'teste:w4')`,
    [id, scope.tenantId, scope.companyId, installmentId, reversalOf ? 'estorno' : 'baixa', reversalOf ?? null, paidOn, scope === A ? ids.bankA : ids.bankB, cents,
      reversalOf ? 'Estorno SINTETICO W4' : null]);
    return id;
  }

  const get = (url: string) => context.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  const send = (method: 'POST' | 'PATCH', url: string, payload: unknown) => context.app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${token}` } });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'juncao-w4', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];

    // --- O cenário fechado da C6 (o mesmo do f6-relatorio-indicadores) ---
    ids.u1 = await createBusinessUnit(admin, A, `W4U1${randomUUID().slice(0, 4).toUpperCase()}`);
    ids.p1 = await createCatalogProduct(admin, A, { name: 'Parafuso' });
    ids.p2 = await createCatalogProduct(admin, A, { name: 'Porca' });
    ids.P = await createCatalogProduct(admin, A, { name: 'Produto P' });
    ids.Q = await createCatalogProduct(admin, A, { name: 'Produto Q' });
    ids.item = await createCatalogProduct(admin, A, { name: 'Mensalidade', type: 'servico' });
    ids.clienteA = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer']::text[], 'Cliente SINTETICO', 'dono', 'teste:w4', 'teste:w4')`, [ids.clienteA, A.tenantId, A.companyId]);

    await sale(A, { issueDate: '2026-12-05', items: [
      { itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '2', unitPriceCents: 15000 },
      { itemId: ids.p2!, description: 'Porca SINTETICO', quantity: '1', unitPriceCents: 20000 }] });
    await sale(A, { issueDate: '2026-12-06', origin: 'pdv', ownerId: 'sistema:pdv', internalNotes: '{"pdvSaleId":"SINTETICO"}',
      items: [{ itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '1', unitPriceCents: 12000 }] });
    await sale(A, { issueDate: '2026-12-07', items: [{ itemId: ids.p2!, description: 'Porca SINTETICO', quantity: '1', unitPriceCents: 20000 }] }, true);
    await sale(A, { issueDate: '2026-11-15', items: [{ itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '1', unitPriceCents: 40000 }] });

    ids.terminal = randomUUID();
    ids.shift = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [ids.u1]);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Caixa SINTETICO', $4, 'teste:w4', 'teste:w4')`, [ids.terminal, A.tenantId, A.companyId, `W4-${ids.terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, 'Bruno SINTETICO', 'fechado', 0, 0, '2026-12-06T11:00:00Z', 'u-bruno')`, [ids.shift, A.tenantId, A.companyId, ids.terminal]);
    await posSale({ at: '2026-12-06T15:00:00Z', productId: ids.p1!, totalCents: 12000 });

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

    for (const [scope, key] of [[A, 'A'], [B, 'B']] as const) {
      ids[`bank${key}`] = randomUUID();
      await adminCompanyScope(admin, scope);
      await admin.query(`INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_date, created_by)
        VALUES ($1, $2, $3, 'Banco SINTETICO', 'corrente', '2026-01-01', 'teste:w4')`, [ids[`bank${key}`], scope.tenantId, scope.companyId]);
      ids[`catReceita${key}`] = randomUUID();
      await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by)
        VALUES ($1, $2, $3, 'Vendas SINTETICO', 'receita', 'receita_bruta', 'teste:w4')`, [ids[`catReceita${key}`], scope.tenantId, scope.companyId]);
    }
    ids.catDespesaA = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by)
      VALUES ($1, $2, $3, 'Fornecedores SINTETICO', 'despesa', 'despesas_operacionais', 'teste:w4')`, [ids.catDespesaA, A.tenantId, A.companyId]);

    const r1 = await title(A, { direction: 'receber', competence: '2026-11-21', due: '2026-12-03', cents: 30000 });
    await settle(A, r1, '2026-12-01', 30000);
    const r2 = await title(A, { direction: 'receber', competence: '2026-11-01', due: '2026-11-30', cents: 70000 });
    await settle(A, r2, '2026-12-11', 70000);
    await title(A, { direction: 'receber', competence: '2026-11-25', due: '2026-12-10', cents: 15000 });
    await title(A, { direction: 'receber', competence: '2026-12-01', due: '2026-12-21', cents: 55000 });
    const e = await title(A, { direction: 'receber', competence: '2026-11-20', due: '2026-11-25', cents: 5000 });
    const eBaixa = await settle(A, e, '2026-12-02', 5000);
    await settle(A, e, '2026-12-03', 5000, eBaixa);
    const f = await title(A, { direction: 'receber', competence: '2026-12-15', due: '2026-12-30', cents: 8000 });
    await settle(A, f, '2026-12-10', 8000);
    ids.g = await title(A, { direction: 'receber', competence: '2026-12-01', due: '2026-12-09', cents: 7777 });
    await adminCompanyScope(admin, A);
    await admin.query(`UPDATE public.fin_installments SET status = 'cancelada', cancelled_at = now(), cancel_reason = 'Cancelada SINTETICO W4', updated_by = 'teste:w4'
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3`, [A.tenantId, A.companyId, ids.g]);
    const p1 = await title(A, { direction: 'pagar', competence: '2026-11-20', due: '2026-12-05', cents: 20000 });
    await settle(A, p1, '2026-12-05', 20000);
    const p2 = await title(A, { direction: 'pagar', competence: '2026-10-31', due: '2026-12-15', cents: 20000 });
    await settle(A, p2, '2026-12-15', 20000);
    await title(B, { direction: 'receber', competence: '2026-11-01', due: '2026-12-05', cents: 5000 });

    ids.contract = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_frequency, billing_day, start_date, end_mode,
        payment_method, activated_at, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 1, $4, 'ativo', 'mensal', 10, '2026-01-01'::date, 'sem_fim', 'pix', '2026-01-01T12:00:00Z'::timestamptz, 'u-dono', 'teste:w4', 'teste:w4')`,
    [ids.contract, A.tenantId, A.companyId, ids.clienteA]);
    await admin.query(`INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price)
      VALUES ($1, $2, $3, 1, $4, 'Mensalidade SINTETICO', 1, 300.00::numeric)`, [A.tenantId, A.companyId, ids.contract, ids.item]);

    // Quem pediu a exportação em segundo plano: vínculo ativo de dono na empresa A (o worker relê no banco).
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'company_owner', 'active')",
      [randomUUID(), A.tenantId, A.companyId, ownerId]);

    // --- O app montado: as rotas reais da biblioteca, do resumo, do construtor e da exportação, no Postgres ---
    const executor = postgresReportReadExecutor(database);
    const timeZoneOf = postgresCompanyTimeZone(database);
    const stamp = '2026-12-01T00:00:00.000Z';
    context = await buildTestApp({}, {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      auditTrailRepository: new DrizzleAuditTrailRepository(database),
      usersFallbackData: { users: [{ id: ownerId, email: 'dono-w4@exemplo.test', status: 'active', profile: { displayName: 'Dono SINTETICO' }, createdAt: stamp, updatedAt: stamp }] },
      companiesFallbackData: { companies: [{ id: A.companyId, tenantId: A.tenantId, slug: `w4-${A.companyId.slice(0, 8)}`, name: 'Empresa A SINTETICO', status: 'active',
        type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: {
        tenantMemberships: [{ actorId: ownerId, tenantId: A.tenantId, role: 'operator', status: 'active' }],
        companyMemberships: [{ actorId: ownerId, tenantId: A.tenantId, companyId: A.companyId, role: 'company_owner', status: 'active' }],
      },
      reportsLibrary: { executor, timeZoneOf, now: () => NOW },
      reportsOperationalSummary: { executor, timeZoneOf, now: () => NOW },
      reportsBuilder: { definitions: postgresDefinitionsRepository(database), views: postgresViewsRepository(database), executor, timeZoneOf, now: () => NOW, audit: trail },
      reportsExports: { backend: postgresReportExportBackend(database), storage, executor, timeZoneOf, now: () => NOW },
    });
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(OWNER);
    const issued = Math.floor(Date.now() / 1_000);
    token = await new SignJWT({ tenantId: A.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId: A.tenantId, companyId: A.companyId }] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(ownerId).setIssuedAt(issued).setExpirationTime(issued + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }, 240_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await context?.close().catch(() => undefined);
    if (tenantId) {
      for (const table of ['report_exports', 'report_saved_views', 'report_definition_versions', 'report_definitions', 'company_memberships']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      }
    }
    await database?.shutdown().catch(() => undefined);
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    await admin.end();
  }, 120_000);

  it('1. GET /api/reports/library/indicadores devolve os valores do plano (ticket 31000, margem sem base (PEND-330), inadimplência 1500 bp, PMR 31, PMP 30)', async () => {
    const list = await get('/api/reports/library');
    expect(list.statusCode, list.body).toBe(200);
    expect((list.json().data.items as Array<{ key: string }>).map((item) => item.key)).toContain('indicadores');
    const response = await get(`/api/reports/library/indicadores?${PERIODO}`);
    expect(response.statusCode, response.body).toBe(200);
    const report = response.json().data.report;
    expect(report.reportKey).toBe('indicadores');
    expect(report.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    // PEND-330: nenhum item vendido tem custo lançado (o CMV do cenário é de outro produto).
    expect(report.totals).toMatchObject({ ticket_medio: 31000, margem_bruta_gerencial_bp: null, inadimplencia_bp: 1500, pmr_dias: 31, pmp_dias: 30,
      contratos_receita_recorrente_mensal: 30000 });
    expect(report.restricted).toEqual([]);
    expect(report.partial).toBe(false);
  });

  it('2. GET /api/reports/indicators/operational-summary abre (200) com os blocos calculados no servidor', async () => {
    const response = await get(`/api/reports/indicators/operational-summary?${PERIODO}`);
    expect(response.statusCode, response.body).toBe(200);
    const summary = response.json().data.summary;
    expect(summary.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    expect(summary.timeZone).toBe(TIME_ZONE);
    expect(summary.restricted).toEqual([]);
    expect(summary.blocks.caixa).toMatchObject({ salesCents: 12000, salesCount: 1 });
    expect(summary.blocks.financeiro).not.toBeNull();
  });

  it('3. uma visão salva roda pela rota (biblioteca) e o personalizado soma 62000', async () => {
    const view = await send('POST', '/api/reports/views', {
      name: 'Indicadores de dezembro SINTETICO', target: { kind: 'biblioteca', reportKey: 'indicadores' },
      filters: { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21' }, idempotencyKey: 'visao-w4-SINTETICO-0001',
    });
    expect(view.statusCode, view.body).toBe(201);
    const viewId = view.json().data.view.id as string;
    const ran = await get(`/api/reports/views/${viewId}/run`);
    expect(ran.statusCode, ran.body).toBe(200);
    expect(ran.json().data.report.totals).toMatchObject({ ticket_medio: 31000, margem_bruta_gerencial_bp: null, inadimplencia_bp: 1500, pmr_dias: 31, pmp_dias: 30 });

    const definition = await send('POST', '/api/reports/definitions', {
      name: 'Vendas por produto SINTETICO', definition: { dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido'], period: { preset: 'mes_atual' } },
    });
    expect(definition.statusCode, definition.body).toBe(201);
    ids.definition = definition.json().data.definition.id as string;
    const custom = await get(`/api/reports/definitions/${ids.definition}/run`);
    expect(custom.statusCode, custom.body).toBe(200);
    expect(custom.json().data.report.totals).toMatchObject({ faturamento_liquido: 62000 });
  });

  it('4. exportação na hora (biblioteca e personalizado) gera arquivo com SHA-256 igual ao da linha e da trilha', async () => {
    for (const url of [`/api/reports/library/indicadores/export?format=csv&${PERIODO}`, `/api/reports/definitions/${ids.definition}/export?format=xlsx&${PERIODO}`]) {
      const response = await get(url);
      expect(response.statusCode, response.body.slice(0, 300)).toBe(200);
      const digest = sha(response.rawPayload);
      expect(response.headers['x-dz23-export-sha256']).toBe(digest);
      const exportId = String(response.headers['x-dz23-export-id']);
      const row = await admin.query('SELECT status, sha256, source_kind, storage_key FROM public.report_exports WHERE tenant_id = $1 AND id = $2', [tenantId, exportId]);
      expect(row.rows[0]).toMatchObject({ status: 'pronto', sha256: digest });
      expect(String(row.rows[0].storage_key)).toMatch(new RegExp(`^tenants/${A.tenantId}/companies/${A.companyId}/reports/exports/${exportId}\\.`, 'u'));
      expect(Buffer.from(storage.objects.get(String(row.rows[0].storage_key))!)).toEqual(response.rawPayload);
      const audited = await admin.query("SELECT company_id FROM public.audit_trail WHERE tenant_id = $1 AND action = 'reports.export.created' AND record_id = $2", [tenantId, exportId]);
      expect(audited.rows).toEqual([{ company_id: A.companyId }]);
    }
    const kinds = await admin.query('SELECT source_kind, definition_version FROM public.report_exports WHERE tenant_id = $1 ORDER BY source_kind', [tenantId]);
    expect(kinds.rows).toEqual([{ source_kind: 'biblioteca', definition_version: null }, { source_kind: 'personalizado', definition_version: 1 }]);
  });

  it('5. pedido em segundo plano (202) é gerado pela rotina exportacoes-pendentes do worker:relatorios; depois pronto e download 302', async () => {
    const requested = await send('POST', '/api/reports/exports', {
      source: { kind: 'biblioteca', reportKey: 'indicadores' }, format: 'xlsx', filters: { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21' },
      idempotencyKey: 'pedido-w4-SINTETICO-0001',
    });
    expect(requested.statusCode, requested.body).toBe(202);
    const exportId = requested.json().data.export.id as string;
    expect(requested.json().data.export.status).toBe('pendente');

    // A rotina real da lista REPORTS_JOBS (o mesmo nome e intervalo), com o runtime no Postgres e o armazenamento em memória.
    const real = REPORTS_JOBS.find((job) => job.name === 'exportacoes-pendentes');
    expect(real).toBeDefined();
    const backend = postgresReportExportBackend(database);
    const job = createPendingExportsJob(() => ({
      service: new ReportExportService<unknown>({
        backend, storage, executor: postgresReportReadExecutor(database), reports: REPORTS_LIBRARY, clock: () => NOW,
        definitions: definitionExportResolver({ repository: postgresDefinitionsRepository(database), workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module] }),
      }),
      requesterAccess: postgresRequesterAccess(backend, new AccessService(new DatabaseAccessRepository(database))),
      audit: { sink: trail, request: workerAuditRequest('worker:relatorios') },
    }));
    expect({ name: job.name, everyMs: job.everyMs }).toEqual({ name: real!.name, everyMs: real!.everyMs });
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
    const ctx = { now: NOW, scope: { tenantId: A.tenantId, companyId: A.companyId }, timeZone: TIME_ZONE, today: '2026-12-21', database, logger,
      checkpoint: async () => undefined } as unknown as FinanceJobContext;
    expect(await job.run(ctx)).toEqual({ processed: 1, failed: 0 });
    expect(await job.run(ctx)).toEqual({ processed: 0, failed: 0 });

    const detail = await get(`/api/reports/exports/${exportId}`);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().data.export).toMatchObject({ status: 'pronto', format: 'xlsx', rowCount: 9 }); // PEND-218: +1, a linha da margem sem CBS e IBS.
    const download = await get(`/api/reports/exports/${exportId}/download`);
    expect(download.statusCode, download.body).toBe(302);
    expect(download.headers.location).toMatch(new RegExp(`/tenants/${A.tenantId}/companies/${A.companyId}/reports/exports/${exportId}\\.xlsx$`, 'u'));
    const audited = await admin.query("SELECT action FROM public.audit_trail WHERE tenant_id = $1 AND record_id = $2 ORDER BY action", [tenantId, exportId]);
    expect(audited.rows.map((row) => row.action)).toEqual(['reports.export.created', 'reports.export.downloaded', 'reports.export.requested']);
  });
});
