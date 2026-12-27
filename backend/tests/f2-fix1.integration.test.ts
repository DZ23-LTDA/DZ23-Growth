import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { CreditCheckService, drizzleCreditChecksStore } from '../api/src/credit/index.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId } from '../api/src/finance/setup/default-chart.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { handleCreateWorkspaceRecord, handleDeleteWorkspaceRecord, handleUpdateWorkspaceRecord } from '../api/src/routes/workspace-records/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import { cnpjEndingWith } from './helpers/credit-documents.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CommissionWriteContext } from '../api/src/commissions/index.js';
import type { CreditCheckProvider, CreditWriteContext } from '../api/src/credit/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX1 no Postgres real (banco descartável dz23_f2_fix1, como dz23_app):
 *   1. título a pagar da comissão: F3-C5 — mora no razão (origem comissao, travado por origem); a rota antiga
 *      do Financeiro (workspace_records/finance) responde 410 a tudo, inclusive à criação manual "comissão";
 *      cancelar o pagamento cancela a parcela e a comissão volta a prevista. (O caso "título apagado no
 *      Financeiro" deixou de existir: título do razão não se apaga.)
 *   3. pagamento com base recebimento lê as parcelas NA transação: pool de 2 conexões e 4 pagamentos
 *      simultâneos passam; o controle (leitura fora da transação, como antes) estoura o pool;
 *   4. chave de envio da consulta de crédito reusada para outra pessoa: 409 sem chamar o provedor;
 *   5. pessoa anonimizada: consulta recusada, sem reaproveitar a recente nem repetir pela chave.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

// F3-C5: o razão exige inquilino e empresa de verdade (uuid), com os padrões do financeiro.
const tenantId = randomUUID();
const companyA = randomUUID();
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

/** `exhausted`: prazo curto por fora do prazo comum, para o controle que esgota o pool de propósito. */
function databaseWith(poolMax: number, exhausted: NodeJS.ProcessEnv = {}): DatabaseService {
  return new DatabaseService(ConfigService.fromEnv({
    ...validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: String(poolMax), DATABASE_STATEMENT_TIMEOUT: '10000' }),
    ...exhausted,
  }));
}

