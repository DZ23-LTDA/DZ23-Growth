import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerAccessProfileRoutes } from '../api/src/plugins/access-profiles.js';
import { samePermissions } from '../api/src/routes/access-profiles/access-profiles.handlers.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { InMemoryAccessStore } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import '../api/src/plugins/auth.js';

/*
 * F1-C4: gestão de perfis de acesso (sem banco; o SQL real está em
 * access-profiles-endpoint.integration.test.ts). Todas as rotas exigem users.edit:
 *   - operador chamando POST /api/access/profiles → 403;
 *   - criar "Caixa da loja" com pos view/create → 201;
 *   - atribuir a um membro e o acesso efetivo dele (o mesmo do /me) refletir;
 *   - tirar o único dono → 409 LAST_OWNER;
 *   - excluir perfil pronto → 409; excluir perfil em uso → 409 PROFILE_IN_USE;
 *   - toda mudança vai para a trilha de auditoria (access.profile.* / access.member.assign).
 */
const tenant = 'tenant-c4';
const company = 'company-a';
const scope = { tenantId: tenant, companyId: company };

const actors: Record<string, { id: string; companyRole: string; tenantRole: string }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'manager' },
  admin: { id: 'user-admin', companyRole: 'company_admin', tenantRole: 'manager' },
  operador: { id: 'user-operador', companyRole: 'operator', tenantRole: 'operator' },
  donoInquilino: { id: 'user-dono-inquilino', companyRole: 'company_owner', tenantRole: 'tenant_owner' },
  // F1-FIX3 item 10: perfil PRÓPRIO com users.edit, mas sem excluir contas a pagar e só a conta ba1.
  gestor: { id: 'user-gestor', companyRole: 'operator', tenantRole: 'operator' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { auditFails?: boolean } = {}) {
  const repository = new InMemoryAccessStore();
  const presets: Record<PresetProfileKey, string> = repository.seedPresets(scope);
  repository.addMember(scope, { userId: actors.dono!.id, companyRole: 'company_owner', tenantRole: 'manager', accessProfileId: presets.dono });
  repository.addMember(scope, { userId: actors.admin!.id, companyRole: 'company_admin', tenantRole: 'manager', accessProfileId: presets.administrador });
  repository.addMember(scope, { userId: actors.operador!.id, companyRole: 'operator', tenantRole: 'operator', accessProfileId: presets.atendente });
  const gestorProfile = repository.addProfile(scope, {
    name: 'Gestor de equipe',
    grants: [
      { resource: 'users', actions: ['view', 'edit'], ownOnly: false },
      { resource: 'finance_payables', actions: ['view', 'create'], ownOnly: false },
      { resource: 'sales', actions: ['view', 'create'], ownOnly: true },
    ],
    scopes: { bankAccountIds: ['ba1'], costCenterIds: 'all' },
  });
  repository.addMember(scope, { userId: actors.gestor!.id, companyRole: 'operator', tenantRole: 'operator', accessProfileId: gestorProfile });
  // F1-FIX5 item 2.6: contas e centros de custo que existem nesta empresa.
  repository.seedScopeIds(scope, { bankAccountIds: ['ba1', 'ba2'], costCenterIds: ['cc1'] });
  const audit: AuditEvent[] = [];
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  app.decorate('access', new AccessService(repository));
  app.decorate('auditTrail', {
    record: async (_request: FastifyRequest, event: AuditEvent) => {
      if (options.auditFails) throw new Error('trilha fora do ar (simulado)');
      audit.push(event);
    },
  } as unknown as FastifyInstance['auditTrail']);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: 'manager', tenantId: tenant, companyId: company, companyIds: [company] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id, tenantId: tenant, companyId: company,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: company, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active',
      allowedCompanyIds: [company], roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  // Quem perde a sessão em cada mudança; as sessões de verdade estão em access-profile-sessions.integration.test.ts.
  const ended: string[][] = [];
  await registerAccessProfileRoutes(app, app.config, {
    store: repository,
    accounts: () => ({ changeAccess: (input) => input.change(undefined, async (userIds) => { ended.push(userIds); }) }),
  });
  await app.ready();
  return { app, repository, presets, audit, gestorProfile, ended };
}

