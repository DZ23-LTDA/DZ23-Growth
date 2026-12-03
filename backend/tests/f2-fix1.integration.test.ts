import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { CreditCheckService, drizzleCreditChecksStore } from '../api/src/credit/index.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleSalesReceivablesStore, SalesReceivablesAdapter } from '../api/src/finance/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { handleCreateWorkspaceRecord, handleDeleteWorkspaceRecord, handleUpdateWorkspaceRecord } from '../api/src/routes/workspace-records/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import { cnpjEndingWith } from './helpers/credit-documents.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CommissionWriteContext } from '../api/src/commissions/index.js';
import type { CreditCheckProvider, CreditWriteContext } from '../api/src/credit/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX1 no Postgres real (banco descartável dz23_f2_fix1, como dz23_app):
 *   1. título a pagar da comissão (workspace_records/finance) travado pela rota do Financeiro com o
 *      repositório de verdade: não exclui, não muda valor/direção, não reabre; criação manual com
 *      origin comissao 422; título apagado (legado) → cancelar o pagamento falha fechado (409) e a
 *      comissão continua paga (não paga de novo);
 *   3. pagamento com base recebimento lê as parcelas NA transação: pool de 2 conexões e 4 pagamentos
 *      simultâneos passam; o controle (leitura fora da transação, como antes) estoura o pool;
 *   4. chave de envio da consulta de crédito reusada para outra pessoa: 409 sem chamar o provedor;
 *   5. pessoa anonimizada: consulta recusada, sem reaproveitar a recente nem repetir pela chave.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-fix1-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const PARTY_A = randomUUID();
const PARTY_B = randomUUID();
const ITEM_A = randomUUID();
const LUCAS = randomUUID();
const RECEIVING = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const owner = 'user-fix1-dono';

