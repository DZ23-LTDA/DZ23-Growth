import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { integrationHealthRouteAccess } from '../api/src/access-control/route-inventory/f3-saude-integracoes.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { ProviderHealthRegistry, inMemoryProviderHealthStore } from '../api/src/integrations/health/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerIntegrationHealthRoutes } from '../api/src/plugins/integration-health.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessGrant, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { ProviderHealthEntry } from '../api/src/integrations/health/index.js';
import '../api/src/plugins/auth.js';

/*
 * F3-F1: GET /api/integrations/providers (settings.view) e POST /api/integrations/providers/:id/check
 * (settings.edit, 1 por minuto por provedor e empresa) com o controle de acesso de produção e a guarda
 * em memória. A empresa da sessão é a do ator; o app nunca lê nem grava outra empresa.
 */
const TENANT = 'tenant-saude';
type Actor = { id: string; companyId: string; role?: string; preset?: PresetProfileKey; grants?: AccessGrant[] };

const ACTORS: Record<string, Actor> = {
  dono: { id: 'dono-1', companyId: 'empresa-a', role: 'owner', preset: 'dono' },
  admin: { id: 'admin-1', companyId: 'empresa-a', preset: 'administrador' },
  financeiro: { id: 'fin-1', companyId: 'empresa-a', preset: 'financeiro' },
  leitor: { id: 'leitor-1', companyId: 'empresa-a', grants: [{ resource: 'settings', actions: ['view'], ownOnly: false }] },
  donoB: { id: 'dono-b', companyId: 'empresa-b', role: 'owner', preset: 'dono' },
};

const companyRole = (actor: Actor) => (actor.role === 'owner' ? 'company_owner' : 'operator');
const tenantRole = (actor: Actor) => (actor.role === 'owner' ? 'tenant_owner' : 'operator');

const apps: FastifyInstance[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (apps.length) await apps.pop()!.close();
});

function probe(id: string, status: 'ok' | 'falha' = 'ok'): ProviderHealthEntry {
  return {
    id,
    name: `Provedor ${id}`,
    group: 'financeiro',
    mode: async () => 'simulador',
    check: vi.fn(async () => ({ status, checkedAt: new Date().toISOString(), latencyMs: 5, message: `resposta de ${id}` })),
  };
}

async function buildApp(options: { entries?: ProviderHealthEntry[]; auditFails?: boolean } = {}) {
  const access = new InMemoryAccessRepository();
  const presets = new Map<string, Record<PresetProfileKey, string>>();
  for (const actor of Object.values(ACTORS)) {
    const scope = { tenantId: TENANT, companyId: actor.companyId };
    let ids = presets.get(actor.companyId);
    if (!ids) {
      ids = access.seedPresets(scope);
      presets.set(actor.companyId, ids);
    }
    const profileId = actor.preset ? ids[actor.preset] : access.addProfile(scope, { name: `perfil-${actor.id}`, grants: actor.grants ?? [] });
    access.addMember(scope, { userId: actor.id, companyRole: companyRole(actor), tenantRole: tenantRole(actor), accessProfileId: profileId });
  }
  const events: AuditEvent[] = [];
  const audit: AuditSink = {
    record: async (_request, event) => {
      if (options.auditFails) throw new Error('trilha fora');
      events.push(event);
    },
  };
  const store = inMemoryProviderHealthStore();
  const entries = options.entries ?? [probe('pix-bcb'), probe('consulta-credito', 'falha')];
  const registry = new ProviderHealthRegistry({ entries, store });

  const app = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? ACTORS[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    const companyRoleName = companyRole(actor);
    const tenantRoleName = tenantRole(actor);
    request.actor = { id: actor.id, role: tenantRoleName, tenantId: TENANT, companyId: actor.companyId, companyIds: [actor.companyId] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id, tenantId: TENANT, companyId: actor.companyId,
      tenantMembership: { tenantId: TENANT, actorId: actor.id, role: tenantRoleName, status: 'active' },
      companyMembership: { tenantId: TENANT, companyId: actor.companyId, actorId: actor.id, role: companyRoleName, status: 'active' },
      tenantRole: tenantRoleName, companyRole: companyRoleName, status: 'active',
      allowedCompanyIds: [actor.companyId], allowedBusinessUnitIds: [], roles: [tenantRoleName, companyRoleName],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerIntegrationHealthRoutes(app, { registry, audit });
  await app.ready();
  apps.push(app);
  return { app, events, store, entries };
}

function call(app: FastifyInstance, method: 'GET' | 'POST', url: string, actor?: string) {
  return app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {} });
}

