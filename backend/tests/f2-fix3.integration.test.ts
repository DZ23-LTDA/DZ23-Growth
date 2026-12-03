import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleSalesFinanceRefs, createSalesReceivablesAdapter } from '../api/src/finance/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { handleUpdateWorkspaceRecord } from '../api/src/routes/workspace-records/index.js';
import { NoopInventoryPort } from '../api/src/sales/index.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CommissionWriteContext } from '../api/src/commissions/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX3 no Postgres real (banco descartável dz23_f2_fix3, como dz23_app), pelos caminhos de
 * produção (SalesService + SalesReceivablesAdapter + CommissionsService + rota do Financeiro com o
 * repositório de verdade):
 *   1. venda em 2 parcelas, comissão por recebimento: 1ª recebida no Financeiro, cancelar a 2ª pelo
 *      Financeiro → 409; a comissão libera só a metade (não 100 %);
 *   2. baixa parcial no título do pagamento de comissão → cancelar o pagamento 409 e nada desfeito;
 *   3. vencimento do título da comissão travado (o mesmo dia em outro formato passa);
 *   5. situação vazia/desconhecida conta no valor em aberto do cliente (limite de crédito);
 *   6. categoria, centro de custo e conta da venda: só desta empresa (a empresa B do mesmo inquilino
 *      não serve) e no escopo do perfil; recusa sem gravar nada.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-fix3-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const PARTY = randomUUID();
const PARTY_OPEN = randomUUID();
const ITEM = randomUUID();
const RECEIVE_SP = randomUUID();
const BILLING_SP = randomUUID();
const CC_A = randomUUID();
const CC_B = randomUUID();
const CAT_A = randomUUID();
const owner = 'user-fix3-dono';