async function call(app: FastifyInstance, actor: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: { 'x-test-actor': actor }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
  return { status: response.statusCode, body: response.json() as { data: any; error: { code: string; message: string } | null } };
}

const caixa = {
  name: 'Caixa da loja',
  grants: [{ resource: 'pos', actions: ['view', 'create'], ownOnly: false }],
  scopes: { bankAccountIds: ['ba1'], costCenterIds: 'all' },
};

describe('F1-C4: quem gerencia perfis', () => {
  it('operador (sem users.edit) chamando POST /api/access/profiles → 403 e nada gravado', async () => {
    const { app, repository } = await buildFixture();
    const before = repository.profiles.length;
    const response = await call(app, 'operador', 'POST', '/api/access/profiles', caixa);
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect(repository.profiles).toHaveLength(before);
    expect((await call(app, 'operador', 'GET', '/api/access/profiles')).status).toBe(403);
  });

  it('GET lista os 11 perfis prontos com concessões, escopos e quantos membros usam', async () => {
    const { app } = await buildFixture();
    const response = await call(app, 'admin', 'GET', '/api/access/profiles');
    expect(response.status).toBe(200);
    const items = response.body.data.items as Array<{ name: string; presetKey: string | null; isSystem: boolean; memberCount: number; grants: unknown[] }>;
    // F5-A1: os 8 da F1 mais operador de caixa, técnico e estoquista.
    expect(items.filter((item) => item.isSystem)).toHaveLength(11);
    expect(items.filter((item) => item.isSystem).map((item) => item.presetKey)).toEqual(expect.arrayContaining(['operador_caixa', 'tecnico', 'estoquista']));
    expect(items.find((item) => item.presetKey === 'dono')?.memberCount).toBe(1);
    expect(items.find((item) => item.presetKey === 'vendedor')?.memberCount).toBe(0);
  });
});

