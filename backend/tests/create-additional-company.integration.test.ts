import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { DrizzleAdditionalCompanyRepository } from '../api/src/companies/repositories/additional-company.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { registerCompaniesCreateRoutes } from '../api/src/plugins/companies-create.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-H1 no Postgres real (banco descartável dz23_f2_h1), como dz23_app:
 *   - o dono cria a empresa no inquilino da sessão: empresa, 11 perfis prontos, vínculo de dono com o
 *     perfil "dono", configurações, workspace, plano operacional e o evento company.create na
 *     empresa nova, tudo na mesma transação;
 *   - a mesma chave (inclusive em pedidos simultâneos) devolve a mesma empresa;
 *   - CNPJ já usado no inquilino → 409; a trilha falhou → nada fica gravado;
 *   - isolamento: no escopo da empresa nova não se lê nem se grava nada da empresa A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const owner = randomUUID();
const operator = randomUUID();
const CNPJ_A = '11.222.333/0001-81';
const CNPJ_NOVO = '98.765.432/0001-98';
const CNPJ_OUTRO = '13.579.246/0001-01';

type Actor = { id: string; tenantRole: string; companyRole: string };
const actors: Record<string, Actor> = {
  dono: { id: owner, tenantRole: 'tenant_owner', companyRole: 'company_owner' },
  operador: { id: operator, tenantRole: 'operator', companyRole: 'operator' },
};