describe('F3-F1: rotas de saúde das integrações', () => {
  it('GET lista os cartões da empresa com modo e "ainda não verificado", e diz se pode verificar', async () => {
    const { app, entries } = await buildApp();
    const response = await call(app, 'GET', '/api/integrations/providers', 'dono');
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.data.canCheck).toBe(true);
    expect(body.data.items.map((item: { id: string }) => item.id)).toEqual(['pix-bcb', 'consulta-credito']);
    expect(body.data.items[0]).toMatchObject({ mode: 'simulador', health: null, lastSuccessAt: null });
    for (const entry of entries) expect(entry.check).not.toHaveBeenCalled();
  });

  it('settings.view sem edit: lê a lista, canCheck false, e o POST dá 403', async () => {
    const { app, entries } = await buildApp();
    const list = await call(app, 'GET', '/api/integrations/providers', 'leitor');
    expect(list.statusCode).toBe(200);
    expect(list.json().data.canCheck).toBe(false);
    const check = await call(app, 'POST', '/api/integrations/providers/pix-bcb/check', 'leitor');
    expect(check.statusCode).toBe(403);
    expect(entries[0]!.check).not.toHaveBeenCalled();
  });

  it('sem settings (perfil financeiro) → 403; sem sessão → 401', async () => {
    const { app } = await buildApp();
    expect((await call(app, 'GET', '/api/integrations/providers', 'financeiro')).statusCode).toBe(403);
    expect((await call(app, 'GET', '/api/integrations/providers')).statusCode).toBe(401);
    expect((await call(app, 'POST', '/api/integrations/providers/pix-bcb/check')).statusCode).toBe(401);
  });

  it('POST verifica, grava na empresa da sessão, audita e a segunda em menos de 1 min dá 429', async () => {
    const { app, events, store } = await buildApp();
    const first = await call(app, 'POST', '/api/integrations/providers/pix-bcb/check', 'admin');
    expect(first.statusCode).toBe(200);
    expect(first.json().data.health).toMatchObject({ status: 'ok', message: 'resposta de pix-bcb' });
    expect(events).toEqual([expect.objectContaining({ action: 'integration.health_checked', resource: 'integration_health', recordId: 'pix-bcb' })]);
    expect((await store.list({ tenantId: TENANT, companyId: 'empresa-a' })).map((row) => row.providerId)).toEqual(['pix-bcb']);
    expect(await store.list({ tenantId: TENANT, companyId: 'empresa-b' })).toEqual([]);

    const second = await call(app, 'POST', '/api/integrations/providers/pix-bcb/check', 'dono');
    expect(second.statusCode).toBe(429);
    expect(second.json().error.code).toBe('PROVIDER_CHECK_RATE_LIMITED');
    expect(second.headers['retry-after']).toBeDefined();

    // A empresa B não herda nem é travada pela verificação da A.
    const listB = await call(app, 'GET', '/api/integrations/providers', 'donoB');
    expect(listB.json().data.items[0].health).toBeNull();
    expect((await call(app, 'POST', '/api/integrations/providers/pix-bcb/check', 'donoB')).statusCode).toBe(200);

    const listA = await call(app, 'GET', '/api/integrations/providers', 'dono');
    expect(listA.json().data.items[0]).toMatchObject({ health: { status: 'ok' }, lastSuccessAt: expect.any(String) });
  });

  it('provedor desconhecido → 404; auditoria que falha → 503 e nada gravado', async () => {
    const { app } = await buildApp();
    const unknown = await call(app, 'POST', '/api/integrations/providers/nao-existe/check', 'dono');
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('PROVIDER_NOT_FOUND');

    const failing = await buildApp({ auditFails: true });
    const response = await call(failing.app, 'POST', '/api/integrations/providers/pix-bcb/check', 'dono');
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('AUDIT_WRITE_FAILED');
    expect(await failing.store.list({ tenantId: TENANT, companyId: 'empresa-a' })).toEqual([]);
  });

  it('o fragmento do inventário cobre as duas rotas com settings.view e settings.edit', () => {
    expect(integrationHealthRouteAccess.routes).toEqual({
      'GET /api/integrations/providers': expect.objectContaining({ kind: 'profile', checks: [['settings', 'view']], probe: 'deny' }),
      'POST /api/integrations/providers/:id/check': expect.objectContaining({ kind: 'profile', checks: [['settings', 'edit']], probe: 'deny' }),
    });
  });
});