describe('F1-C4: criar, editar e excluir perfil', () => {
  it('criar "Caixa da loja" com pos view/create → 201, gravado e auditado', async () => {
    const { app, repository, audit } = await buildFixture();
    const response = await call(app, 'admin', 'POST', '/api/access/profiles', caixa);
    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ name: 'Caixa da loja', isSystem: false, presetKey: null, grants: caixa.grants, scopes: caixa.scopes });
    expect(repository.profiles.some((profile) => profile.name === 'Caixa da loja')).toBe(true);
    expect(audit).toEqual([expect.objectContaining({ action: 'access.profile.create', resource: 'access_profiles', recordId: response.body.data.id })]);
  });

  it('dados inválidos → 400 (recurso desconhecido, ação inválida, recurso repetido, nome vazio)', async () => {
    const { app } = await buildFixture();
    for (const body of [
      { ...caixa, grants: [{ resource: 'folha', actions: ['view'] }] },
      { ...caixa, grants: [{ resource: 'pos', actions: ['voar'] }] },
      { ...caixa, grants: [{ resource: 'pos', actions: ['view'] }, { resource: 'pos', actions: ['create'] }] },
      { ...caixa, name: '  ' },
    ]) {
      expect((await call(app, 'admin', 'POST', '/api/access/profiles', body)).status).toBe(400);
    }
  });

  it('nome repetido na empresa → 409 PROFILE_NAME_TAKEN', async () => {
    const { app } = await buildFixture();
    const response = await call(app, 'admin', 'POST', '/api/access/profiles', { ...caixa, name: 'Vendedor' });
    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('PROFILE_NAME_TAKEN');
  });

  it('PUT troca nome, concessões e escopos do perfil próprio, com auditoria do antes e depois', async () => {
    const { app, audit } = await buildFixture();
    const created = await call(app, 'admin', 'POST', '/api/access/profiles', caixa);
    const id = created.body.data.id as string;
    const updated = await call(app, 'admin', 'PUT', `/api/access/profiles/${id}`, {
      name: 'Caixa e estoque', grants: [...caixa.grants, { resource: 'inventory', actions: ['view'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.grants).toHaveLength(2);
    expect(updated.body.data.scopes).toEqual({ bankAccountIds: 'all', costCenterIds: 'all' });
    expect(audit.at(-1)).toMatchObject({ action: 'access.profile.update', recordId: id, before: expect.objectContaining({ name: 'Caixa da loja' }), after: expect.objectContaining({ name: 'Caixa e estoque' }) });
  });

  it('perfil pronto não muda nem sai: PUT e DELETE → 409 PROFILE_SYSTEM_IMMUTABLE', async () => {
    const { app, presets, audit } = await buildFixture();
    const put = await call(app, 'admin', 'PUT', `/api/access/profiles/${presets.vendedor}`, caixa);
    expect(put.status).toBe(409);
    expect(put.body.error?.code).toBe('PROFILE_SYSTEM_IMMUTABLE');
    const removed = await call(app, 'admin', 'DELETE', `/api/access/profiles/${presets.vendedor}`);
    expect(removed.status).toBe(409);
    expect(removed.body.error?.code).toBe('PROFILE_SYSTEM_IMMUTABLE');
    expect(audit).toEqual([]);
  });

  it('perfil em uso não sai: DELETE → 409 PROFILE_IN_USE; sem membro → 200 e auditado', async () => {
    const { app, repository, audit } = await buildFixture();
    const id = (await call(app, 'admin', 'POST', '/api/access/profiles', caixa)).body.data.id as string;
    expect((await call(app, 'admin', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: id })).status).toBe(200);
    const inUse = await call(app, 'admin', 'DELETE', `/api/access/profiles/${id}`);
    expect(inUse.status).toBe(409);
    expect(inUse.body.error?.code).toBe('PROFILE_IN_USE');
    expect(repository.profiles.some((profile) => profile.id === id)).toBe(true);
    const back = repository.profiles.find((profile) => profile.presetKey === 'atendente')!.id;
    expect((await call(app, 'admin', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: back })).status).toBe(200);
    expect((await call(app, 'admin', 'DELETE', `/api/access/profiles/${id}`)).status).toBe(200);
    expect(audit.at(-1)).toMatchObject({ action: 'access.profile.delete', recordId: id });
  });

  it('perfil inexistente (ou de outra empresa) → 404', async () => {
    const { app } = await buildFixture();
    expect((await call(app, 'admin', 'DELETE', '/api/access/profiles/00000000-0000-4000-8000-000000000999')).status).toBe(404);
  });
});