describeWithDatabase('F2-H1: adicionar empresa no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let server: FastifyInstance;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    await cleanup();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino H1', 'active')", [tenantId, `h1-${tenantId}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa A', 'active')", [companyA, tenantId, `h1-a-${companyA}`]);
    await admin.query('INSERT INTO company_settings (id, tenant_id, company_id, cnpj, legal_name) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), tenantId, companyA, CNPJ_A, 'Empresa A Ltda']);
    await admin.query("INSERT INTO workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'contacts', $4)",
      [randomUUID(), tenantId, companyA, JSON.stringify({ name: 'Cliente da A' })]);
    for (const [key, actor] of Object.entries(actors)) {
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [actor.id, `${actor.id}@example.com`, `H1 ${key}`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), tenantId, actor.id, actor.tenantRole]);
      await admin.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')",
        [randomUUID(), tenantId, companyA, actor.id, actor.companyRole]);
    }
    server = await buildServer(new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' }));
  });

  afterAll(async () => {
    await server?.close().catch(() => undefined);
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM workspaces WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [[owner, operator]]);
  }

  async function buildServer(audit: AuditTrailService): Promise<FastifyInstance> {
    const instance = Fastify();
    instance.decorateRequest('authenticated', false);
    instance.decorateRequest('actor', undefined);
    instance.decorateRequest('membershipContext', undefined);
    instance.decorate('config', ConfigService.fromEnv(validEnv()));
    instance.addHook('onRequest', async (request) => {
      const name = request.headers['x-test-actor'];
      const actor = typeof name === 'string' ? actors[name] : undefined;
      if (!actor) return;
      request.authenticated = true;
      request.actor = { id: actor.id, role: actor.tenantRole, tenantId, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: actor.id, tenantId, companyId: companyA,
        tenantMembership: { tenantId, actorId: actor.id, role: actor.tenantRole, status: 'active' },
        companyMembership: { tenantId, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
        tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active',
        allowedCompanyIds: [companyA], roles: [actor.tenantRole, actor.companyRole],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(instance);
    await registerCompaniesCreateRoutes(instance, instance.config, { repository: new DrizzleAdditionalCompanyRepository(database), audit });
    await instance.ready();
    return instance;
  }

  async function create(target: FastifyInstance, actor: string, payload: Record<string, unknown>) {
    const response = await target.inject({ method: 'POST', url: '/api/companies/additional', headers: { 'x-test-actor': actor }, payload });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
    return { status: response.statusCode, body: response.json() as { data: any; error: { code: string } | null } };
  }

  async function companyCount(): Promise<number> {
    return Number((await admin.query<{ total: string }>('SELECT count(*) AS total FROM companies WHERE tenant_id = $1', [tenantId])).rows[0]!.total);
  }

  const nova = {
    legalName: 'Beta Serviços Ltda',
    tradeName: 'Beta Serviços',
    cnpj: CNPJ_NOVO,
    businessBranch: 'servicos',
    businessSubtype: 'assistencia_tecnica',
    idempotencyKey: 'h1-integracao-chave-0001',
  };
  let created = '';

  it('operador → 403 e nada gravado', async () => {
    const response = await create(server, 'operador', { ...nova, idempotencyKey: 'h1-operador-tenta-01' });
    expect(response.status).toBe(403);
    expect(await companyCount()).toBe(1);
  });

  it('dono cria: empresa, 11 perfis, vínculo de dono, configurações, workspace, plano e evento', async () => {
    const response = await create(server, 'dono', nova);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    created = response.body.data.companyId as string;

    const company = (await admin.query('SELECT tenant_id, name, status, type FROM companies WHERE id = $1', [created])).rows[0];
    expect(company).toEqual({ tenant_id: tenantId, name: 'Beta Serviços', status: 'active', type: 'services' });
    const presets = await admin.query<{ preset_key: string }>('SELECT preset_key FROM access_profiles WHERE company_id = $1 AND is_system ORDER BY preset_key', [created]);
    expect(presets.rows.map((row) => row.preset_key)).toEqual([...PRESET_PROFILE_KEYS].sort());
    const membership = await admin.query(
      `SELECT membership.user_id, membership.role, membership.status, profile.preset_key
         FROM company_memberships AS membership
         JOIN access_profiles AS profile ON profile.id = membership.access_profile_id
        WHERE membership.company_id = $1`, [created]);
    expect(membership.rows).toEqual([{ user_id: owner, role: 'company_owner', status: 'active', preset_key: 'dono' }]);
    const settings = (await admin.query('SELECT cnpj, legal_name, trade_name, business_branch, business_subtype, branch_source, created_by FROM company_settings WHERE company_id = $1', [created])).rows;
    expect(settings).toEqual([{
      cnpj: CNPJ_NOVO, legal_name: 'Beta Serviços Ltda', trade_name: 'Beta Serviços',
      business_branch: 'servicos', business_subtype: 'assistencia_tecnica', branch_source: 'manual', created_by: owner,
    }]);
    expect((await admin.query('SELECT 1 FROM workspaces WHERE company_id = $1', [created])).rowCount).toBe(1);
    const layout = await admin.query<{ data: { layout: { preferences: { initialOnboarding: Record<string, unknown> } } } }>(
      "SELECT data FROM workspace_records WHERE company_id = $1 AND resource = 'modules' AND data->>'recordType' = 'workspace_layout'", [created]);
    expect(layout.rows[0]?.data.layout.preferences.initialOnboarding).toMatchObject({ businessType: 'servicos', activationStatus: 'profile_complete' });
    const events = await admin.query('SELECT action, record_id, company_id FROM audit_trail WHERE tenant_id = $1 AND record_id = $2', [tenantId, created]);
    expect(events.rows).toEqual([{ action: 'company.create', record_id: created, company_id: created }]);
  });

  it('a mesma chave, inclusive em pedidos simultâneos, devolve a mesma empresa', async () => {
    const before = await companyCount();
    const results = await Promise.all([create(server, 'dono', nova), create(server, 'dono', nova), create(server, 'dono', nova)]);
    expect(results.map((result) => result.status)).toEqual([201, 201, 201]);
    expect(new Set(results.map((result) => result.body.data.companyId))).toEqual(new Set([created]));
    expect(await companyCount()).toBe(before);

    const concurrentKey = { ...nova, cnpj: CNPJ_OUTRO, idempotencyKey: 'h1-simultaneo-chave-01' };
    const parallel = await Promise.all([create(server, 'dono', concurrentKey), create(server, 'dono', concurrentKey)]);
    expect(parallel.map((result) => result.status)).toEqual([201, 201]);
    expect(parallel[0]!.body.data.companyId).toBe(parallel[1]!.body.data.companyId);
    expect(await companyCount()).toBe(before + 1);
  });

  it('CNPJ já cadastrado no inquilino → 409 COMPANY_CNPJ_DUPLICATE', async () => {
    const before = await companyCount();
    const sameAsA = await create(server, 'dono', { ...nova, cnpj: '11222333000181', idempotencyKey: 'h1-duplica-a-000001' });
    expect(sameAsA.status).toBe(409);
    expect(sameAsA.body.error?.code).toBe('COMPANY_CNPJ_DUPLICATE');
    const sameAsNew = await create(server, 'dono', { ...nova, idempotencyKey: 'h1-duplica-nova-0001' });
    expect(sameAsNew.body.error?.code).toBe('COMPANY_CNPJ_DUPLICATE');
    expect(await companyCount()).toBe(before);
  });

  it('a trilha falhou (depois de gravar o evento) → nada fica gravado', async () => {
    class FailingAuditRepository extends DrizzleAuditTrailRepository {
      override async insertInTransaction(transaction: DatabaseTransaction, row: AuditTrailInsertRow): Promise<void> {
        await super.insertInTransaction(transaction, row);
        throw new Error('trilha falhou depois de gravar (simulado)');
      }
    }
    const local = await buildServer(new AuditTrailService({ repository: new FailingAuditRepository(database), nodeEnv: 'test' }));
    try {
      const before = await companyCount();
      const response = await create(local, 'dono', { legalName: 'Gama Sem Trilha', idempotencyKey: 'h1-sem-trilha-00001' });
      expect(response.status).toBe(503);
      expect(await companyCount()).toBe(before);
      expect((await admin.query("SELECT 1 FROM access_profiles WHERE tenant_id = $1 AND company_id NOT IN (SELECT id::text FROM companies WHERE tenant_id = $1)", [tenantId])).rowCount).toBe(0);
      expect((await admin.query("SELECT 1 FROM audit_trail WHERE tenant_id = $1 AND summary LIKE '%Gama Sem Trilha%'", [tenantId])).rowCount).toBe(0);
    } finally {
      await local.close();
    }
  });

  it('isolamento: no escopo da empresa nova nada da A é lido nem gravado', async () => {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, created]);
      expect((await app.query('SELECT 1 FROM workspace_records WHERE company_id = $1', [companyA])).rowCount).toBe(0);
      expect((await app.query('SELECT 1 FROM company_settings WHERE company_id = $1', [companyA])).rowCount).toBe(0);
      expect((await app.query('SELECT 1 FROM access_profiles WHERE company_id = $1', [companyA])).rowCount).toBe(0);
      expect((await app.query('SELECT 1 FROM company_settings WHERE company_id = $1', [created])).rowCount).toBe(1);
      await app.query('SAVEPOINT tentativa');
      const write = await app.query("INSERT INTO workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'contacts', '{}'::jsonb)", [randomUUID(), tenantId, companyA])
        .then(() => 'gravou', (error: { code?: string }) => error.code);
      expect(write).toBe('42501');
    } finally {
      await app.query('ROLLBACK');
    }
  });
});