describeWithDatabase('F2-FIX1: travas e leituras no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sales: DrizzleSalesRepository;
  let service: CommissionsService<DatabaseTransaction>;
  let server: FastifyInstance;

  beforeAll(async () => {
    await admin.connect();
    database = databaseWith(12);
    sales = new DrizzleSalesRepository(database);
    service = new CommissionsService(drizzleCommissionStore(database), {
      receivables: createLedgerReceivablesAdapter(database),
    });
    await cleanup();
    await createLedgerTestCompanies(admin, tenantId, [companyA], 'fix1');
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
    await deleteLedgerDataOfTenant(admin, tenantId);
    // F2-FIX3 (item 7): trava as tabelas de venda SEM ESPERAR e tenta de novo (padrão da C8), para não
    // entrar em impasse com as outras suítes de integração que rodam ao mesmo tempo no mesmo banco.
    await deleteSalesDocumentsOfTenant(admin, tenantId);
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
    // F3-C5: as rotas genéricas do financeiro antigo (410 para tudo).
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

  /** F3-FIX13: o erro do Postgres (o drizzle embrulha em `cause`). */
  async function pgFailure(work: Promise<unknown>): Promise<{ code?: string; message?: string; hint?: string }> {
    try {
      await work;
    } catch (error) {
      let current = error as { code?: string; message?: string; hint?: string; cause?: unknown } | undefined;
      for (let depth = 0; current && depth < 5; depth += 1) {
        if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return { code: current.code, message: current.message, hint: current.hint };
        current = current.cause as typeof current;
      }
      return { message: (error as Error).message };
    }
    return { code: 'NO_ERROR' };
  }
  const context = (): CommissionWriteContext => ({ scope: scopeA, actorId: owner, audit: async () => undefined, authorize: () => undefined });

  async function confirmSale(target: CommissionsService<DatabaseTransaction>, overrides: Partial<SalesDocumentDraft> = {}) {
    return inA(async (tx) => {
      const created = await sales.create(tx, scopeA, draft(overrides), owner);
      await target.onSaleConfirmed(tx, created);
      return created;
    });
  }

  /**
   * Parcela única da venda já recebida no Financeiro, para a base recebimento. F3-C5: o título é do razão (o
   * adaptador real cria o documento e o vínculo) e a baixa é de verdade (a conta padrão abre hoje: baixa de hoje).
   */
  async function paidReceivable(saleId: string): Promise<void> {
    const receivables = createLedgerReceivablesAdapter(database);
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    await inA(async (tx) => {
      const sale = await sales.get(scopeA, saleId, tx);
      const { receivableIds } = await receivables.createForSale(tx, { sale: sale!, party: { id: sale!.partyId, name: 'Cliente' }, effectKey: `sale:${saleId}:receivables` });
      await ledger.settle(tx, { actorId: owner, access: 'system', via: 'api' }, scopeA, {
        installmentId: receivableIds[0]!, paidOn: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()),
        bankAccountId: defaultBankAccountId(scopeA), method: 'pix', source: 'manual', fineCents: 0, interestCents: 0, idempotencyKey: `fix1-baixa-${saleId}`,
      });
    });
  }

  async function entryState(saleId: string) {
    const { rows } = await admin.query('SELECT status, paid::text FROM public.commission_entries WHERE tenant_id = $1 AND sale_id = $2 ORDER BY id', [tenantId, saleId]);
    return rows.map((row) => [row.status, row.paid]);
  }

  it('achado 1 (F3-C5): título da comissão no razão; a rota antiga do Financeiro responde 410 a tudo (excluir, mudar, reabrir, criar "comissão")', async () => {
    const sale = await confirmSale(service, { issueDate: '2026-11-10' });
    const { payout } = await service.createPayout(context(), { salespersonId: LUCAS, from: '2026-11-01', to: '2026-11-30', dueDate: '2026-12-10', idempotencyKey: `fix1-lock-${randomUUID()}` });
    const url = `/api/finance/${payout.payableRecordId}`;
    const title = async () => (await admin.query(
      `SELECT d.origin, d.direction, i.amount_cents::int AS amount, i.status FROM public.fin_installments AS i
         JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
        WHERE i.tenant_id = $1 AND i.id = $2`, [tenantId, payout.payableRecordId],
    )).rows[0];

    const deleted = await call('DELETE', url);
    expect(deleted.status).toBe(410);
    expect(deleted.body.error?.code).toBe('RESOURCE_MOVED');
    for (const patch of [{ amount: 1 }, { direction: 'receber' }, { salespersonId: randomUUID() }, { origin: 'manual' }]) {
      const response = await call('PATCH', url, patch);
      expect(response.status, JSON.stringify(patch)).toBe(410);
    }
    expect(await title()).toEqual({ origin: 'comissao', direction: 'pagar', amount: 5000, status: 'aberta' });
    // F3-FIX13 (reposto no razão): o app não exclui o título nem a parcela e não muda valor, direção nem origem
    // (privilégio: 42501); nem o migrador muda direção ou origem (guarda FINANCE_LEDGER_KEY_IMMUTABLE).
    const installmentId = payout.payableRecordId;
    const documentId = (await admin.query('SELECT document_id::text AS id FROM public.fin_installments WHERE id = $1', [installmentId])).rows[0].id as string;
    for (const statement of [
      sql`DELETE FROM public.fin_installments WHERE id = ${installmentId}::uuid`,
      sql`DELETE FROM public.fin_documents WHERE id = ${documentId}::uuid`,
      sql`UPDATE public.fin_installments SET amount_cents = 1 WHERE id = ${installmentId}::uuid`,
      sql`UPDATE public.fin_documents SET direction = 'receber' WHERE id = ${documentId}::uuid`,
      sql`UPDATE public.fin_documents SET origin = 'manual' WHERE id = ${documentId}::uuid`,
    ]) {
      const error = await pgFailure(inA((tx) => tx.execute(statement)));
      expect(error.code).toBe('42501');
      expect(error.message).toMatch(/permission denied/u);
    }
    for (const change of ["direction = 'receber'", "origin = 'manual'", 'origin_ref = NULL']) {
      await admin.query('BEGIN');
      try {
        expect(await pgFailure(admin.query(`UPDATE public.fin_documents SET ${change} WHERE id = $1`, [documentId])), change)
          .toMatchObject({ code: '42501', message: 'FINANCE_LEDGER_KEY_IMMUTABLE', hint: 'DZ23_FINANCE_LEDGER_KEY_IMMUTABLE' });
      } finally {
        await admin.query('ROLLBACK');
      }
    }
    expect(await title()).toEqual({ origin: 'comissao', direction: 'pagar', amount: 5000, status: 'aberta' });

    // Cancelado pelas Comissões: a parcela é cancelada no razão e não reabre pela rota antiga.
    await service.cancelPayout(context(), payout.id, { reason: 'teste' });
    const reopened = await call('PATCH', url, { status: 'aberta' });
    expect(reopened.status).toBe(410);
    expect((await title())?.status).toBe('cancelada');
    expect(await entryState(sale.id)).toEqual([['prevista', '0.00']]);
    // F3-FIX13 (reposto no razão): o cancelado não reabre — nem direto no banco (guarda da parcela) nem pela baixa.
    expect(await pgFailure(inA((tx) => tx.execute(sql`UPDATE public.fin_installments SET status = 'aberta', cancelled_at = NULL, cancel_reason = NULL WHERE id = ${installmentId}::uuid`))))
      .toMatchObject({ code: '23514', message: 'INSTALLMENT_STATUS_INVALID', hint: 'DZ23_INSTALLMENT_STATUS_INVALID' });
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const apiActor = { actorId: owner, access: 'system' as const, via: 'api' as const };
    await expect(inA((tx) => ledger.settle(tx, apiActor, scopeA, { installmentId, paidOn: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()),
      bankAccountId: defaultBankAccountId(scopeA), method: 'pix', source: 'manual', fineCents: 0, interestCents: 0, idempotencyKey: `fix1-reabre-${randomUUID()}` })))
      .rejects.toMatchObject({ code: 'INSTALLMENT_NOT_OPEN' });
    expect((await title())?.status).toBe('cancelada');
    // F3-FIX13 (reposto no razão): ninguém cria título "comissão" pela API do Financeiro (só as Comissões).
    await expect(inA((tx) => ledger.createDocument(tx, apiActor, scopeA, {
      direction: 'pagar', description: 'Comissão forjada', competenceDate: '2026-12-01', origin: 'comissao', originRef: payout.id, ownerId: owner,
      allocations: [{ categoryId: randomUUID(), amountCents: 5000 }], installments: [{ dueDate: '2026-12-10', amountCents: 5000 }], idempotencyKey: `fix1-forjada-${randomUUID()}`,
    }))).rejects.toMatchObject({ code: 'FINANCE_ORIGIN_RESERVED' });

    const forged = await call('POST', '/api/finance', { direction: 'pagar', customer: 'Lucas', amount: 50, status: 'aberta', origin: 'comissao', payoutId: payout.id });
    expect(forged.status).toBe(410);
    expect(forged.body.error?.code).toBe('RESOURCE_MOVED');
    const commissionTitles = await admin.query("SELECT count(*)::int AS n FROM public.fin_documents WHERE tenant_id = $1 AND origin = 'comissao'", [tenantId]);
    expect(commissionTitles.rows[0]).toEqual({ n: 1 });
    const legacy = await admin.query("SELECT count(*)::int AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'", [tenantId]);
    expect(legacy.rows[0]).toEqual({ n: 0 });
  });

  it('achado 3: pool de 2 conexões, 4 pagamentos simultâneos (base recebimento) passam; o controle com a leitura fora da transação estoura o pool', async () => {
    const small = databaseWith(2, { DATABASE_CONNECTION_TIMEOUT: '3000' });
    try {
      const fixed = new CommissionsService(drizzleCommissionStore(small), { receivables: createLedgerReceivablesAdapter(small) });
      const adapter = createLedgerReceivablesAdapter(small);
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
