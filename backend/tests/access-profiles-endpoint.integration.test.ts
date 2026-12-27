import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DatabaseAccessProfileStore } from '../api/src/access-control/access-profile.store.js';
import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { registerAccessProfileRoutes } from '../api/src/plugins/access-profiles.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { defaultBankAccountId } from '../api/src/finance/setup/default-chart.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditEvent, AuditSink, AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import '../api/src/plugins/auth.js';

/*
 * F1-C4 no Postgres real (banco descartável dz23_f1_c3): gestão de perfis com o
 * DatabaseAccessProfileStore e o acesso efetivo lido do banco.
 *   - criar "Caixa da loja" (pos view/create, conta ba1) → 201 e gravado com concessões e escopo;
 *   - atribuir ao membro → o acesso efetivo (o do /me) passa a ser o do perfil;
 *   - excluir perfil em uso → 409 PROFILE_IN_USE; perfil pronto → 409; tirar o único dono → 409;
 *   - operador sem users.edit → 403; perfil da empresa B não aparece nem é atribuível na A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
// F3-C5: o escopo de conta/centro do perfil só aceita cadastro do razão desta empresa (o id antigo do JSON não vale
// mais): a conta "ba1" dos testes passa a ser a conta padrão da empresa A.
const BA1 = defaultBankAccountId({ tenantId, companyId: companyA });
const users = { dono: randomUUID(), operador: randomUUID() };
type UserKey = keyof typeof users;
const roles: Record<UserKey, string> = { dono: 'company_owner', operador: 'operator' };

describeWithDatabase('F1-C4: perfis de acesso no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const audit: AuditEvent[] = [];
  let database: DatabaseService;
  let server: FastifyInstance;
  let access: AccessService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    access = new AccessService(new DatabaseAccessRepository(database));
    await cleanup();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino C4', 'active')", [tenantId, `c4-${tenantId}`]);
    for (const company of [companyA, companyB]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa C4', 'active')", [company, tenantId, `c4-${company}`]);
      await app.query('BEGIN');
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, company]);
      await app.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, company]);
      await app.query('SELECT dz23_private.f3_provision_finance_defaults($1, $2)', [tenantId, company]);
      await app.query('COMMIT');
    }
    const preset = async (key: string) => (await admin.query<{ id: string }>(
      'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, companyA, key],
    )).rows[0]!.id;
    for (const key of Object.keys(users) as UserKey[]) {
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `${users[key]}@example.com`, `C4 ${key}`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, users[key]]);
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, companyA, users[key], roles[key], await preset(key === 'dono' ? 'dono' : 'atendente')],
      );
    }
    server = await buildServer();
  });

  afterAll(async () => {
    await server?.close();
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await deleteLedgerTestCompanies(admin, tenantId);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]);
  }

  async function buildServer(auditSink?: AuditSink): Promise<FastifyInstance> {
    const instance = Fastify();
    instance.decorateRequest('authenticated', false);
    instance.decorateRequest('actor', undefined);
    instance.decorateRequest('membershipContext', undefined);
    instance.decorate('config', ConfigService.fromEnv(validEnv()));
    instance.decorate('access', access);
    instance.addHook('onRequest', async (request) => {
      const key = request.headers['x-test-actor'] as UserKey | undefined;
      if (!key || !(key in users)) return;
      const actorId = users[key];
      request.authenticated = true;
      request.actor = { id: actorId, role: 'manager', tenantId, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId, tenantId, companyId: companyA,
        tenantMembership: { tenantId, actorId, role: 'operator', status: 'active' },
        companyMembership: { tenantId, companyId: companyA, actorId, role: roles[key], status: 'active' },
        tenantRole: 'operator', companyRole: roles[key], status: 'active', allowedCompanyIds: [companyA], roles: ['operator', roles[key]],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(instance);
    await registerAccessProfileRoutes(instance, instance.config, {
      store: new DatabaseAccessProfileStore(database),
      // Sessões e chaves: access-profile-sessions.integration.test.ts.
      accounts: () => ({ changeAccess: (input) => input.change(undefined, async () => undefined) }),
      audit: auditSink ?? { record: async (_request, event) => { audit.push(event); } },
    });
    await instance.ready();
    return instance;
  }

  async function call(actor: UserKey, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>) {
    const response = await server.inject({ method, url, headers: { 'x-test-actor': actor }, ...(payload ? { payload } : {}) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
    return { status: response.statusCode, body: response.json() as { data: any; error: { code: string } | null } };
  }

  const caixa = { name: 'Caixa da loja', grants: [{ resource: 'pos', actions: ['view', 'create'], ownOnly: false }], scopes: { bankAccountIds: [BA1], costCenterIds: 'all' } };

  it('operador sem users.edit → 403', async () => {
    const response = await call('operador', 'POST', '/api/access/profiles', caixa);
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_ACTION_DENIED');
  });

  it('criar, atribuir (o acesso efetivo reflete), não excluir em uso, depois excluir', async () => {
    const created = await call('dono', 'POST', '/api/access/profiles', caixa);
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    const stored = await admin.query('SELECT resource, actions FROM access_profile_grants WHERE profile_id = $1', [id]);
    expect(stored.rows).toEqual([{ resource: 'pos', actions: ['view', 'create'] }]);
    const scopes = await admin.query('SELECT scope_type, scope_id FROM access_profile_scopes WHERE profile_id = $1', [id]);
    expect(scopes.rows).toEqual([{ scope_type: 'bank_account', scope_id: BA1 }]);

    expect((await call('dono', 'PUT', `/api/access/members/${users.operador}`, { profileId: id })).status).toBe(200);
    const effective = await access.effectiveFor(tenantId, companyA, users.operador, { activeTenantRole: 'operator', companyRole: 'operator' });
    expect(effective).toMatchObject({ profileId: id, profileName: 'Caixa da loja', isOwner: false, scopes: { bankAccountIds: [BA1], costCenterIds: 'all' } });
    expect(effective.grants).toEqual(caixa.grants);

    const inUse = await call('dono', 'DELETE', `/api/access/profiles/${id}`);
    expect(inUse.status).toBe(409);
    expect(inUse.body.error?.code).toBe('PROFILE_IN_USE');

    const atendente = (await admin.query<{ id: string }>("SELECT id::text FROM access_profiles WHERE company_id = $1 AND preset_key = 'atendente'", [companyA])).rows[0]!.id;
    expect((await call('dono', 'PUT', `/api/access/members/${users.operador}`, { profileId: atendente })).status).toBe(200);
    expect((await call('dono', 'DELETE', `/api/access/profiles/${id}`)).status).toBe(200);
    expect((await admin.query('SELECT 1 FROM access_profiles WHERE id = $1', [id])).rowCount).toBe(0);
    expect(audit.map((event) => event.action)).toEqual(['access.profile.create', 'access.member.assign', 'access.member.assign', 'access.profile.delete']);
  });

  it('perfil pronto não sai (409) e tirar o único dono → 409 LAST_OWNER', async () => {
    const vendedor = (await admin.query<{ id: string }>("SELECT id::text FROM access_profiles WHERE company_id = $1 AND preset_key = 'vendedor'", [companyA])).rows[0]!.id;
    const removed = await call('dono', 'DELETE', `/api/access/profiles/${vendedor}`);
    expect(removed.status).toBe(409);
    expect(removed.body.error?.code).toBe('PROFILE_SYSTEM_IMMUTABLE');
    const admins = (await admin.query<{ id: string }>("SELECT id::text FROM access_profiles WHERE company_id = $1 AND preset_key = 'administrador'", [companyA])).rows[0]!.id;
    const lastOwner = await call('dono', 'PUT', `/api/access/members/${users.dono}`, { profileId: admins });
    expect(lastOwner.status).toBe(409);
    expect(lastOwner.body.error?.code).toBe('LAST_OWNER');
  });

  it('FIX5 2.4: memberCount conta só vínculos ativos', async () => {
    const suspenso = randomUUID();
    const vendedor = (await admin.query<{ id: string }>("SELECT id::text FROM access_profiles WHERE company_id = $1 AND preset_key = 'vendedor'", [companyA])).rows[0]!.id;
    await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'FIX5 suspenso', 'active')", [suspenso, `${suspenso}@example.com`]);
    await admin.query(
      "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, 'sales', 'suspended', $5)",
      [randomUUID(), tenantId, companyA, suspenso, vendedor],
    );
    try {
      const items = (await call('dono', 'GET', '/api/access/profiles')).body.data.items as Array<{ presetKey: string | null; memberCount: number }>;
      expect(items.find((item) => item.presetKey === 'vendedor')?.memberCount).toBe(0);
    } finally {
      await admin.query('DELETE FROM company_memberships WHERE user_id = $1', [suspenso]);
      await admin.query('DELETE FROM users WHERE id::text = $1', [suspenso]);
    }
  });

  // F3-C5: o escopo vale só para cadastro do razão DESTA empresa (conta e centro de custo); o id antigo do JSON
  // (usado em lançamento antigo) não vale mais — a C3 copiou conta e centro com o MESMO id.
  it('FIX5 2.6: escopo só com conta/centro de custo do razão DESTA empresa (o id antigo do JSON não vale)', async () => {
    const centroA = randomUUID();
    const centroB = randomUUID();
    await admin.query('INSERT INTO fin_cost_centers (id, tenant_id, company_id, name, created_by) VALUES ($1, $2, $3, $4, $5)', [centroA, tenantId, companyA, 'Loja', 'dono']);
    await admin.query('INSERT INTO fin_cost_centers (id, tenant_id, company_id, name, created_by) VALUES ($1, $2, $3, $4, $5)', [centroB, tenantId, companyB, 'Loja B', 'dono']);
    const recordA = randomUUID();
    await admin.query("INSERT INTO workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'finance', $4)",
      [recordA, tenantId, companyA, JSON.stringify({ description: 'Aluguel', bankAccountId: 'conta-antiga-da-a', direction: 'pagar' })]);
    try {
      const daB = await call('dono', 'POST', '/api/access/profiles', { ...caixa, name: 'FIX5 conta da B', scopes: { bankAccountIds: [defaultBankAccountId({ tenantId, companyId: companyB })], costCenterIds: 'all' } });
      expect(daB.status).toBe(400);
      expect(daB.body.error?.code).toBe('ACCESS_SCOPE_UNKNOWN');
      const centroDaB = await call('dono', 'POST', '/api/access/profiles', { ...caixa, name: 'FIX5 centro da B', scopes: { bankAccountIds: 'all', costCenterIds: [centroB] } });
      expect(centroDaB.status).toBe(400);
      const antiga = await call('dono', 'POST', '/api/access/profiles', { ...caixa, name: 'FIX5 conta antiga', scopes: { bankAccountIds: ['conta-antiga-da-a'], costCenterIds: 'all' } });
      expect(antiga.status).toBe(400);
      expect(antiga.body.error?.code).toBe('ACCESS_SCOPE_UNKNOWN');
      const daA = await call('dono', 'POST', '/api/access/profiles', { ...caixa, name: 'FIX5 conta da A', scopes: { bankAccountIds: [BA1], costCenterIds: [centroA] } });
      expect(daA.status, JSON.stringify(daA.body)).toBe(201);
      await admin.query('DELETE FROM access_profiles WHERE id = $1', [daA.body.data.id]);
    } finally {
      await admin.query('DELETE FROM workspace_records WHERE id = $1', [recordA]);
    }
  });

  it('perfil da empresa B não aparece na A nem pode ser atribuído nela', async () => {
    const list = await call('dono', 'GET', '/api/access/profiles');
    expect(list.status).toBe(200);
    expect(list.body.data.items).toHaveLength(11); // F5-A1: os 11 perfis prontos da A (8 até a F4)
    const fromB = (await admin.query<{ id: string }>("SELECT id::text FROM access_profiles WHERE company_id = $1 AND preset_key = 'dono'", [companyB])).rows[0]!.id;
    expect((await call('dono', 'PUT', `/api/access/members/${users.operador}`, { profileId: fromB })).status).toBe(404);
  });
  // F1-FIX3 item 6: a trilha (audit_trail) é gravada na MESMA transação da mudança do perfil.
  it('FIX3: com a trilha real, o perfil e o evento ficam gravados juntos', async () => {
    const real = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const local = await buildServer(real);
    try {
      const response = await local.inject({ method: 'POST', url: '/api/access/profiles', headers: { 'x-test-actor': 'dono' }, payload: { ...caixa, name: 'Caixa FIX3 com trilha' } });
      expect(response.statusCode, response.body).toBe(201);
      const id = response.json().data.id as string;
      expect((await admin.query('SELECT 1 FROM access_profiles WHERE id = $1', [id])).rowCount).toBe(1);
      const events = await admin.query("SELECT action, record_id FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND record_id = $3", [tenantId, companyA, id]);
      expect(events.rows).toEqual([{ action: 'access.profile.create', record_id: id }]);
    } finally {
      await local.close();
    }
  });

  it('FIX3: se a trilha falhar (mesmo depois de gravar o evento), a mudança é desfeita', async () => {
    class FailingAuditRepository extends DrizzleAuditTrailRepository {
      override async insertInTransaction(transaction: DatabaseTransaction, row: AuditTrailInsertRow): Promise<void> {
        await super.insertInTransaction(transaction, row);
        throw new Error('trilha falhou depois de gravar (simulado)');
      }
    }
    const failing = new AuditTrailService({ repository: new FailingAuditRepository(database), nodeEnv: 'test' });
    const local = await buildServer(failing);
    try {
      const response = await local.inject({ method: 'POST', url: '/api/access/profiles', headers: { 'x-test-actor': 'dono' }, payload: { ...caixa, name: 'Caixa FIX3 sem trilha' } });
      expect(response.statusCode).toBe(500);
      expect((await admin.query("SELECT 1 FROM access_profiles WHERE tenant_id = $1 AND name = 'Caixa FIX3 sem trilha'", [tenantId])).rowCount).toBe(0);
      expect((await admin.query("SELECT 1 FROM audit_trail WHERE tenant_id = $1 AND summary LIKE '%Caixa FIX3 sem trilha%'", [tenantId])).rowCount).toBe(0);

      const atendente = (await admin.query<{ id: string }>("SELECT id::text FROM access_profiles WHERE company_id = $1 AND preset_key = 'vendedor'", [companyA])).rows[0]!.id;
      const before = (await admin.query<{ id: string | null }>('SELECT access_profile_id::text AS id FROM company_memberships WHERE company_id = $1 AND user_id = $2', [companyA, users.operador])).rows[0]!.id;
      const assigned = await local.inject({ method: 'PUT', url: `/api/access/members/${users.operador}`, headers: { 'x-test-actor': 'dono' }, payload: { profileId: atendente } });
      expect(assigned.statusCode).toBe(500);
      const after = (await admin.query<{ id: string | null }>('SELECT access_profile_id::text AS id FROM company_memberships WHERE company_id = $1 AND user_id = $2', [companyA, users.operador])).rows[0]!.id;
      expect(after).toBe(before);
    } finally {
      await local.close();
    }
  });
});
