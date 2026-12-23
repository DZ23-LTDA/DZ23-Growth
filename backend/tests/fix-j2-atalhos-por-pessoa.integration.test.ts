import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../api/src/operational-intelligence/operational-intelligence.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import {
  handleCreateWorkspaceRecord, handleGetWorkspaceLayout, handleSaveWorkspaceFavorites, handleSaveWorkspacePreferences, handleSaveWorkspaceRecents,
} from '../api/src/routes/workspace-records/index.js';
import { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';
import '../api/src/plugins/auth.js';
import '../api/src/plugins/access-profiles.js';

/*
 * FIX-J2 (J2-D3 e J2-D10) no Postgres real, como dz23_app: favoritos, recentes e preferências por PESSOA dentro da empresa. Duas pessoas
 * (dona e leitora), dois perfis, duas empresas, com o registro antigo (um por empresa) já gravado. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const DONO: EffectiveAccess = { profileId: 'dono', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const ROLES = { dona: 'company_owner', leitora: 'viewer' } as const;
type Person = keyof typeof ROLES;
type Layout = { favorites: Array<{ path: string }>; recents: Array<{ path: string }>; preferences: Record<string, unknown> };

const atalho = (path: string) => ({ id: path, kind: 'page', label: `Tela ${path} SINTETICO`, path });
const paths = (items: Array<{ path: string }>) => items.map((item) => item.path);

describeWithDatabase('FIX-J2: atalhos por pessoa (PostgreSQL)', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const ids = { dona: randomUUID(), leitora: randomUUID() };
  let database: DatabaseService;
  let repository: WorkspaceRecordsRepository;
  let server: FastifyInstance;
  let A: EstoqueScope;
  let B: EstoqueScope;

  async function call(person: Person, company: EstoqueScope, method: 'GET' | 'PUT' | 'POST', url: string, payload?: unknown) {
    const response = await server.inject({ method, url, headers: { 'x-person': person, 'x-company': company.companyId }, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: response.statusCode, layout: (response.json() as { data: Layout }).data };
  }
  const menu = async (person: Person, company: EstoqueScope) => (await call(person, company, 'GET', '/api/workspace')).layout;

  async function rows(company: EstoqueScope, type: string) {
    await adminCompanyScope(admin, company);
    return (await admin.query<{ data: Record<string, unknown>; created_by: string }>(
      "SELECT data, created_by FROM public.workspace_records WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL AND data->>'recordType' = $3", [company.tenantId, company.companyId, type],
    )).rows;
  }

  async function legacy(company: EstoqueScope, createdBy: string, updatedBy: string) {
    await adminCompanyScope(admin, company);
    await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'modules', $4::jsonb, $5, $6)", [
      randomUUID(), company.tenantId, company.companyId,
      JSON.stringify({ recordType: 'workspace_layout', layout: { favorites: ['vendas', atalho('/dashboard/vendas')], recents: [atalho('/dashboard/relatorios')], preferences: { recentsLimit: 5, initialOnboarding: { skill: 'Loja SINTETICO' } } } }),
      createdBy, updatedBy,
    ]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '30000' })));
    repository = new WorkspaceRecordsRepository(database);
    [A, B] = (await createTenantWithCompanies(admin, 'fix-j2', 2)).scopes as [EstoqueScope, EstoqueScope];
    // Perfis reais do banco: a dona com o de dono; a leitora com o de vendedor (que grava tarefas) e o papel de leitora: a recusa vem do papel.
    for (const company of [A, B]) {
      await adminCompanyScope(admin, company);
      await admin.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [company.tenantId, company.companyId]);
    }
    for (const person of ['dona', 'leitora'] as const) {
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [ids[person], `${ids[person]}@example.com`, `Pessoa ${person} SINTETICO`]);
      await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), A.tenantId, ids[person], person === 'dona' ? 'operator' : 'viewer']);
      for (const company of [A, B]) {
        await adminCompanyScope(admin, company);
        const { rows: [profile] } = await admin.query<{ id: string }>(
          'SELECT id::text AS id FROM public.access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [company.tenantId, company.companyId, person === 'dona' ? 'dono' : 'vendedor']);
        await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
          [randomUUID(), company.tenantId, company.companyId, ids[person], ROLES[person], profile!.id]);
      }
    }
    await legacy(A, ids.dona, ids.dona);
    await legacy(B, ids.dona, ids.leitora);

    server = Fastify();
    server.decorateRequest('authenticated', false);
    server.decorateRequest('actor', undefined);
    server.decorateRequest('membershipContext', undefined);
    server.decorate('workspaceRecords', repository);
    server.decorate('access', new AccessService(new DatabaseAccessRepository(database)));
    server.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined } as Partial<FastifyInstance['workspaceModuleAccess']> as FastifyInstance['workspaceModuleAccess']);
    server.decorate('automation', { executeEvent: async () => undefined } as Partial<FastifyInstance['automation']> as FastifyInstance['automation']);
    server.addHook('onRequest', async (request) => {
      const person = request.headers['x-person'] as Person;
      const companyId = String(request.headers['x-company']);
      const { tenantId } = A;
      const role = person === 'dona' ? 'operator' : 'viewer';
      request.authenticated = true;
      request.actor = { id: ids[person], role, tenantId, companyId, companyIds: [companyId] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: ids[person], tenantId, companyId, tenantRole: role, companyRole: ROLES[person], status: 'active', roles: [role, ROLES[person]], allowedCompanyIds: [companyId], allowedBusinessUnitIds: [],
        tenantMembership: { tenantId, actorId: ids[person], role, status: 'active' }, companyMembership: { tenantId, companyId, actorId: ids[person], role: ROLES[person], status: 'active' },
      } as Partial<FastifyRequest['membershipContext']> as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(server);
    server.get('/api/workspace', async (request) => handleGetWorkspaceLayout(request, server));
    server.put('/api/workspace/favorites', async (request) => handleSaveWorkspaceFavorites(request, server));
    server.put('/api/workspace/recents', async (request) => handleSaveWorkspaceRecents(request, server));
    server.put('/api/workspace/preferences', async (request) => handleSaveWorkspacePreferences(request, server));
    server.post('/api/tasks', async (request) => handleCreateWorkspaceRecord(request, server, 'tasks'));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (A) {
      for (const company of [A, B]) {
        await adminCompanyScope(admin, company);
        await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1 AND company_id = $2', [company.tenantId, company.companyId]);
        await admin.query('DELETE FROM public.workspace_activity_events WHERE tenant_id = $1 AND company_id = $2', [company.tenantId, company.companyId]).catch(() => undefined);
      }
      for (const table of ['company_memberships', 'tenant_memberships', 'access_profiles', 'companies']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [A.tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.users WHERE id::text = ANY($1::text[])', [Object.values(ids)]).catch(() => undefined);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [A.tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('registro antigo: a dona mantém o que era comprovadamente dela; a leitora não herda nada; na dúvida, ninguém herda', async () => {
    const dona = await menu('dona', A);
    expect([paths(dona.favorites), dona.recents, dona.preferences.recentsLimit]).toEqual([['/dashboard/vendas'], [], 5]);
    const leitora = await menu('leitora', A);
    expect([leitora.favorites, leitora.recents, leitora.preferences.recentsLimit]).toEqual([[], [], 8]);
    for (const person of ['dona', 'leitora'] as const) {
      const other = await menu(person, B);
      expect([other.favorites, other.recents]).toEqual([[], []]);
      expect(other.preferences.initialOnboarding).toEqual({ skill: 'Loja SINTETICO' });
    }
  });

  it('cada pessoa guarda os seus, em cada empresa; nenhuma vê nem apaga os da outra', async () => {
    expect((await call('dona', A, 'PUT', '/api/workspace/recents', [atalho('/dashboard/relatorios')])).status).toBe(200);
    expect((await call('leitora', A, 'PUT', '/api/workspace/recents', [atalho('/dashboard/agenda')])).status).toBe(200);
    expect((await call('leitora', A, 'PUT', '/api/workspace/favorites', [atalho('/dashboard/tarefas')])).status).toBe(200);
    expect((await call('leitora', B, 'PUT', '/api/workspace/recents', [atalho('/dashboard')])).status).toBe(200);

    const [donaA, leitoraA, donaB, leitoraB] = [await menu('dona', A), await menu('leitora', A), await menu('dona', B), await menu('leitora', B)];
    expect([paths(donaA.recents), paths(donaA.favorites)]).toEqual([['/dashboard/relatorios'], ['/dashboard/vendas']]);
    expect([paths(leitoraA.recents), paths(leitoraA.favorites)]).toEqual([['/dashboard/agenda'], ['/dashboard/tarefas']]);
    expect([paths(donaB.recents), paths(leitoraB.recents), leitoraB.favorites]).toEqual([[], ['/dashboard'], []]);
  });

  it('a leitora não ganha outra escrita: registro da empresa 403 e cadastro inicial intacto; a dona muda o cadastro inicial', async () => {
    // A mesma rota aceita a dona: a recusa é da pessoa, não do teste.
    expect((await call('dona', A, 'POST', '/api/tasks', { title: 'Tarefa SINTETICO' })).status).toBe(200);
    expect((await call('leitora', A, 'POST', '/api/tasks', { title: 'Tarefa SINTETICO' })).status).toBe(403);
    const tried = await call('leitora', A, 'PUT', '/api/workspace/preferences', { recentsLimit: 3, initialOnboarding: { skill: 'Trocado' } });
    expect(tried).toMatchObject({ status: 200, layout: { preferences: { recentsLimit: 3, initialOnboarding: { skill: 'Loja SINTETICO' } } } });
    expect(JSON.stringify(await rows(A, 'workspace_layout_pessoa'))).not.toContain('Trocado');

    await call('dona', A, 'PUT', '/api/workspace/preferences', { initialOnboarding: { skill: 'Oficina SINTETICO' } });
    expect((await menu('leitora', A)).preferences).toMatchObject({ recentsLimit: 3, initialOnboarding: { skill: 'Oficina SINTETICO' } });
    expect((await menu('dona', B)).preferences.initialOnboarding).toEqual({ skill: 'Loja SINTETICO' });
  });

  it('gravações ao mesmo tempo não criam registro repetido', async () => {
    const saved = await Promise.all(Array.from({ length: 8 }, (_, index) => call('dona', B, 'PUT', '/api/workspace/recents', [atalho(`/dashboard/${index}`)])));
    expect(saved.every((item) => item.status === 200)).toBe(true);
    const mine = (await rows(B, 'workspace_layout_pessoa')).filter((row) => row.data.userId === ids.dona);
    expect(mine).toHaveLength(1);
    expect(await rows(B, 'workspace_layout')).toHaveLength(1);
  });

  it('registro criado por outra pessoa em nome da leitora não vale para ela', async () => {
    await repository.create({ ...A, resource: 'modules', actorId: ids.dona, data: { recordType: 'workspace_layout_pessoa', userId: ids.leitora, layout: { favorites: [atalho('/dashboard/plantado')], recents: [], preferences: {} } } });
    expect(paths((await menu('leitora', A)).favorites)).toEqual(['/dashboard/tarefas']);
  });

  it('as listas de registros e a linha do tempo da empresa não mostram o menu das pessoas', async () => {
    const listed = await repository.list({ ...A, resource: 'modules', page: 1, pageSize: 100 });
    expect(listed.items.map((item) => item.recordType)).toEqual(['workspace_layout']);
    expect(listed.total).toBe(1);
    const events = await new OperationalIntelligenceService(database).timeline(A, 100, { resource: 'modules' }, operationalVisibilityFor(ids.dona, DONO));
    const personal = await admin.query<{ id: string }>("SELECT id::text AS id FROM public.workspace_records WHERE tenant_id = $1 AND data->>'recordType' = 'workspace_layout_pessoa'", [A.tenantId]);
    expect(events.length).toBeGreaterThan(0);
    for (const { id } of personal.rows) expect(JSON.stringify(events)).not.toContain(id);
  });
});