describe('F1-C4: atribuir perfil a membro', () => {
  it('atribuir "Caixa da loja" ao operador: o acesso efetivo dele passa a ser o do perfil, auditado', async () => {
    const { app, repository, audit } = await buildFixture();
    const id = (await call(app, 'admin', 'POST', '/api/access/profiles', caixa)).body.data.id as string;
    const response = await call(app, 'admin', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: id });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ userId: actors.operador!.id, profileId: id, profileName: 'Caixa da loja' });
    const effective = await new AccessService(repository).effectiveFor(tenant, company, actors.operador!.id, { activeTenantRole: null, companyRole: 'operator' });
    expect(effective).toMatchObject({ profileId: id, profileName: 'Caixa da loja', isOwner: false, grants: caixa.grants, scopes: caixa.scopes });
    expect(audit.at(-1)).toMatchObject({ action: 'access.member.assign', resource: 'company_memberships', recordId: actors.operador!.id });
  });

  it('a comparação das permissões olha todas as listas, também uma que ainda não existe', () => {
    const base = { grants: [{ resource: 'pos', actions: ['view', 'create'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: ['c1', 'c2'] } };
    const same = (change: object) => samePermissions(base as never, { ...base, ...change } as never);
    expect(same({ scopes: { costCenterIds: ['c2', 'c1'], bankAccountIds: 'all' } })).toBe(true);
    expect(same({ grants: [{ ownOnly: false, actions: ['create', 'view'], resource: 'pos' }] })).toBe(true);
    expect(same({ scopes: { ...base.scopes, bankAccountIds: ['b1'] } })).toBe(false);
    expect(same({ scopes: { ...base.scopes, warehouseIds: ['d1'] } })).toBe(false);
    expect(same({ scopes: { ...base.scopes, warehouseIds: undefined } })).toBe(true);
    expect(same({ grants: [{ ...base.grants[0], ownUnitOnly: true }] })).toBe(false);
  });

  it('só quem teve a permissão mudada perde a sessão: nome novo, mesma lista em outra ordem, repetir o perfil e excluir sem ninguém não tiram ninguém', async () => {
    const { app, ended } = await buildFixture();
    const grants = [{ resource: 'pos', actions: ['view', 'create'], ownOnly: false }, { resource: 'customers', actions: ['view'], ownOnly: false }];
    const id = (await call(app, 'admin', 'POST', '/api/access/profiles', { ...caixa, grants })).body.data.id as string;
    const assign = () => call(app, 'admin', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: id });
    const edit = (change: object) => call(app, 'admin', 'PUT', `/api/access/profiles/${id}`, { ...caixa, grants, ...change });
    const lost = async (action: () => Promise<{ status: number }>) => {
      const before = ended.length;
      expect((await action()).status).toBe(200);
      return ended.slice(before).flat();
    };
    expect(await lost(assign)).toEqual([actors.operador!.id]);
    expect(await lost(assign)).toEqual([]);
    expect(await lost(() => edit({ name: 'Outro nome' }))).toEqual([]);
    expect(await lost(() => edit({ grants: [{ ...grants[1] }, { ...grants[0], actions: ['create', 'view'] }] }))).toEqual([]);
    expect(await lost(() => edit({ grants: [grants[0]] }))).toEqual([actors.operador!.id]);
    expect(await lost(() => edit({ grants: [grants[0]], scopes: { bankAccountIds: ['ba2'], costCenterIds: 'all' } }))).toEqual([actors.operador!.id]);
    const unused = (await call(app, 'admin', 'POST', '/api/access/profiles', { ...caixa, name: 'Sem ninguém' })).body.data.id as string;
    expect(await lost(() => call(app, 'admin', 'DELETE', `/api/access/profiles/${unused}`))).toEqual([]);
  });

  it('tirar o único dono → 409 LAST_OWNER e nada muda', async () => {
    const { app, presets, repository } = await buildFixture();
    const response = await call(app, 'dono', 'PUT', `/api/access/members/${actors.dono!.id}`, { profileId: presets.administrador });
    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('LAST_OWNER');
    expect(repository.members.find((member) => member.userId === actors.dono!.id)?.accessProfileId).toBe(presets.dono);
  });

  it('com outro dono, o primeiro pode deixar de ser dono', async () => {
    const { app, presets } = await buildFixture();
    expect((await call(app, 'dono', 'PUT', `/api/access/members/${actors.admin!.id}`, { profileId: presets.dono })).status).toBe(200);
    expect((await call(app, 'dono', 'PUT', `/api/access/members/${actors.dono!.id}`, { profileId: presets.administrador })).status).toBe(200);
  });

  it('só um dono dá o perfil "Dono" ou mexe em dono: administrador → 403', async () => {
    const { app, presets } = await buildFixture();
    const promote = await call(app, 'admin', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: presets.dono });
    expect(promote.status).toBe(403);
    expect(promote.body.error?.code).toBe('ACCESS_OWNER_REQUIRED');
    const demote = await call(app, 'admin', 'PUT', `/api/access/members/${actors.dono!.id}`, { profileId: presets.atendente });
    expect(demote.status).toBe(403);
  });

  it('membro inexistente ou perfil de fora → 404', async () => {
    const { app, presets } = await buildFixture();
    expect((await call(app, 'admin', 'PUT', '/api/access/members/user-fantasma', { profileId: presets.atendente })).status).toBe(404);
    expect((await call(app, 'admin', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: '00000000-0000-4000-8000-000000000999' })).status).toBe(404);
  });
});

