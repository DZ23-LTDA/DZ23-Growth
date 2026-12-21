import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DatabaseAccessProfileStore } from '../api/src/access-control/access-profile.store.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { postgresFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { registerAccessProfileRoutes } from '../api/src/plugins/access-profiles.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerFinanceSetupRoutes } from '../api/src/plugins/finance-setup.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessService } from '../api/src/access-control/access.service.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import '../api/src/plugins/auth.js';

/*
 * F3-B4 no Postgres real (banco descartável dz23_f3_b4, migrações até a 20261203000200), como
 * dz23_app, pela rota HTTP do plugin com o repositório Drizzle da B1 e a trilha Drizzle:
 *   - categoria filha criada com o evento na MESMA transação; trilha fora do ar → 503 e nada gravado;
 *   - empresa B não vê nem altera categoria, centro ou conta da A (404) e a lista dela não traz nada da A;
 *   - perfil restrito à conta X: lista só X; a Y → 404;
 *   - desativar conta com saldo → 409; com o razão (fin_ledger_entries) zerando o saldo → desativa;
 *     abertura depois do primeiro lançamento → 409;
 *   - perfis de acesso (DatabaseAccessProfileStore.unknownScopeIds): conta e centro NOVOS da empresa
 *     valem no escopo; os da B não (400 ACCESS_SCOPE_UNKNOWN, como hoje); id antigo do JSON ainda vale
 *     até o corte (C5).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const ownerId = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };

type Body = { data: any; error: { code: string; message: string; details?: Record<string, unknown> } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

function financeiro(scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess {
  const profile = PRESET_PROFILES.financeiro;
  return { profileId: 'financeiro', profileName: profile.name, isOwner: false,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes };
}
const DONO: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

/** Ator fora do mapa de acesso do teste: nenhuma concessão (falha fechado, como na FIX-O16C). */
const SEM_ACESSO: EffectiveAccess = { profileId: 'sem-acesso', profileName: 'Sem acesso', isOwner: false, grants: [], scopes: { bankAccountIds: [], costCenterIds: [] } };

/** Tabelas de títulos da B2 usadas no teste da categoria com uso (ordem de limpeza: filhas antes do título). */
const TITLE_TABLES = ['fin_installments', 'fin_allocations', 'fin_documents'] as const;

