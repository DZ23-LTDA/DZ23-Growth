import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerFinanceRefs } from '../api/src/finance/ledger-finance-refs.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId } from '../api/src/finance/setup/default-chart.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { handleUpdateWorkspaceRecord } from '../api/src/routes/workspace-records/index.js';
import { NoopInventoryPort } from '../api/src/sales/index.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CommissionWriteContext } from '../api/src/commissions/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX3 no Postgres real (banco descartável dz23_f2_fix3, como dz23_app), pelos caminhos de
 * produção. F3-C5: o Financeiro é o razão — SalesService + LedgerReceivablesAdapter + CommissionsService
 * (título da comissão no razão) + LedgerFinanceRefs; a rota antiga do Financeiro responde 410. O que era
 * só do JSON antigo saiu: a situação "vazia ou desconhecida" (achado 5; o razão só tem situações válidas)
 * e o cancelamento "por fora" direto no banco (o razão não deixa):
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

// F3-C5: o razão exige inquilino e empresas de verdade (uuid), com os padrões do financeiro.
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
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
    const receivables = createLedgerReceivablesAdapter(database);
    commissions = new CommissionsService(drizzleCommissionStore(database), { receivables });
    sales = new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database),
      lookups: { ...postgresSalesLookups(database), finance: createLedgerFinanceRefs(database) },
      receivables,
      commissions,
      inventory: new NoopInventoryPort<DatabaseTransaction>(),
      today: () => '2026-12-02',
    });
    await cleanup();
    await createLedgerTestCompanies(admin, tenantId, [companyA, companyB], 'fix3');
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
    // Cadastros do Financeiro (razão): centro de custo e categoria de receita da empresa A; centro de custo da
    // empresa B (mesmo inquilino). A conta é a padrão de cada empresa.
    for (const [id, company, name] of [[CC_A, companyA, 'Loja'], [CC_B, companyB, 'Loja B']] as const) {
      await admin.query('INSERT INTO public.fin_cost_centers (id, tenant_id, company_id, name, created_by) VALUES ($1, $2, $3, $4, $5)', [id, tenantId, company, name, owner]);
    }
    await admin.query(
      `INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, "position", created_by)
       VALUES ($1, $2, $3, 'Vendas FIX3', 'receita', 'receita_bruta', 500, $4)`, [CAT_A, tenantId, companyA, owner],
    );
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
    await deleteLedgerDataOfTenant(admin, tenantId);
    await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId, { extraStatements: [['DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]]] });
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const nameOf of ['commission_rules', 'salespeople', 'catalog_items', 'parties']) {
      await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    }
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await deleteLedgerTestCompanies(admin, tenantId);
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
      `SELECT i.id::text AS id, l.installment, i.status FROM public.sales_receivable_links l
         JOIN public.fin_installments i ON i.tenant_id = l.tenant_id AND i.company_id = l.company_id AND i.id = l.fin_installment_id
        WHERE l.tenant_id = $1 AND l.sale_id = $2 ORDER BY l.installment`,
      [tenantId, saleId],
    );
    return rows as Array<{ id: string; installment: number; status: string }>;
  }

  const ledger = () => new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
  const apiActor = { actorId: owner, access: 'system' as const, via: 'api' as const };
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

  /** Baixa no razão (a conta padrão abre hoje: baixa de hoje); sem valor, a parcela inteira. */
  async function receive(installmentId: string, principalCents?: number): Promise<void> {
    await database.withTenantScope(scopeA, (tx) => ledger().settle(tx, { actorId: owner, access: 'system', via: 'api' }, scopeA, {
      installmentId, paidOn: today(), bankAccountId: defaultBankAccountId(scopeA), method: 'pix', source: 'manual',
      ...(principalCents === undefined ? {} : { principalCents }), fineCents: 0, interestCents: 0, idempotencyKey: `fix3-baixa-${randomUUID()}`,
    }));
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

    await receive(first!.id);
    // F3-C5: a rota antiga do Financeiro não cancela mais nada (410); no razão o título da venda só sai pela venda.
    const refused = await patchFinance(second!.id, { status: 'cancelada' });
    expect(refused.status).toBe(410);
    expect(refused.body.error).toMatchObject({ code: 'RESOURCE_MOVED' });
    expect((await titlesOf(sale.id)).map((title) => title.status)).toEqual(['paga', 'aberta']);
    // F3-FIX13 (reposto): o Financeiro do razão também não cancela a 2ª pela API — 409 com a origem e nada muda.
    const apiCancel = await database.withTenantScope(scopeA, (tx) => ledger().cancelInstallments(tx, apiActor, scopeA, { installmentIds: [second!.id], reason: 'pelo Financeiro' }))
      .then(() => null, (error: unknown) => error);
    expect(apiCancel).toMatchObject({ code: 'FINANCE_TITLE_LOCKED_BY_ORIGIN', statusCode: 409, message: `Este título veio da Venda nº ${sale.number}. Altere pela venda.` });
    expect((await titlesOf(sale.id)).map((title) => title.status)).toEqual(['paga', 'aberta']);
    // F3-FIX13 (reposto): mesmo cancelada "por fora" — direto no banco, como dz23_app (a guarda da parcela
    // aceita aberta → cancelada) —, a comissão por recebimento não libera 100 %: conta só o que entrou.
    await database.withTenantScope(scopeA, (tx) => tx.execute(sql`UPDATE public.fin_installments SET status = 'cancelada', cancelled_at = now(), cancel_reason = 'por fora'
      WHERE id = ${second!.id}::uuid`));
    expect((await titlesOf(sale.id)).map((title) => title.status)).toEqual(['paga', 'cancelada']);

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

    // F3-C5: a rota antiga do Financeiro responde 410 (o vencimento do título da comissão é travado no razão
    // por origem — finance-origin-locks.test.ts).
    const due = await patchFinance(payout.payableRecordId, { dueAt: '2026-11-30' });
    expect(due.status).toBe(410);
    expect(due.body.error?.code).toBe('RESOURCE_MOVED');
    // F3-FIX13 (reposto no razão, Postgres): pela API do Financeiro o título da comissão não muda o vencimento
    // nem é cancelado (409 com a origem); o vencimento continua o do pagamento.
    const commissionLock = { code: 'FINANCE_TITLE_LOCKED_BY_ORIGIN', statusCode: 409, message: 'Este título veio de um pagamento de comissão. Altere pelas Comissões.' };
    expect(await database.withTenantScope(scopeA, (tx) => ledger().reschedule(tx, apiActor, scopeA, { installmentId: payout.payableRecordId, dueDate: '2026-11-30', reason: 'adiar' }))
      .then(() => null, (error: unknown) => error)).toMatchObject(commissionLock);
    expect(await database.withTenantScope(scopeA, (tx) => ledger().cancelInstallments(tx, apiActor, scopeA, { installmentIds: [payout.payableRecordId], reason: 'pelo Financeiro' }))
      .then(() => null, (error: unknown) => error)).toMatchObject(commissionLock);
    expect((await admin.query('SELECT status, due_date::text AS due FROM public.fin_installments WHERE id = $1', [payout.payableRecordId])).rows[0])
      .toEqual({ status: 'aberta', due: '2026-11-10' });

    // Baixa parcial (R$ 10,00) no título do pagamento: cancelar o pagamento → 409 e nada desfeito.
    await receive(payout.payableRecordId, 1000);
    await expect(commissions.cancelPayout(commissionContext(), payout.id, { reason: 'valor errado' }))
      .rejects.toMatchObject({ code: 'COMMISSION_PAYOUT_PARTIALLY_PAID', statusCode: 409 });
    expect((await admin.query('SELECT status FROM public.commission_payouts WHERE id = $1', [payout.id])).rows[0]).toEqual({ status: 'aberto' });
    expect((await admin.query('SELECT status, due_date::text AS due, paid_cents::int AS paid FROM public.fin_installments WHERE id = $1', [payout.payableRecordId])).rows[0])
      .toEqual({ status: 'parcial', due: '2026-11-10', paid: 1000 });
    const entries = await admin.query('SELECT status, paid::text FROM public.commission_entries WHERE tenant_id = $1 AND salesperson_id = $2', [tenantId, BILLING_SP]);
    expect(entries.rows).toEqual([{ status: 'paga', paid: '50.00' }]);
  });

  it('achado 5 (F3-C5): o valor em aberto do cliente vem do razão — aberta e parcial contam (menos o recebido); paga e cancelada não', async () => {
    const adapter = createLedgerReceivablesAdapter(database);
    const ids: string[] = [];
    for (const amountCents of [10000, 5000, 3000, 99900, 77700]) {
      const view = await database.withTenantScope(scopeA, (tx) => ledger().createDocument(tx, { actorId: owner, access: 'system', via: 'api' }, scopeA, {
        direction: 'receber', partyId: PARTY_OPEN, description: `Título ${amountCents}`, competenceDate: '2026-12-01', origin: 'manual', ownerId: owner,
        allocations: [{ categoryId: CAT_A, amountCents }], installments: [{ dueDate: '2027-01-10', amountCents }], idempotencyKey: `fix3-aberto-${randomUUID()}`,
      }));
      ids.push(view.installments[0]!.id);
    }
    await receive(ids[1]!, 2000); // parcial: 3000 em aberto
    await receive(ids[3]!); // paga
    await database.withTenantScope(scopeA, (tx) => ledger().cancelInstallments(tx, { actorId: owner, access: 'system', via: 'api' }, scopeA, { installmentIds: [ids[4]!], reason: 'teste' }));
    expect(await adapter.openAmountForParty(scopeA, PARTY_OPEN)).toBe(10000 + 3000 + 3000);
  });

  it('achado 6: centro de custo, categoria e conta só desta empresa (a B do mesmo inquilino não serve) e no escopo do perfil; nada gravado', async () => {
    const refs = createLedgerFinanceRefs(database);
    expect(await refs.unknownRefs(scopeA, { costCenterId: CC_A, financeCategoryId: CAT_A, bankAccountId: defaultBankAccountId(scopeA) })).toEqual([]);
    expect(await refs.unknownRefs(scopeA, { costCenterId: CC_B, financeCategoryId: randomUUID(), bankAccountId: defaultBankAccountId(scopeB) }))
      .toEqual(['financeCategoryId', 'costCenterId', 'bankAccountId']);

    const before = await countSales();
    const base = { kind: 'venda' as const, partyId: PARTY, items: [{ itemId: ITEM, quantity: '1', unitPriceCents: 100000 }] };
    await expect(sales.create(salesContext(), { ...base, idempotencyKey: `fix3-ccb-${randomUUID()}`, costCenterId: CC_B }))
      .rejects.toMatchObject({ statusCode: 422, code: 'SALES_FINANCE_REF_UNKNOWN', details: { fields: ['costCenterId'] } });
    await expect(sales.create(salesContext({ financeScopes: { bankAccountIds: [randomUUID()], costCenterIds: 'all' } }), {
      ...base, idempotencyKey: `fix3-escopo-${randomUUID()}`, bankAccountId: defaultBankAccountId(scopeA),
    })).rejects.toMatchObject({ statusCode: 403, code: 'ACCESS_SCOPE_DENIED' });
    expect(await countSales()).toBe(before);

    const ok = await sales.create(salesContext({ financeScopes: { bankAccountIds: [defaultBankAccountId(scopeA)], costCenterIds: [CC_A] } }), {
      ...base, idempotencyKey: `fix3-ok-${randomUUID()}`, costCenterId: CC_A, financeCategoryId: CAT_A, bankAccountId: defaultBankAccountId(scopeA),
    });
    const [title] = await titlesOf(ok.id);
    const stored = await admin.query(
      `SELECT i.expected_bank_account_id::text AS account, a.category_id::text AS category, a.cost_center_id::text AS center
         FROM public.fin_installments AS i
         JOIN public.fin_allocations AS a ON a.tenant_id = i.tenant_id AND a.company_id = i.company_id AND a.document_id = i.document_id
        WHERE i.id = $1`, [title!.id],
    );
    expect(stored.rows).toEqual([{ account: defaultBankAccountId(scopeA), category: CAT_A, center: CC_A }]);
    // F3-C5: a venda guarda as três referências como uuid ligado por FK composta aos cadastros do razão.
    const sale = await admin.query('SELECT finance_category_id::text AS category, cost_center_id::text AS center, bank_account_id::text AS account FROM public.sales_documents WHERE id = $1', [ok.id]);
    expect(sale.rows).toEqual([{ category: CAT_A, center: CC_A, account: defaultBankAccountId(scopeA) }]);
  });
});