// F1-FIX3 item 6: a trilha é gravada na MESMA transação da mudança. Se a trilha falhar, nada muda.
describe('F1-FIX3 item 6: auditoria na mesma transação da gestão de perfis', () => {
  it('trilha falha ao criar: 500 e o perfil NÃO fica gravado', async () => {
    const { app, repository } = await buildFixture({ auditFails: true });
    const before = repository.profiles.length;
    const response = await call(app, 'admin', 'POST', '/api/access/profiles', caixa);
    expect(response.status).toBe(500);
    expect(repository.profiles).toHaveLength(before);
    expect(repository.profiles.some((profile) => profile.name === 'Caixa da loja')).toBe(false);
  });

  it('trilha falha ao editar, excluir e atribuir: nada muda', async () => {
    const { app, repository, presets } = await buildFixture();
    const failing = await buildFixture({ auditFails: true });
    const id = failing.repository.addProfile(scope, { name: 'Perfil antigo', grants: [{ resource: 'pos', actions: ['view'], ownOnly: false }] });
    const edited = await call(failing.app, 'admin', 'PUT', `/api/access/profiles/${id}`, caixa);
    expect(edited.status).toBe(500);
    expect(failing.repository.profiles.find((profile) => profile.id === id)).toMatchObject({ name: 'Perfil antigo', grants: [{ resource: 'pos', actions: ['view'], ownOnly: false }] });
    const removed = await call(failing.app, 'admin', 'DELETE', `/api/access/profiles/${id}`);
    expect(removed.status).toBe(500);
    expect(failing.repository.profiles.some((profile) => profile.id === id)).toBe(true);
    const assigned = await call(failing.app, 'admin', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: failing.presets.vendedor });
    expect(assigned.status).toBe(500);
    expect(failing.repository.members.find((member) => member.userId === actors.operador!.id)?.accessProfileId).toBe(failing.presets.atendente);
    // Controle: com a trilha no ar, a mesma atribuição passa.
    expect((await call(app, 'admin', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: presets.vendedor })).status).toBe(200);
    expect(repository.members.find((member) => member.userId === actors.operador!.id)?.accessProfileId).toBe(presets.vendedor);
  });
});