describeWithDatabase('F3-B4: API dos cadastros financeiros no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let server: FastifyInstance;
  let brokenAudit: FastifyInstance;
  /** Acesso efetivo por cabeçalho `x-test-access` (o AccessService real é provado nos testes da F1). */
  const accessByName = new Map<string, EffectiveAccess>([['dono', DONO], ['financeiro', financeiro()]]);
  let createdLedgerStandIn = false;

  async function buildServer(audit: AuditSink): Promise<FastifyInstance> {
    const instance = Fastify();
    instance.decorateRequest('authenticated', false);
    instance.decorateRequest('actor', undefined);
    instance.decorateRequest('membershipContext', undefined);
    instance.decorateRequest('authContext', undefined);
    instance.decorate('config', ConfigService.fromEnv(validEnv()));
    // Cabeçalho ausente = dono (padrão explícito das chamadas do arquivo). Nome desconhecido falha fechado: sem permissão (T-O16-06).
    instance.decorate('access', { forRequest: async (request: FastifyRequest) => accessByName.get(String(request.headers['x-test-access'] ?? 'dono')) ?? SEM_ACESSO } as unknown as AccessService);
    instance.addHook('onRequest', async (request) => {
      const companyId = request.headers['x-test-company'] === 'b' ? companyB : companyA;
      request.authenticated = true;
      request.actor = { id: ownerId, role: 'tenant_owner', tenantId, companyId, companyIds: [companyId] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: ownerId, tenantId, companyId,
        tenantMembership: { tenantId, actorId: ownerId, role: 'tenant_owner', status: 'active' },
        companyMembership: { tenantId, companyId, actorId: ownerId, role: 'company_owner', status: 'active' },
        tenantRole: 'tenant_owner', companyRole: 'company_owner', status: 'active',
        allowedCompanyIds: [companyId], allowedBusinessUnitIds: [], roles: ['tenant_owner', 'company_owner'],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(instance);
    await registerFinanceSetupRoutes(instance, { backend: postgresFinanceSetupBackend(database), audit, today: () => '2026-12-10' });
    await registerAccessProfileRoutes(instance, instance.config, { store: new DatabaseAccessProfileStore(database), audit });
    await instance.ready();
    return instance;
  }

  async function hasTitles(): Promise<boolean> {
    return (await admin.query<{ found: string | null }>("SELECT pg_catalog.to_regclass('public.fin_allocations')::text AS found")).rows[0]!.found !== null;
  }

  async function call(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>, options: { company?: 'b'; access?: string; app?: FastifyInstance } = {}) {
    const response = await (options.app ?? server).inject({
      method, url,
      headers: { ...(options.company ? { 'x-test-company': options.company } : {}), ...(options.access ? { 'x-test-access': options.access } : {}) },
      ...(payload ? { payload } : {}),
    });
    return { status: response.statusCode, body: response.json() as Body };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '10', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    await cleanup();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-B4', 'active')", [tenantId, `tenant-f3b4-${tenantId}`]);
    for (const companyId of [companyA, companyB]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-B4', 'active')", [companyId, tenantId, `company-f3b4-${companyId}`]);
      await admin.query('SELECT dz23_private.f3_provision_finance_defaults($1, $2)', [tenantId, companyId]);
    }
    // O razão é da B2 (mesma onda). Sem a tabela ainda, um substituto mínimo com as colunas do plano
    // (basis, entry_date, amount_cents, bank_account_id) só neste banco descartável; removido no fim.
    const exists = (await admin.query<{ found: string | null }>("SELECT pg_catalog.to_regclass('public.fin_ledger_entries')::text AS found")).rows[0]!.found;
    if (!exists) {
      createdLedgerStandIn = true;
      await admin.query(`CREATE TABLE public.fin_ledger_entries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id text NOT NULL, company_id text NOT NULL, basis text NOT NULL,
        entry_date date NOT NULL, amount_cents bigint NOT NULL, bank_account_id uuid NULL)`);
      await admin.query('GRANT SELECT ON public.fin_ledger_entries TO dz23_app');
    }
    server = await buildServer(new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' }));
    brokenAudit = await buildServer({
      record: async () => { throw new Error('trilha fora do ar'); },
      recordInTransaction: async () => { throw new Error('trilha fora do ar'); },
    });
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    await brokenAudit?.close();
    await cleanup().catch(() => undefined);
    if (createdLedgerStandIn) await admin.query('DROP TABLE IF EXISTS public.fin_ledger_entries').catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  async function cleanup(): Promise<void> {
    if (createdLedgerStandIn) await admin.query('DELETE FROM public.fin_ledger_entries WHERE tenant_id = $1', [tenantId]);
    if (await hasTitles()) {
      // Títulos da B2 (teste da categoria com uso): as conferências adiadas saem só dentro desta transação.
      await admin.query('BEGIN');
      try {
        for (const table of TITLE_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
        for (const table of TITLE_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
        for (const table of TITLE_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  it('categoria filha com a trilha na mesma transação; trilha fora do ar → 503 e nada gravado', async () => {
    const parent = defaultCategoryId(scopeA, 'servicos');
    const created = await call('POST', '/api/finance/categories', { idempotencyKey: 'b4-categoria-filha-1', name: 'Consultoria', parentId: parent });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.category).toMatchObject({ parentId: parent, kind: 'receita', dreGroup: 'receita_bruta' });
    const id = created.body.data.category.id as string;
    const events = await admin.query('SELECT action, resource, record_id FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND record_id = $3', [tenantId, companyA, id]);
    expect(events.rows).toEqual([{ action: 'finance.category.create', resource: 'fin_categories', record_id: id }]);
    const again = await call('POST', '/api/finance/categories', { idempotencyKey: 'b4-categoria-filha-1', name: 'Consultoria', parentId: parent });
    expect(again.status).toBe(200);
    expect(again.body.data.category.id).toBe(id);

    const failed = await call('POST', '/api/finance/categories', { idempotencyKey: 'b4-sem-trilha-1', name: 'Sem trilha', parentId: parent }, { app: brokenAudit });
    expect(failed.status).toBe(503);
    expect((await admin.query("SELECT 1 FROM fin_categories WHERE tenant_id = $1 AND name = 'Sem trilha'", [tenantId])).rowCount).toBe(0);
    const settings = await call('PATCH', '/api/finance/settings', { defaultFineBp: 120 }, { app: brokenAudit });
    expect(settings.status).toBe(503);
    expect((await admin.query('SELECT default_fine_bp FROM fin_settings WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA])).rows).toEqual([{ default_fine_bp: 200 }]);
  });

  it('empresa B não vê nem altera nada da A (404) e a lista dela só traz o que é dela', async () => {
    const center = await call('POST', '/api/finance/cost-centers', { idempotencyKey: 'b4-centro-a-1', name: 'Loja A' });
    expect(center.status).toBe(201);
    const centerId = center.body.data.costCenter.id as string;
    const listB = await call('GET', '/api/finance/categories', undefined, { company: 'b' });
    expect(listB.status).toBe(200);
    const idsB = listB.body.data.items.map((item: { id: string }) => item.id);
    expect(idsB).toContain(defaultCategoryId(scopeB, 'aluguel'));
    expect(idsB).not.toContain(defaultCategoryId(scopeA, 'aluguel'));
    expect((await call('GET', `/api/finance/categories/${defaultCategoryId(scopeA, 'aluguel')}`, undefined, { company: 'b' })).status).toBe(404);
    expect((await call('PATCH', `/api/finance/categories/${defaultCategoryId(scopeA, 'aluguel')}`, { name: 'Invadido' }, { company: 'b' })).status).toBe(404);
    expect((await call('GET', `/api/finance/cost-centers/${centerId}`, undefined, { company: 'b' })).status).toBe(404);
    expect((await call('POST', `/api/finance/cost-centers/${centerId}/deactivate`, {}, { company: 'b' })).status).toBe(404);
    expect((await call('GET', `/api/finance/bank-accounts/${defaultBankAccountId(scopeA)}`, undefined, { company: 'b' })).status).toBe(404);
    const settingsB = await call('PATCH', '/api/finance/settings', { chargesAccountId: defaultBankAccountId(scopeA) }, { company: 'b' });
    expect(settingsB.status).toBe(422);
    expect(settingsB.body.error?.code).toBe('FINANCE_SETTINGS_ACCOUNT_INVALID');
    expect((await admin.query("SELECT name FROM fin_categories WHERE id = $1", [defaultCategoryId(scopeA, 'aluguel')])).rows).toEqual([{ name: 'Aluguel' }]);
  });

  it('T-O16-06: nome de acesso desconhecido falha fechado (sem permissão, 403); cabeçalho ausente continua sendo o dono', async () => {
    const unknown = await call('GET', '/api/finance/categories', undefined, { access: 'inexistente-SINTETICO' });
    expect(unknown.status).toBe(403);
    const absent = await call('GET', '/api/finance/categories');
    expect(absent.status).toBe(200);
  });

  it('perfil restrito à conta X lista só X; a Y → 404', async () => {
    const x = await call('POST', '/api/finance/bank-accounts', { idempotencyKey: 'b4-conta-x-1', name: 'Conta X', kind: 'corrente', bankCode: '001', openingDate: '2026-12-01' });
    expect(x.status, JSON.stringify(x.body)).toBe(201);
    const xId = x.body.data.bankAccount.id as string;
    accessByName.set('restrito', financeiro({ bankAccountIds: [xId], costCenterIds: 'all' }));
    const list = await call('GET', '/api/finance/bank-accounts', undefined, { access: 'restrito' });
    expect(list.status).toBe(200);
    expect(list.body.data.items.map((item: { id: string }) => item.id)).toEqual([xId]);
    expect((await call('GET', `/api/finance/bank-accounts/${defaultBankAccountId(scopeA)}`, undefined, { access: 'restrito' })).status).toBe(404);
    expect((await call('GET', `/api/finance/bank-accounts/${xId}`, undefined, { access: 'restrito' })).status).toBe(200);
  });

  it('desativar conta: saldo de abertura → 409; razão zerando o saldo → desativa; abertura depois do 1º lançamento → 409', async () => {
    const created = await call('POST', '/api/finance/bank-accounts', { idempotencyKey: 'b4-conta-saldo-1', name: 'Poupança', kind: 'poupanca', openingBalanceCents: 50_000, openingDate: '2026-11-01' });
    expect(created.status).toBe(201);
    const id = created.body.data.bankAccount.id as string;
    const blocked = await call('POST', `/api/finance/bank-accounts/${id}/deactivate`, {});
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatchObject({ code: 'BANK_ACCOUNT_HAS_BALANCE', details: { balanceCents: 50_000 } });
    if (!createdLedgerStandIn) return; // com o razão da B2 no banco, os lançamentos vêm do serviço da B3 (provado lá e na B6).
    await admin.query("INSERT INTO public.fin_ledger_entries (tenant_id, company_id, basis, entry_date, amount_cents, bank_account_id) VALUES ($1, $2, 'caixa', '2026-11-10', -50000, $3)", [tenantId, companyA, id]);
    // Lançamento de competência (sem caixa) e de outra empresa não contam.
    await admin.query("INSERT INTO public.fin_ledger_entries (tenant_id, company_id, basis, entry_date, amount_cents, bank_account_id) VALUES ($1, $2, 'competencia', '2026-11-10', 999, $3)", [tenantId, companyA, id]);
    await admin.query("INSERT INTO public.fin_ledger_entries (tenant_id, company_id, basis, entry_date, amount_cents, bank_account_id) VALUES ($1, $2, 'caixa', '2026-11-10', 777, $3)", [tenantId, companyB, id]);
    const late = await call('PATCH', `/api/finance/bank-accounts/${id}`, { openingDate: '2026-11-11' });
    expect(late.status).toBe(409);
    expect(late.body.error?.code).toBe('BANK_ACCOUNT_OPENING_AFTER_ENTRIES');
    const off = await call('POST', `/api/finance/bank-accounts/${id}/deactivate`, {});
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect((await admin.query('SELECT active FROM fin_bank_accounts WHERE id = $1', [id])).rows).toEqual([{ active: false }]);
    const events = await admin.query("SELECT action FROM audit_trail WHERE tenant_id = $1 AND record_id = $2 ORDER BY occurred_at, action", [tenantId, id]);
    expect(events.rows.map((row: { action: string }) => row.action)).toEqual(['finance.bank_account.create', 'finance.bank_account.deactivate']);
  });

  it('categoria já usada em rateio (gatilho da B2) não troca de tipo: PATCH → 409 FINANCE_CATEGORY_IN_USE e nada muda', async (context) => {
    if (!(await hasTitles())) context.skip(); // sem a 20261203000300 (B2) não há rateio nem o gatilho.
    const created = await call('POST', '/api/finance/categories', { idempotencyKey: 'b4-categoria-em-uso', name: 'Receita com rateio', kind: 'receita', dreGroup: 'receita_bruta' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const categoryId = created.body.data.category.id as string;
    const documentId = randomUUID();
    await admin.query('BEGIN');
    try {
      await admin.query(
        `INSERT INTO fin_documents (id, tenant_id, company_id, direction, description, competence_date, total_cents, installments_count, owner_id, created_by)
         VALUES ($1, $2, $3, 'receber', 'Título B4', '2026-11-01', 30000, 1, $4, $4)`,
        [documentId, tenantId, companyA, ownerId],
      );
      await admin.query(
        'INSERT INTO fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, 30000, $5)',
        [tenantId, companyA, documentId, categoryId, ownerId],
      );
      await admin.query(
        `INSERT INTO fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, status, paid_cents, owner_id, created_by)
         VALUES ($1, $2, $3, $4, 1, '2026-11-10', 30000, 'aberta', 0, $5, $5)`,
        [randomUUID(), tenantId, companyA, documentId, ownerId],
      );
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    const flipped = await call('PATCH', `/api/finance/categories/${categoryId}`, { kind: 'despesa', dreGroup: 'despesas_operacionais' });
    expect(flipped.status, JSON.stringify(flipped.body)).toBe(409);
    expect(flipped.body.error?.code).toBe('FINANCE_CATEGORY_IN_USE');
    expect((await admin.query('SELECT kind FROM fin_categories WHERE id = $1', [categoryId])).rows).toEqual([{ kind: 'receita' }]);
    const renamed = await call('PATCH', `/api/finance/categories/${categoryId}`, { name: 'Receita com rateio (nova)' });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    const events = await admin.query('SELECT action FROM audit_trail WHERE tenant_id = $1 AND record_id = $2 ORDER BY occurred_at, action', [tenantId, categoryId]);
    expect(events.rows.map((row: { action: string }) => row.action)).toEqual(['finance.category.create', 'finance.category.update']);
  });

  it('perfis de acesso: conta e centro novos da empresa valem no escopo; os da B não (400 como hoje); id antigo do JSON não vale mais (F3-C5)', async () => {
    const store = new DatabaseAccessProfileStore(database);
    const centerA = await call('POST', '/api/finance/cost-centers', { idempotencyKey: 'b4-centro-escopo-1', name: 'Fábrica A' });
    const centerB = await call('POST', '/api/finance/cost-centers', { idempotencyKey: 'b4-centro-escopo-b', name: 'Fábrica B' }, { company: 'b' });
    const centerAId = centerA.body.data.costCenter.id as string;
    const centerBId = centerB.body.data.costCenter.id as string;
    await admin.query("INSERT INTO workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'finance', $4)",
      [randomUUID(), tenantId, companyA, JSON.stringify({ description: 'Título antigo', bankAccountId: 'conta-legada', costCenterId: 'centro-legado' })]);

    // F3-C5: depois do corte só os cadastros do razão valem (a C3 copiou conta e centro com o MESMO id).
    expect(await store.unknownScopeIds(scopeA, { bankAccountIds: [defaultBankAccountId(scopeA), 'conta-legada'], costCenterIds: [centerAId, 'centro-legado'] }))
      .toEqual({ bankAccountIds: ['conta-legada'], costCenterIds: ['centro-legado'] });
    expect(await store.unknownScopeIds(scopeA, { bankAccountIds: [defaultBankAccountId(scopeB), 'inventada'], costCenterIds: [centerBId] }))
      .toEqual({ bankAccountIds: [defaultBankAccountId(scopeB), 'inventada'], costCenterIds: [centerBId] });

    const grants = [{ resource: 'bank_accounts', actions: ['view'], ownOnly: false }];
    const novo = await call('POST', '/api/access/profiles', { name: 'Só a conta nova', grants, scopes: { bankAccountIds: [defaultBankAccountId(scopeA)], costCenterIds: [centerAId] } });
    expect(novo.status, JSON.stringify(novo.body)).toBe(201);
    const daB = await call('POST', '/api/access/profiles', { name: 'Conta da B', grants, scopes: { bankAccountIds: [defaultBankAccountId(scopeB)], costCenterIds: 'all' } });
    expect(daB.status).toBe(400);
    expect(daB.body.error?.code).toBe('ACCESS_SCOPE_UNKNOWN');
  });
});
