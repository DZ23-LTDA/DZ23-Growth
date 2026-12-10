import { createHash, randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresReconciliationApiBackend, registerBankingReconciliationRoutes } from '../api/src/plugins/banking-reconciliation.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessScopes } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import '../api/src/plugins/auth.js';

/*
 * F3-D5 no Postgres real (banco descartável dz23_f3_d5, migrações até a 001400), como dz23_app, pela API:
 *   - lista com sugestões e trilha (consultas novas da D5: linhas, conciliações + itens + desfazimentos);
 *   - resumo: saldo do OFX (fin_statement_imports) e saldo depois da linha (balance_after_cents) × razão
 *     (saldo inicial + caixa) na mesma data; differenceCents = 0 quando o extrato bate;
 *   - criar título + conciliar, desfazer com motivo (trilha em audit_trail com quem e o id da requisição);
 *   - regras: criar (idempotente), editar, desativar, com trilha; empresa B do MESMO inquilino não vê nada da A;
 *   - trilha fora do ar → 503 e NADA gravado (título, baixa, conciliação, situação da linha);
 *   - escopo de conta: quem só vê a conta B recebe 404 na linha da conta A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const APPEND_ONLY_TABLES = ['fin_reconciliation_undos', 'fin_reconciliation_items', 'fin_reconciliations', 'fin_ledger_entries', 'fin_transfers', 'fin_settlements',
  'fin_renegotiation_items', 'fin_document_attachments', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;

type ActorKey = 'financeiro' | 'contaB';
type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

describeWithDatabase('F3-D5: API de conciliação no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  const setup = new DrizzleFinanceSetupRepository();
  const apps: FastifyInstance[] = [];

  async function addCompany(): Promise<FinanceScope> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-D5', 'active')",
      [scope.companyId, scope.tenantId, `company-f3d5-${scope.companyId}`]);
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    return scope;
  }

  async function addLine(scope: FinanceScope, input: { bankAccountId: string; postedOn: string; amountCents: number; description: string;
    statementBalance?: { cents: number; on: string }; balanceAfterCents?: number }): Promise<string> {
    const importId = randomUUID();
    const id = randomUUID();
    await admin.query(`INSERT INTO fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to,
        total_lines, new_lines, duplicate_lines, statement_balance_cents, statement_balance_on, created_by)
        VALUES ($1, $2, $3, $4, 'ofx', 'teste.ofx', $5, $6, $6, 1, 1, 0, $7, $8, 'teste-d5')`,
    [importId, scope.tenantId, scope.companyId, input.bankAccountId, createHash('sha256').update(importId).digest('hex'), input.postedOn,
      input.statementBalance?.cents ?? null, input.statementBalance?.on ?? null]);
    await admin.query(`INSERT INTO fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description,
        dedupe_key, balance_after_cents, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'teste-d5')`,
    [id, scope.tenantId, scope.companyId, input.bankAccountId, importId, input.postedOn, input.amountCents, input.description,
      `hash:${createHash('sha256').update(id).digest('hex')}`, input.balanceAfterCents ?? null]);
    return id;
  }

  /** Empresa com duas contas (A com saldo inicial R$ 1.000,00), perfis financeiro e "só a conta B", e o app. */
  async function scenario(options: { audit?: AuditSink } = {}) {
    const scope = await addCompany();
    const accountA = await database.withTenantScope(scope, (tx) => setup.saveBankAccount(tx, scope,
      { name: 'Banco A', kind: 'corrente', openingDate: '2027-01-01', openingBalanceCents: 100_000 }, 'u'));
    const accountB = await database.withTenantScope(scope, (tx) => setup.saveBankAccount(tx, scope, { name: 'Banco B', kind: 'corrente', openingDate: '2027-01-01' }, 'u'));
    const tarifas = (await database.withTenantScope(scope, (tx) => setup.listCategories(tx, scope, { kind: 'despesa' }))).find((row) => row.name === 'Tarifas bancárias')!;

    const access = new InMemoryAccessRepository();
    const presets = access.seedPresets(scope);
    const onlyB: AccessScopes = { bankAccountIds: [accountB.id], costCenterIds: 'all' };
    const profileB = access.addProfile(scope, { name: 'Só a conta B', grants: [
      { resource: 'reconciliation', actions: ['view', 'create', 'edit', 'approve'], ownOnly: false },
      { resource: 'finance_payables', actions: ['view', 'create', 'edit', 'approve'], ownOnly: false },
    ], scopes: onlyB });
    const actors: Record<ActorKey, { id: string; profile: string }> = {
      financeiro: { id: `fin-${randomUUID()}`, profile: presets.financeiro },
      contaB: { id: `contab-${randomUUID()}`, profile: profileB },
    };
    for (const actor of Object.values(actors)) access.addMember(scope, { userId: actor.id, companyRole: 'operator', tenantRole: 'operator', accessProfileId: actor.profile });

    const app = Fastify();
    apps.push(app);
    app.decorateRequest('authenticated', false);
    app.decorateRequest('actor', undefined);
    app.decorateRequest('membershipContext', undefined);
    app.decorateRequest('authContext', undefined);
    app.decorate('access', new AccessService(access));
    app.decorate('config', ConfigService.fromEnv(validEnv()));
    app.addHook('onRequest', async (request) => {
      const name = request.headers['x-test-actor'];
      const actor = typeof name === 'string' ? actors[name as ActorKey] : undefined;
      if (!actor) return;
      request.authenticated = true;
      request.actor = { id: actor.id, role: 'operator', tenantId: scope.tenantId, companyId: scope.companyId, companyIds: [scope.companyId] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: actor.id, tenantId: scope.tenantId, companyId: scope.companyId,
        tenantMembership: { tenantId: scope.tenantId, actorId: actor.id, role: 'operator', status: 'active' },
        companyMembership: { tenantId: scope.tenantId, companyId: scope.companyId, actorId: actor.id, role: 'operator', status: 'active' },
        tenantRole: 'operator', companyRole: 'operator', status: 'active', allowedCompanyIds: [scope.companyId], allowedBusinessUnitIds: [], roles: ['operator'],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(app);
    await registerBankingReconciliationRoutes(app, { backend: postgresReconciliationApiBackend(database), audit: options.audit ?? auditService });
    await app.ready();

    const request = async (actor: ActorKey, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
      const response = await app.inject({ method, url, headers: { 'x-test-actor': actor, 'x-request-id': `req-${randomUUID()}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
      return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
    };
    return { scope, accountA, accountB, tarifas, actors, request };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-D5', 'active')", [tenantId, `tenant-f3d5-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    while (apps.length) await apps.pop()!.close();
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** Limpa como dono: as só-inserção recusam DELETE até do dono, então os gatilhos saem só dentro desta transação. */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of APPEND_ONLY_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      await admin.query('ALTER TABLE fin_reconciliation_rules DISABLE TRIGGER USER');
      await admin.query('DELETE FROM fin_reconciliation_undos WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fin_reconciliation_items WHERE tenant_id = $1', [tenantId]);
      await admin.query('UPDATE fin_reconciliation_rules SET created_from_reconciliation_id = NULL WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fin_reconciliations WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fin_reconciliation_rules WHERE tenant_id = $1', [tenantId]);
      for (const table of APPEND_ONLY_TABLES.slice(3)) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      await admin.query('ALTER TABLE fin_reconciliation_rules ENABLE TRIGGER USER');
      for (const table of APPEND_ONLY_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['fin_bank_transactions', 'fin_statement_imports', 'parties', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    }
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  const key = () => `k-${randomUUID()}`;

  it('extrato × razão: resumo, criar título e conciliar (diferença zera), trilha, desfazer com motivo (diferença volta)', async () => {
    const { scope, accountA, tarifas, actors, request } = await scenario();
    const line = await addLine(scope, { bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: -1_590, description: 'TARIFA PACOTE 04/2027',
      statementBalance: { cents: 98_410, on: '2027-04-10' } });
    const summaryUrl = `/api/finance/reconciliation/summary?bankAccountId=${accountA.id}`;

    const before = await request('financeiro', 'GET', summaryUrl);
    expect(before.status).toBe(200);
    expect(before.body.data).toMatchObject({ pendingCount: 1, pendingInCents: 0, pendingOutCents: 1_590, statementBalanceCents: 98_410, statementBalanceOn: '2027-04-10',
      ledgerBalanceCents: 100_000, ledgerBalanceOn: '2027-04-10', differenceCents: -1_590 });

    const list = await request('financeiro', 'GET', `/api/finance/reconciliation?bankAccountId=${accountA.id}`);
    expect(list.status).toBe(200);
    expect(list.body.data).toMatchObject({ total: 1, items: [{ id: line, status: 'pendente', source: 'arquivo', amountCents: -1_590, trail: [] }] });

    const created = await request('financeiro', 'POST', '/api/finance/reconciliation/create-title', { transactionId: line, categoryId: tarifas.id,
      description: 'Tarifa do pacote', learnRule: true, idempotencyKey: key() });
    expect(created.status).toBe(201);
    const reconciliationId = created.body.data.reconciliation.id as string;

    const after = await request('financeiro', 'GET', summaryUrl);
    expect(after.body.data).toMatchObject({ pendingCount: 0, pendingOutCents: 0, ledgerBalanceCents: 98_410, differenceCents: 0 });
    const reconciled = await request('financeiro', 'GET', '/api/finance/reconciliation?status=conciliada');
    expect(reconciled.body.data.items[0]).toMatchObject({ id: line, status: 'conciliada', suggestions: [] });
    expect(reconciled.body.data.items[0].trail).toHaveLength(1);
    expect(reconciled.body.data.items[0].trail[0]).toMatchObject({ id: reconciliationId, kind: 'titulo_novo', auto: false, by: actors.financeiro.id, undone: null });
    expect(reconciled.body.data.items[0].trail[0].items[0]).toMatchObject({ line: 1, settlementId: expect.any(String), documentId: expect.any(String), transferId: null });

    const undoUrl = `/api/finance/reconciliations/${reconciliationId}/undo`;
    const noReason = await request('financeiro', 'POST', undoUrl, {});
    expect(noReason.status).toBe(422);
    expect(noReason.body.error?.code).toBe('RECONCILIATION_UNDO_REASON_REQUIRED');
    const undone = await request('financeiro', 'POST', undoUrl, { reason: 'Banco devolveu a tarifa' });
    expect(undone.status).toBe(200);

    const again = await request('financeiro', 'GET', summaryUrl);
    expect(again.body.data).toMatchObject({ pendingCount: 1, ledgerBalanceCents: 100_000, differenceCents: -1_590 });
    const pending = await request('financeiro', 'GET', `/api/finance/reconciliation?bankAccountId=${accountA.id}&status=pendente`);
    expect(pending.body.data.items[0].trail[0]).toMatchObject({ id: reconciliationId, undone: { reason: 'Banco devolveu a tarifa', by: actors.financeiro.id } });
    expect(pending.body.data.items[0].suggestions[0]).toMatchObject({ kind: 'titulo_novo_por_regra' });

    const audit = (await admin.query(`SELECT action, actor_id, request_id FROM audit_trail WHERE tenant_id = $1 AND company_id = $2
      AND action LIKE 'reconciliation.%' ORDER BY occurred_at, id`, [scope.tenantId, scope.companyId])).rows as Array<{ action: string; actor_id: string; request_id: string | null }>;
    expect(audit.map((row) => row.action)).toEqual(expect.arrayContaining(['reconciliation.create_title', 'reconciliation.rule_learned', 'reconciliation.undo']));
    for (const row of audit) {
      expect(row.actor_id).toBe(actors.financeiro.id);
      expect(row.request_id).toMatch(/^req-/u);
    }
  });

  it('saldo do extrato: o mais recente entre o OFX e o saldo depois da linha', async () => {
    const { scope, accountA, request } = await scenario();
    await addLine(scope, { bankAccountId: accountA.id, postedOn: '2027-04-05', amountCents: -500, description: 'TARIFA', statementBalance: { cents: 99_500, on: '2027-04-05' } });
    await addLine(scope, { bankAccountId: accountA.id, postedOn: '2027-04-08', amountCents: 2_000, description: 'PIX', balanceAfterCents: 101_500 });
    const summary = await request('financeiro', 'GET', `/api/finance/reconciliation/summary?bankAccountId=${accountA.id}`);
    expect(summary.body.data).toMatchObject({ pendingCount: 2, pendingInCents: 2_000, pendingOutCents: 500, statementBalanceCents: 101_500, statementBalanceOn: '2027-04-08',
      ledgerBalanceCents: 100_000, differenceCents: 1_500 });
  });

  it('transferência: as duas linhas conciliadas com a mesma trilha; quem só vê a conta B recebe 404 na linha da A', async () => {
    const { scope, accountA, accountB, request } = await scenario();
    const out = await addLine(scope, { bankAccountId: accountA.id, postedOn: '2027-04-15', amountCents: -50_000, description: 'TED ENVIADA' });
    const into = await addLine(scope, { bankAccountId: accountB.id, postedOn: '2027-04-15', amountCents: 50_000, description: 'TED RECEBIDA' });

    const asB = await request('contaB', 'GET', '/api/finance/reconciliation');
    expect(asB.body.data.items.map((item: { id: string }) => item.id)).toEqual([into]);
    const denied = await request('contaB', 'POST', '/api/finance/reconciliation/ignore', { transactionId: out, reason: 'não é nosso' });
    expect(denied.status).toBe(404);
    expect(denied.body.error?.code).toBe('RECONCILIATION_TRANSACTION_NOT_FOUND');

    const suggested = await request('financeiro', 'GET', `/api/finance/reconciliation?bankAccountId=${accountA.id}`);
    expect(suggested.body.data.items[0].suggestions[0]).toMatchObject({ kind: 'transferencia', counterpartTransactionId: into });
    const batch = await request('financeiro', 'POST', '/api/finance/reconciliation/batch', { items: [{ transactionId: out, suggestionIndex: 0 }, { transactionId: randomUUID(), suggestionIndex: 0 }] });
    expect(batch.status).toBe(200);
    expect(batch.body.data).toMatchObject({ okCount: 1, failedCount: 1 });
    const both = await request('financeiro', 'GET', '/api/finance/reconciliation?status=conciliada');
    const trails = both.body.data.items.map((item: { trail: Array<{ groupId: string; kind: string }> }) => item.trail[0]);
    expect(trails).toHaveLength(2);
    expect(new Set(trails.map((trail: { groupId: string }) => trail.groupId)).size).toBe(1);
    expect(trails.every((trail: { kind: string }) => trail.kind === 'transferencia')).toBe(true);
  });

  it('regras: criar (idempotente), editar, desativar, com trilha; a empresa B do mesmo inquilino não vê a regra da A', async () => {
    const { scope, tarifas, actors, request } = await scenario();
    const other = await scenario();
    const body = { idempotencyKey: key(), matchText: 'Tarifa Manutenção', direction: 'pagar', categoryId: tarifas.id };
    const created = await request('financeiro', 'POST', '/api/finance/reconciliation-rules', body);
    expect(created.status).toBe(201);
    expect(created.body.data.rule).toMatchObject({ matchText: 'tarifa manutencao', action: 'sugerir', active: true, createdBy: actors.financeiro.id });
    const id = created.body.data.rule.id as string;
    expect((await request('financeiro', 'POST', '/api/finance/reconciliation-rules', body)).status).toBe(200);
    const duplicate = await request('financeiro', 'POST', '/api/finance/reconciliation-rules', { ...body, idempotencyKey: key() });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error?.code).toBe('RECONCILIATION_RULE_DUPLICATE');

    const patched = await request('financeiro', 'PATCH', `/api/finance/reconciliation-rules/${id}`, { action: 'conciliar_automatico', amountMaxCents: 3_000 });
    expect(patched.status).toBe(200);
    expect(patched.body.data.rule).toMatchObject({ action: 'conciliar_automatico', amountMaxCents: 3_000, updatedBy: actors.financeiro.id });
    const off = await request('financeiro', 'POST', `/api/finance/reconciliation-rules/${id}/deactivate`, {});
    expect(off.body.data.rule.active).toBe(false);

    expect((await other.request('financeiro', 'GET', '/api/finance/reconciliation-rules')).body.data.items).toEqual([]);
    expect((await other.request('financeiro', 'PATCH', `/api/finance/reconciliation-rules/${id}`, { action: 'sugerir' })).status).toBe(404);

    const audit = (await admin.query(`SELECT action FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND resource = 'fin_reconciliation_rules' ORDER BY occurred_at, id`,
      [scope.tenantId, scope.companyId])).rows.map((row: { action: string }) => row.action);
    expect(audit).toEqual(['reconciliation.rule_created', 'reconciliation.rule_updated', 'reconciliation.rule_deactivated']);
  });

  it('trilha fora do ar → 503 e nada gravado (título, baixa, conciliação, situação da linha)', async () => {
    const failing: AuditSink = { record: async () => { throw new Error('fora'); }, recordInTransaction: async () => { throw new Error('fora'); } };
    const { scope, accountA, tarifas, request } = await scenario({ audit: failing });
    const line = await addLine(scope, { bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: -1_590, description: 'TARIFA PACOTE' });
    const response = await request('financeiro', 'POST', '/api/finance/reconciliation/create-title', { transactionId: line, categoryId: tarifas.id, description: 'Tarifa', idempotencyKey: key() });
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('AUDIT_WRITE_FAILED');
    const counts = (await admin.query(`SELECT
        (SELECT count(*) FROM fin_documents WHERE tenant_id = $1 AND company_id = $2)::int AS documents,
        (SELECT count(*) FROM fin_settlements WHERE tenant_id = $1 AND company_id = $2)::int AS settlements,
        (SELECT count(*) FROM fin_reconciliations WHERE tenant_id = $1 AND company_id = $2)::int AS reconciliations,
        (SELECT status FROM fin_bank_transactions WHERE tenant_id = $1 AND company_id = $2 AND id = $3) AS status`, [scope.tenantId, scope.companyId, line])).rows[0];
    expect(counts).toEqual({ documents: 0, settlements: 0, reconciliations: 0, status: 'pendente' });
  });
});