// F1-FIX3 item 10 (auditoria Codex, MÉDIO): quem tem users.edit num perfil próprio não pode criar
// um perfil com mais do que ele mesmo tem, nem trocar o próprio perfil. O dono não tem esse limite.
describe('F1-FIX3 item 10: sem escalada na gestão de perfis', () => {
  const escalada = {
    name: 'Tudo do contas a pagar',
    grants: [{ resource: 'finance_payables', actions: ['view', 'create', 'delete'], ownOnly: false }],
    scopes: { bankAccountIds: ['ba1'], costCenterIds: 'all' },
  };

  it('perfil próprio com users.edit tentando dar finance_payables.delete → 403 ACCESS_GRANT_EXCEEDS_OWN, nada gravado', async () => {
    const { app, repository } = await buildFixture();
    const before = repository.profiles.length;
    const response = await call(app, 'gestor', 'POST', '/api/access/profiles', escalada);
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_GRANT_EXCEEDS_OWN');
    expect(repository.profiles).toHaveLength(before);
  });

  it('o mesmo gestor não troca o próprio perfil: 403 ACCESS_SELF_ASSIGNMENT (nem para um perfil pronto maior)', async () => {
    const { app, repository, presets, gestorProfile } = await buildFixture();
    for (const profileId of [presets.administrador, presets.financeiro]) {
      const response = await call(app, 'gestor', 'PUT', `/api/access/members/${actors.gestor!.id}`, { profileId });
      expect(response.status).toBe(403);
      expect(response.body.error?.code).toBe('ACCESS_SELF_ASSIGNMENT');
    }
    expect(repository.members.find((member) => member.userId === actors.gestor!.id)?.accessProfileId).toBe(gestorProfile);
  });

  it('editar o próprio perfil para ganhar mais também é recusado (403 ACCESS_GRANT_EXCEEDS_OWN)', async () => {
    const { app, repository, gestorProfile } = await buildFixture();
    const response = await call(app, 'gestor', 'PUT', `/api/access/profiles/${gestorProfile}`, {
      name: 'Gestor de equipe',
      grants: [{ resource: 'users', actions: ['view', 'edit'] }, { resource: 'finance_payables', actions: ['view', 'create', 'delete'] }],
      scopes: { bankAccountIds: ['ba1'], costCenterIds: 'all' },
    });
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_GRANT_EXCEEDS_OWN');
    expect(repository.profiles.find((profile) => profile.id === gestorProfile)?.grants.find((grant) => grant.resource === 'finance_payables')?.actions).toEqual(['view', 'create']);
  });

  it('flags e escopos também contam: tirar o "só os seus" ou ampliar a conta bancária → 403', async () => {
    const { app } = await buildFixture();
    for (const body of [
      { name: 'Vendas de todos', grants: [{ resource: 'sales', actions: ['view'], ownOnly: false }], scopes: { bankAccountIds: ['ba1'], costCenterIds: 'all' } },
      { name: 'Conta 2', grants: [{ resource: 'finance_payables', actions: ['view'] }], scopes: { bankAccountIds: ['ba2'], costCenterIds: 'all' } },
      { name: 'Todas as contas', grants: [{ resource: 'finance_payables', actions: ['view'] }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } },
    ]) {
      const response = await call(app, 'gestor', 'POST', '/api/access/profiles', body);
      expect(response.status, body.name).toBe(403);
      expect(response.body.error?.code, body.name).toBe('ACCESS_GRANT_EXCEEDS_OWN');
    }
  });

  it('dentro do que ele tem, o gestor cria e atribui a OUTRO membro normalmente', async () => {
    const { app } = await buildFixture();
    const created = await call(app, 'gestor', 'POST', '/api/access/profiles', {
      name: 'Pagar sem excluir', grants: [{ resource: 'finance_payables', actions: ['view'] }, { resource: 'sales', actions: ['view'], ownOnly: true }],
      scopes: { bankAccountIds: ['ba1'], costCenterIds: 'all' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await call(app, 'gestor', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: created.body.data.id })).status).toBe(200);
  });

  it('o dono pode: cria o perfil com finance_payables.delete e dá a ele mesmo quando há outro dono', async () => {
    const { app, presets } = await buildFixture();
    const created = await call(app, 'dono', 'POST', '/api/access/profiles', { ...escalada, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await call(app, 'dono', 'PUT', `/api/access/members/${actors.admin!.id}`, { profileId: presets.dono })).status).toBe(200);
    const self = await call(app, 'dono', 'PUT', `/api/access/members/${actors.dono!.id}`, { profileId: created.body.data.id });
    expect(self.status, JSON.stringify(self.body)).toBe(200);
  });
});