type Body = { data: any; error: { code: string; message: string } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

describeWithDatabase('F2-FIX3: correções da revisão da onda 3 no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let commissions: CommissionsService<DatabaseTransaction>;
  let sales: SalesService<DatabaseTransaction>;
  let server: FastifyInstance;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    const receivables = createSalesReceivablesAdapter(database);
    commissions = new CommissionsService(drizzleCommissionStore(database), { receivables });
    sales = new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database),
      lookups: postgresSalesLookups(database),
      receivables,
      commissions,
      inventory: new NoopInventoryPort<DatabaseTransaction>(),
      today: () => '2026-12-02',
    });
    await cleanup();
    for (const [id, name] of [[PARTY, 'Cliente Duas Parcelas Ltda'], [PARTY_OPEN, 'Cliente Em Aberto Ltda']] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, $5, $5, $5)`, [id, tenantId, companyA, name, owner],
      );
    }
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Consultoria', $4, 1000.00, 'dono')`,
      [ITEM, tenantId, companyA, `SKU-FIX3-${randomUUID()}`],
    );
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Rita Recebimento', 'user-rita', 'teste:fixture')`, [RECEIVE_SP, tenantId, companyA]);
    await admin.query(`INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, percent_bp, base, created_by) VALUES ($1, $2, $3, 'geral', 1000, 'recebimento', 'teste:fixture')`, [tenantId, companyA, RECEIVE_SP]);
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Fábio Faturamento', 'user-fabio', 'teste:fixture')`, [BILLING_SP, tenantId, companyA]);
    await admin.query(`INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, percent_bp, base, created_by) VALUES ($1, $2, $3, 'geral', 500, 'faturamento', 'teste:fixture')`, [tenantId, companyA, BILLING_SP]);
    // Catálogos do Financeiro: centro de custo e categoria da empresa A; centro de custo da empresa B
    // (mesmo inquilino); conta bancária conhecida pela A só por já estar num lançamento dela (F1).
    for (const [id, company, resource, name] of [[CC_A, companyA, 'finance-cost-centers', 'Loja'], [CC_B, companyB, 'finance-cost-centers', 'Loja B'], [CAT_A, companyA, 'finance-categories', 'Vendas']] as const) {
      await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)`,
        [id, tenantId, company, resource, JSON.stringify({ name }), owner]);
    }
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`,
      [randomUUID(), tenantId, companyA, JSON.stringify({ direction: 'pagar', customer: 'Aluguel', amount: 10, status: 'paga', bankAccountId: 'conta-itau-a' }), owner]);
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`,
      [randomUUID(), tenantId, companyB, JSON.stringify({ direction: 'pagar', customer: 'Aluguel B', amount: 10, status: 'paga', bankAccountId: 'conta-itau-b' }), owner]);
    server = await buildServer();
  });

  afterAll(async () => {
    await server?.close();
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    for (const nameOf of ['commission_payout_lines', 'commission_payouts']) await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1 AND reversed_entry_id IS NOT NULL', [tenantId]);
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId, { extraStatements: [['DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]]] });
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const nameOf of ['commission_rules', 'salespeople', 'catalog_items', 'parties']) {
      await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    }
  }

  async function buildServer(): Promise<FastifyInstance> {
    const access = new InMemoryAccessRepository();
    const presets = access.seedPresets(scopeA);
    access.addMember(scopeA, { userId: owner, companyRole: 'company_owner', tenantRole: 'tenant_owner', accessProfileId: presets.dono });
    const instance = Fastify();
    instance.decorateRequest('authenticated', false);
    instance.decorateRequest('actor', undefined);
    instance.decorateRequest('membershipContext', undefined);
    instance.decorateRequest('authContext', undefined);
    instance.decorate('workspaceRecords', new WorkspaceRecordsRepository(database));
    instance.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined, assertStateTransition: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
    instance.decorate('automation', { executeEvent: async () => undefined } as unknown as FastifyInstance['automation']);
    instance.decorate('billing', { features: { requireFeature: async () => ({}) } } as unknown as FastifyInstance['billing']);
    instance.decorate('access', new AccessService(access));
    instance.decorate('config', ConfigService.fromEnv(validEnv()));
    instance.addHook('onRequest', async (request) => {
      request.authenticated = true;
      request.actor = { id: owner, role: 'tenant_owner', tenantId, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: owner, tenantId, companyId: companyA,
        tenantMembership: { tenantId, actorId: owner, role: 'tenant_owner', status: 'active' },
        companyMembership: { tenantId, companyId: companyA, actorId: owner, role: 'company_owner', status: 'active' },
        tenantRole: 'tenant_owner', companyRole: 'company_owner', status: 'active',
        allowedCompanyIds: [companyA], allowedBusinessUnitIds: [], roles: ['tenant_owner', 'company_owner'],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(instance);
    instance.patch('/api/finance/:id', async (request) => handleUpdateWorkspaceRecord(request, instance, 'finance'));
    await instance.ready();
    return instance;
  }

  async function patchFinance(id: string, payload: Record<string, unknown>) {
    const response = await server.inject({ method: 'PATCH', url: `/api/finance/${id}`, payload });
    return { status: response.statusCode, body: response.json() as Body };
  }

  const salesContext = (overrides: Partial<SalesContext> = {}): SalesContext => ({
    scope: scopeA, actorId: owner, canApprove: true, audit: async () => undefined, authorize: () => undefined, ...overrides,
  });
  const commissionContext = (): CommissionWriteContext => ({ scope: scopeA, actorId: owner, audit: async () => undefined, authorize: () => undefined });

  async function titlesOf(saleId: string): Promise<Array<{ id: string; installment: number; status: string }>> {
    const { rows } = await admin.query(
      `SELECT r.id::text AS id, l.installment, r.data->>'status' AS status FROM public.sales_receivable_links l
         JOIN public.workspace_records r ON r.id = l.workspace_record_id WHERE l.tenant_id = $1 AND l.sale_id = $2 ORDER BY l.installment`,
      [tenantId, saleId],
    );
    return rows as Array<{ id: string; installment: number; status: string }>;
  }

  async function countSales(): Promise<number> {
    return Number((await admin.query('SELECT count(*)::int AS n FROM public.sales_documents WHERE tenant_id = $1', [tenantId])).rows[0].n);
  }

  it('achado 1: 2 parcelas, 1ª recebida; cancelar a 2ª pelo Financeiro → 409 e a comissão por recebimento libera só a metade', async () => {
    const sale = await sales.create(salesContext(), {
      kind: 'venda', idempotencyKey: `fix3-duas-${randomUUID()}`, partyId: PARTY, salespersonId: RECEIVE_SP, issueDate: '2026-11-05',
      items: [{ itemId: ITEM, quantity: '1', unitPriceCents: 100000 }],
      installments: [
        { number: 1, dueDate: '2026-11-05', amountCents: 50000, method: 'pix' },
        { number: 2, dueDate: '2026-12-05', amountCents: 50000, method: 'boleto' },
      ],
    });
    const [first, second] = await titlesOf(sale.id);
    expect([first!.status, second!.status]).toEqual(['aberta', 'aberta']);

    const paid = await patchFinance(first!.id, { status: 'paga', paidAt: '2026-11-05T12:00:00.000Z', paidAmountCents: 50000 });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    const refused = await patchFinance(second!.id, { status: 'cancelada' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'RECEIVABLE_FROM_SALE_LOCKED',
      message: `Este título veio da Venda nº ${sale.number} e só é cancelado pelo cancelamento da venda. Cancele a venda em Vendas.`,
    });
    expect((await titlesOf(sale.id)).map((title) => title.status)).toEqual(['paga', 'aberta']);

    // Mesmo se a 2ª ficasse cancelada por fora (legado, direto no banco), a comissão não libera 100 %.
    await admin.query(`UPDATE public.workspace_records SET data = jsonb_set(data, '{status}', '"cancelada"') WHERE id = $1`, [second!.id]);
    const { payout } = await commissions.createPayout(commissionContext(), {
      salespersonId: RECEIVE_SP, from: '2026-11-01', to: '2026-11-30', dueDate: '2026-12-10', idempotencyKey: `fix3-metade-${randomUUID()}`,
    });
    expect(payout.totalCents).toBe(5000);
  });

  it('achados 2 e 3: baixa parcial no título do pagamento → cancelar 409 e nada desfeito; vencimento travado', async () => {
    await sales.create(salesContext(), {
      kind: 'venda', idempotencyKey: `fix3-fat-${randomUUID()}`, partyId: PARTY, salespersonId: BILLING_SP, issueDate: '2026-10-05',
      items: [{ itemId: ITEM, quantity: '1', unitPriceCents: 100000 }],
      installments: [{ number: 1, dueDate: '2026-10-05', amountCents: 100000, method: 'pix' }],
    });
    const { payout } = await commissions.createPayout(commissionContext(), {
      salespersonId: BILLING_SP, from: '2026-10-01', to: '2026-10-31', dueDate: '2026-11-10', idempotencyKey: `fix3-parcial-${randomUUID()}`,
    });
    expect(payout.totalCents).toBe(5000);

    const due = await patchFinance(payout.payableRecordId, { dueAt: '2026-11-30' });
    expect(due.status).toBe(409);
    expect(due.body.error?.code).toBe('PAYABLE_FROM_COMMISSION_LOCKED');
    expect((await patchFinance(payout.payableRecordId, { dueAt: '2026-11-10T00:00:00.000Z' })).status).toBe(409); // dia 09 em São Paulo
    expect((await patchFinance(payout.payableRecordId, { dueAt: '2026-11-10' })).status).toBe(200);

    const partial = await patchFinance(payout.payableRecordId, { paidAmount: 10 });
    expect(partial.status, JSON.stringify(partial.body)).toBe(200);
    await expect(commissions.cancelPayout(commissionContext(), payout.id, { reason: 'valor errado' }))
      .rejects.toMatchObject({ code: 'COMMISSION_PAYOUT_PARTIALLY_PAID', statusCode: 409 });
    expect((await admin.query('SELECT status FROM public.commission_payouts WHERE id = $1', [payout.id])).rows[0]).toEqual({ status: 'aberto' });
    expect((await admin.query("SELECT data->>'status' AS status, data->>'dueAt' AS due FROM public.workspace_records WHERE id = $1", [payout.payableRecordId])).rows[0])
      .toEqual({ status: 'aberta', due: '2026-11-10' });
    const entries = await admin.query('SELECT status, paid::text FROM public.commission_entries WHERE tenant_id = $1 AND salesperson_id = $2', [tenantId, BILLING_SP]);
    expect(entries.rows).toEqual([{ status: 'paga', paid: '50.00' }]);
  });

  it('achado 5: título sem situação ou com situação desconhecida conta no valor em aberto do cliente (limite de crédito)', async () => {
    const adapter = createSalesReceivablesAdapter(database);
    for (const data of [{ amount: 100 }, { amount: 50, status: '' }, { amount: 30, status: 'rascunho' }, { amount: 999, status: 'paga' }, { amount: 777, status: 'cancelada' }]) {
      await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`,
        [randomUUID(), tenantId, companyA, JSON.stringify({ direction: 'receber', partyId: PARTY_OPEN, customer: 'Cliente Em Aberto Ltda', ...data }), owner]);
    }
    expect(await adapter.openAmountForParty(scopeA, PARTY_OPEN)).toBe(18000);
  });

  it('achado 6: centro de custo, categoria e conta só desta empresa (a B do mesmo inquilino não serve) e no escopo do perfil; nada gravado', async () => {
    const refs = new DrizzleSalesFinanceRefs(database);
    expect(await refs.unknownRefs(scopeA, { costCenterId: CC_A, financeCategoryId: CAT_A, bankAccountId: 'conta-itau-a' })).toEqual([]);
    expect(await refs.unknownRefs(scopeA, { costCenterId: CC_B, financeCategoryId: randomUUID(), bankAccountId: 'conta-itau-b' }))
      .toEqual(['financeCategoryId', 'costCenterId', 'bankAccountId']);

    const before = await countSales();
    const base = { kind: 'venda' as const, partyId: PARTY, items: [{ itemId: ITEM, quantity: '1', unitPriceCents: 100000 }] };
    await expect(sales.create(salesContext(), { ...base, idempotencyKey: `fix3-ccb-${randomUUID()}`, costCenterId: CC_B }))
      .rejects.toMatchObject({ statusCode: 422, code: 'SALES_FINANCE_REF_UNKNOWN', details: { fields: ['costCenterId'] } });
    await expect(sales.create(salesContext({ financeScopes: { bankAccountIds: ['conta-caixa-a'], costCenterIds: 'all' } }), {
      ...base, idempotencyKey: `fix3-escopo-${randomUUID()}`, bankAccountId: 'conta-itau-a',
    })).rejects.toMatchObject({ statusCode: 403, code: 'ACCESS_SCOPE_DENIED' });
    expect(await countSales()).toBe(before);

    const ok = await sales.create(salesContext({ financeScopes: { bankAccountIds: ['conta-itau-a'], costCenterIds: [CC_A] } }), {
      ...base, idempotencyKey: `fix3-ok-${randomUUID()}`, costCenterId: CC_A, financeCategoryId: CAT_A, bankAccountId: 'conta-itau-a',
    });
    const [title] = await titlesOf(ok.id);
    const stored = await admin.query('SELECT data FROM public.workspace_records WHERE id = $1', [title!.id]);
    expect(stored.rows[0].data).toMatchObject({ costCenterId: CC_A, categoryId: CAT_A, bankAccountId: 'conta-itau-a' });
  });
});