type Body = { data: any; error: { code: string; message: string } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

let saleNumber = 0;
function draft(overrides: Partial<SalesDocumentDraft> = {}): SalesDocumentDraft {
  saleNumber += 1;
  return {
    kind: 'venda',
    number: saleNumber,
    partyId: PARTY_A,
    salespersonId: LUCAS,
    issueDate: '2026-12-02',
    ownerId: owner,
    items: [{ itemId: ITEM_A, description: 'Serviço', quantity: '1', unitPriceCents: 100000 }],
    discount: { type: 'valor', value: 0 },
    freightCents: 0,
    installments: [{ number: 1, dueDate: '2026-12-02', amountCents: 100000, method: 'pix' }],
    ...overrides,
  };
}

function databaseWith(poolMax: number, connectionTimeout: number): DatabaseService {
  return new DatabaseService(ConfigService.fromEnv(validEnv({
    DATABASE_URL: appUrl,
    DATABASE_POOL_MAX: String(poolMax),
    DATABASE_CONNECTION_TIMEOUT: String(connectionTimeout),
    DATABASE_STATEMENT_TIMEOUT: '10000',
  })));
}

describeWithDatabase('F2-FIX1: travas e leituras no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sales: DrizzleSalesRepository;
  let service: CommissionsService<DatabaseTransaction>;
  let server: FastifyInstance;

  beforeAll(async () => {
    await admin.connect();
    database = databaseWith(12, 10000);
    sales = new DrizzleSalesRepository(database);
    service = new CommissionsService(drizzleCommissionStore(database), {
      receivables: new SalesReceivablesAdapter(new DrizzleSalesReceivablesStore(database)),
    });
    await cleanup();
    for (const [party, digit] of [[PARTY_A, 1], [PARTY_B, 2]] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, $5, $5, $5, 'cnpj', $6)`, [party, tenantId, companyA, `Cliente ${digit}`, owner, cnpjEndingWith(digit)],
      );
    }
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, 'dono')`,
      [ITEM_A, tenantId, companyA, `SKU-FIX1-${randomUUID()}`],
    );
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Lucas', 'user-lucas', 'teste:fixture')`, [LUCAS, tenantId, companyA]);
    await admin.query(`INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, percent_bp, base, created_by) VALUES ($1, $2, $3, 'geral', 500, 'faturamento', 'teste:fixture')`, [tenantId, companyA, LUCAS]);
    for (const [index, id] of RECEIVING.entries()) {
      await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, $4, $5, 'teste:fixture')`, [id, tenantId, companyA, `Recebe ${index}`, `user-recebe-${index}`]);
      await admin.query(`INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, percent_bp, base, created_by) VALUES ($1, $2, $3, 'geral', 1000, 'recebimento', 'teste:fixture')`, [tenantId, companyA, id]);
    }
    server = await buildServer();
  });

  afterAll(async () => {
    await server?.close();
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.credit_checks WHERE tenant_id = $1', [tenantId]);
    for (const nameOf of ['commission_payout_lines', 'commission_payouts']) await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1 AND reversed_entry_id IS NOT NULL', [tenantId]);
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]);
    await admin.query("DELETE FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'", [tenantId]);
    // F2-FIX3 (item 7): trava as tabelas de venda SEM ESPERAR e tenta de novo (padrão da C8), para não
    // entrar em impasse com as outras suítes de integração que rodam ao mesmo tempo no mesmo banco.
    await deleteSalesDocumentsOfTenant(admin, tenantId);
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
    instance.post('/api/finance', async (request) => handleCreateWorkspaceRecord(request, instance, 'finance'));
    instance.patch('/api/finance/:id', async (request) => handleUpdateWorkspaceRecord(request, instance, 'finance'));
    instance.delete('/api/finance/:id', async (request) => handleDeleteWorkspaceRecord(request, instance, 'finance'));
    await instance.ready();
    return instance;
  }

  async function call(method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) {
    const response = await server.inject({ method, url, ...(payload ? { payload } : {}) });
    return { status: response.statusCode, body: response.json() as Body };
  }

  const inA = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);
  const context = (): CommissionWriteContext => ({ scope: scopeA, actorId: owner, audit: async () => undefined, authorize: () => undefined });

  async function confirmSale(target: CommissionsService<DatabaseTransaction>, overrides: Partial<SalesDocumentDraft> = {}) {
    return inA(async (tx) => {
      const created = await sales.create(tx, scopeA, draft(overrides), owner);
      await target.onSaleConfirmed(tx, created);
      return created;
    });
  }

  /** Parcela única da venda já recebida no Financeiro (vínculo da C5), para a base recebimento. */
  async function paidReceivable(saleId: string): Promise<void> {
    const recordId = randomUUID();
    await admin.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`,
      [recordId, tenantId, companyA, JSON.stringify({ direction: 'receber', origin: 'venda', saleId, installment: 1, amount: 1000, amountCents: 100000, status: 'paga', dueAt: '2026-12-02T12:00:00.000Z' }), owner],
    );
    await admin.query(
      `INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, workspace_record_id, effect_key, created_by) VALUES ($1, $2, $3, 1, $4, $5, $6)`,
      [tenantId, companyA, saleId, recordId, `sale:${saleId}:receivables`, owner],
    );
  }

  async function entryState(saleId: string) {
    const { rows } = await admin.query('SELECT status, paid::text FROM public.commission_entries WHERE tenant_id = $1 AND sale_id = $2 ORDER BY id', [tenantId, saleId]);
    return rows.map((row) => [row.status, row.paid]);
  }

  it('achado 1: título da comissão travado pela rota do Financeiro (repositório real); criação manual com origin comissao 422', async () => {
    const sale = await confirmSale(service, { issueDate: '2026-11-10' });
    const { payout } = await service.createPayout(context(), { salespersonId: LUCAS, from: '2026-11-01', to: '2026-11-30', dueDate: '2026-12-10', idempotencyKey: `fix1-lock-${randomUUID()}` });
    const url = `/api/finance/${payout.payableRecordId}`;

    const deleted = await call('DELETE', url);
    expect(deleted.status).toBe(409);
    expect(deleted.body.error?.code).toBe('PAYABLE_FROM_COMMISSION_LOCKED');
    for (const patch of [{ amount: 1 }, { direction: 'receber' }, { salespersonId: randomUUID() }, { origin: 'manual' }]) {
      const response = await call('PATCH', url, patch);
      expect(response.status, JSON.stringify(patch)).toBe(409);
    }
    const stored = await admin.query('SELECT deleted_at, data FROM public.workspace_records WHERE id = $1', [payout.payableRecordId]);
    expect(stored.rows[0].deleted_at).toBeNull();
    expect(stored.rows[0].data).toMatchObject({ origin: 'comissao', direction: 'pagar', amountCents: 5000, status: 'aberta' });

    // Cancelado (pelas Comissões) não reabre pelo Financeiro.
    await service.cancelPayout(context(), payout.id, { reason: 'teste' });
    const reopened = await call('PATCH', url, { status: 'aberta' });
    expect(reopened.status).toBe(409);
    expect(reopened.body.error?.message).toContain('não pode ser reaberto');
    expect((await admin.query("SELECT data->>'status' AS status FROM public.workspace_records WHERE id = $1", [payout.payableRecordId])).rows[0]).toEqual({ status: 'cancelada' });
    expect(await entryState(sale.id)).toEqual([['prevista', '0.00']]);

    const forged = await call('POST', '/api/finance', { direction: 'pagar', customer: 'Lucas', amount: 50, status: 'aberta', origin: 'comissao', payoutId: payout.id });
    expect(forged.status).toBe(422);
    expect(forged.body.error?.code).toBe('PAYABLE_COMMISSION_ORIGIN_RESERVED');
    const forgedRows = await admin.query("SELECT count(*)::int AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance' AND data->>'origin' = 'comissao'", [tenantId]);
    expect(forgedRows.rows[0]).toEqual({ n: 1 });
  });

  it('achado 1: título apagado antes da trava (legado) → cancelar o pagamento falha fechado e a comissão não fica a pagar de novo', async () => {
    const sale = await confirmSale(service, { issueDate: '2026-10-10' });
    const period = { salespersonId: LUCAS, from: '2026-10-01', to: '2026-10-31', dueDate: '2026-11-10' };
    const { payout } = await service.createPayout(context(), { ...period, idempotencyKey: `fix1-gone-${randomUUID()}` });
    await admin.query('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [payout.payableRecordId]);
    await expect(service.cancelPayout(context(), payout.id, {})).rejects.toMatchObject({ code: 'COMMISSION_PAYOUT_PAYABLE_MISSING', statusCode: 409 });
    expect((await admin.query('SELECT status FROM public.commission_payouts WHERE id = $1', [payout.id])).rows[0]).toEqual({ status: 'aberto' });
    expect(await entryState(sale.id)).toEqual([['paga', '50.00']]);
    await expect(service.createPayout(context(), { ...period, idempotencyKey: `fix1-gone-${randomUUID()}` })).rejects.toMatchObject({ code: 'COMMISSION_NOTHING_TO_PAY' });
  });

  it('achado 3: pool de 2 conexões, 4 pagamentos simultâneos (base recebimento) passam; o controle com a leitura fora da transação estoura o pool', async () => {
    const small = databaseWith(2, 3000);
    try {
      const fixed = new CommissionsService(drizzleCommissionStore(small), { receivables: new SalesReceivablesAdapter(new DrizzleSalesReceivablesStore(small)) });
      const adapter = new SalesReceivablesAdapter(new DrizzleSalesReceivablesStore(small));
      // Controle: o leitor antigo (ignora a transação e abre outra conexão).
      const legacy = new CommissionsService(drizzleCommissionStore(small), { receivables: { statusForSale: (scope, saleId) => adapter.statusForSale(scope, saleId) } });
      const runRound = async (target: CommissionsService<DatabaseTransaction>, month: string) => {
        for (const salespersonId of RECEIVING) {
          const sale = await confirmSale(target, { salespersonId, issueDate: `2026-${month}-05` });
          await paidReceivable(sale.id);
        }
        return Promise.allSettled(RECEIVING.map((salespersonId) => target.createPayout(context(), {
          salespersonId, from: `2026-${month}-01`, to: `2026-${month}-28`, dueDate: '2027-01-10', idempotencyKey: `fix1-pool-${randomUUID()}`,
        })));
      };

      const control = await runRound(legacy, '08');
      const controlErrors = control.filter((result) => result.status === 'rejected').map((result) => String((result as PromiseRejectedResult).reason?.message ?? result));
      expect(controlErrors.length, 'o leitor fora da transação deveria esgotar o pool').toBeGreaterThan(0);
      expect(controlErrors.some((message) => /timeout/iu.test(message))).toBe(true);

      const started = Date.now();
      const results = await runRound(fixed, '09');
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
      expect(results.map((result) => (result as PromiseFulfilledResult<{ payout: { totalCents: number } }>).value.payout.totalCents)).toEqual([10000, 10000, 10000, 10000]);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await small.shutdown().catch(() => undefined);
    }
  });

  it('achados 4 e 5: chave reusada para outra pessoa → 409 sem provedor; pessoa anonimizada → 422 sem reaproveitar nem repetir', async () => {
    const calls = { count: 0 };
    const provider: CreditCheckProvider = {
      id: 'simulador',
      check: async () => {
        calls.count += 1;
        return { provider: 'simulador', protocol: `fix1-${calls.count}`, checkedAt: new Date().toISOString(), score: 800, riskBand: 'baixo', negativeRecords: { count: 0, totalCents: 0 }, protests: { count: 0, totalCents: 0 }, lawsuits: { count: 0 }, bankruptcy: false, recommendation: 'aprovar' };
      },
    };
    const credit = new CreditCheckService({ store: drizzleCreditChecksStore(database), provider, costHintCents: 0 });
    const ctx: CreditWriteContext = { scope: scopeA, actorId: owner, audit: async () => undefined, authorize: () => undefined };
    const shared = `fix1-credit-${randomUUID()}`;

    const first = await credit.request(ctx, PARTY_A, { confirmCost: true, idempotencyKey: shared });
    expect(first.reused).toBe(false);
    expect((await credit.request(ctx, PARTY_A, { confirmCost: true, idempotencyKey: shared })).check.id).toBe(first.check.id);
    const reused = await Promise.allSettled([1, 2, 3].map(() => credit.request(ctx, PARTY_B, { confirmCost: true, force: true, idempotencyKey: shared })));
    expect(reused.map((result) => result.status === 'rejected' && (result.reason as { code?: string }).code)).toEqual(['CREDIT_IDEMPOTENCY_KEY_REUSED', 'CREDIT_IDEMPOTENCY_KEY_REUSED', 'CREDIT_IDEMPOTENCY_KEY_REUSED']);
    expect(calls.count).toBe(1);

    await admin.query('UPDATE public.parties SET anonymized_at = now() WHERE id = $1', [PARTY_A]);
    for (const command of [{ idempotencyKey: shared }, { idempotencyKey: `fix1-credit-${randomUUID()}` }, { force: true, idempotencyKey: `fix1-credit-${randomUUID()}` }]) {
      await expect(credit.request(ctx, PARTY_A, { confirmCost: true, ...command })).rejects.toMatchObject({ code: 'CREDIT_PARTY_ANONYMIZED', statusCode: 422 });
    }
    expect(calls.count).toBe(1);
    expect((await admin.query('SELECT count(*)::int AS n FROM public.credit_checks WHERE tenant_id = $1', [tenantId])).rows[0]).toEqual({ n: 1 });
  });
});