// F1-FIX4 item 2: atribuir um perfil (pronto ou próprio) com mais do que quem atribui tem também é
// escalada: dois gestores combinados conseguiriam subir o acesso um do outro. Só o dono atribui
// perfil que passa do acesso efetivo dele; os outros recebem 403 ACCESS_GRANT_EXCEEDS_OWN.
describe('F1-FIX4 item 2: atribuir perfil maior que o próprio', () => {
  it('gestor não dá "Administrador" a outro membro: 403 ACCESS_GRANT_EXCEEDS_OWN e nada muda', async () => {
    const { app, repository, presets, audit } = await buildFixture();
    const response = await call(app, 'gestor', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: presets.administrador });
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_GRANT_EXCEEDS_OWN');
    expect(repository.members.find((member) => member.userId === actors.operador!.id)?.accessProfileId).toBe(presets.atendente);
    expect(audit.some((event) => event.action === 'access.member.assign')).toBe(false);
  });

  it('perfil PRÓPRIO maior (criado pelo dono) também é recusado ao gestor', async () => {
    const { app, repository, presets } = await buildFixture();
    const created = await call(app, 'dono', 'POST', '/api/access/profiles', {
      name: 'Pagar e excluir', grants: [{ resource: 'finance_payables', actions: ['view', 'create', 'delete'] }],
      scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    });
    expect(created.status).toBe(201);
    const response = await call(app, 'gestor', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: created.body.data.id });
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_GRANT_EXCEEDS_OWN');
    expect(repository.members.find((member) => member.userId === actors.operador!.id)?.accessProfileId).toBe(presets.atendente);
  });

  it('o dono dá "Administrador" a outro membro normalmente', async () => {
    const { app, repository, presets, audit } = await buildFixture();
    const response = await call(app, 'dono', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: presets.administrador });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(repository.members.find((member) => member.userId === actors.operador!.id)?.accessProfileId).toBe(presets.administrador);
    expect(audit.at(-1)).toMatchObject({ action: 'access.member.assign', recordId: actors.operador!.id });
  });

  it('quem não é dono e pede o perfil "Dono" continua recebendo ACCESS_OWNER_REQUIRED', async () => {
    const { app, presets } = await buildFixture();
    const response = await call(app, 'gestor', 'PUT', `/api/access/members/${actors.operador!.id}`, { profileId: presets.dono });
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_OWNER_REQUIRED');
  });
});

describe('F1-FIX5: contagem de membros e escopos da empresa', () => {
  it('item 2.4: memberCount conta só vínculos ativos', async () => {
    const { app, repository, presets } = await buildFixture();
    repository.addMember(scope, { userId: 'user-suspenso', companyRole: 'sales', status: 'suspended', accessProfileId: presets.vendedor });
    repository.addMember(scope, { userId: 'user-ativo', companyRole: 'sales', accessProfileId: presets.vendedor });
    const items = (await call(app, 'dono', 'GET', '/api/access/profiles')).body.data.items as Array<{ presetKey: string | null; memberCount: number }>;
    expect(items.find((item) => item.presetKey === 'vendedor')?.memberCount).toBe(1);
  });

  it('item 2.6: conta bancária ou centro de custo que não é da empresa → 400 e nada gravado', async () => {
    const { app, repository } = await buildFixture();
    const before = repository.profiles.length;
    const outraConta = await call(app, 'dono', 'POST', '/api/access/profiles', { ...caixa, name: 'Conta alheia', scopes: { bankAccountIds: ['ba1', 'conta-de-outra-empresa'], costCenterIds: 'all' } });
    expect(outraConta.status).toBe(400);
    expect(outraConta.body.error?.code).toBe('ACCESS_SCOPE_UNKNOWN');
    expect(outraConta.body.error?.message).toMatch(/não é desta empresa/u);
    const outroCentro = await call(app, 'dono', 'POST', '/api/access/profiles', { ...caixa, name: 'Centro alheio', scopes: { bankAccountIds: 'all', costCenterIds: ['cc-x'] } });
    expect(outroCentro.status).toBe(400);
    expect(repository.profiles).toHaveLength(before);

    const ok = await call(app, 'dono', 'POST', '/api/access/profiles', { ...caixa, name: 'Conta certa', scopes: { bankAccountIds: ['ba2'], costCenterIds: ['cc1'] } });
    expect(ok.status).toBe(201);
    const editado = await call(app, 'dono', 'PUT', `/api/access/profiles/${ok.body.data.id}`, { ...caixa, name: 'Conta certa', scopes: { bankAccountIds: ['ba-nao-existe'], costCenterIds: 'all' } });
    expect(editado.status).toBe(400);
    expect(editado.body.error?.code).toBe('ACCESS_SCOPE_UNKNOWN');
  });
});
