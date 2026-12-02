import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { F2_MOVED_RESOURCE_DESTINATIONS, F2_MOVED_WORKSPACE_RESOURCES } from '../api/src/workspace-records/moved-resources.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { HttpMethod } from './helpers/access-members.js';

/*
 * F2-I3: os 7 recursos que viraram domínio próprio na F2 saíram de `workspace_records`. Toda rota
 * antiga — as genéricas `/api/<recurso>` e `/api/<recurso>/:id` (inclusive as de `pos-*`, que não
 * tinham rota genérica e agora respondem em vez de 404) e as do PDV avançado que gravavam regra e
 * pagamento de comissão antigos — responde `410 RESOURCE_MOVED` com `details.movedTo`:
 *   - para TODO perfil, inclusive o dono e o perfil vazio (não é decisão de acesso: o recurso acabou);
 *   - antes de ler o corpo (corpo inválido ou enorme não muda a resposta) e sem tocar o repositório;
 *   - sem devolver dado nenhum.
 * O banco também recusa gravação (gatilho da migração 20261202002600; integração em
 * f2-corte-recursos-legados.integration.test.ts).
 */
const ID = '44444444-4444-4444-8444-444444444444';

function routesOf(resource: string): Array<{ method: HttpMethod; url: string }> {
  return [
    { method: 'GET', url: `/api/${resource}` },
    { method: 'GET', url: `/api/${resource}/${ID}` },
    { method: 'POST', url: `/api/${resource}` },
    { method: 'PATCH', url: `/api/${resource}/${ID}` },
    { method: 'DELETE', url: `/api/${resource}/${ID}` },
  ];
}

const POS_ADVANCED_MOVED: Array<{ method: HttpMethod; url: string; movedTo: string }> = [
  { method: 'POST', url: '/api/pos/advanced/commission-rules', movedTo: '/api/commission-rules' },
  { method: 'DELETE', url: `/api/pos/advanced/commission-rules/${ID}`, movedTo: '/api/commission-rules' },
  { method: 'POST', url: `/api/pos/advanced/commissions/${ID}/pay`, movedTo: '/api/commissions' },
];

describe('F2-I3: recursos antigos respondem 410 RESOURCE_MOVED', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  const repositoryCalls: string[] = [];

  beforeAll(async () => {
    context = await buildTestApp({}, {
      billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      ...accessTestMemberData(),
    });
    for (const method of ['get', 'list', 'listAll', 'create', 'update', 'delete'] as const) {
      const target = context.app.workspaceRecords as unknown as Record<string, (...args: unknown[]) => unknown>;
      if (typeof target[method] !== 'function') continue;
      vi.spyOn(target, method).mockImplementation(async () => {
        repositoryCalls.push(method);
        throw new Error('o recurso movido não pode chegar ao repositório');
      });
    }
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await context.close();
  });

  it('a lista de destinos cobre os 7 recursos movidos', () => {
    expect(Object.keys(F2_MOVED_RESOURCE_DESTINATIONS).sort()).toEqual([...F2_MOVED_WORKSPACE_RESOURCES].sort());
  });

  it.each(F2_MOVED_WORKSPACE_RESOURCES)('/api/%s: 410 com movedTo para todo perfil (inclusive o dono), sem corpo nem dado', async (resource) => {
    for (const actor of ACCESS_TEST_MEMBER_IDS) {
      for (const route of routesOf(resource)) {
        const withBody = route.method === 'POST' || route.method === 'PATCH';
        const response = await sendAs(context.app, actor, { ...route, ...(withBody ? { payload: { naoExiste: true, name: 'x'.repeat(5000) } } : {}) });
        const label = `${actor} ${route.method} ${route.url}`;
        // `/api/products` mantém a política de rota por unidade (RBAC workspace:data:* no onRequest,
        // como sempre): papel sem escrita leva o 403 do RBAC antes; ninguém recebe dado.
        if (resource === 'products' && response.statusCode === 403 && actor !== 'dono-1') {
          expect(response.json(), label).toMatchObject({ success: false, data: null, error: { code: 'AUTH_PERMISSION_DENIED' } });
          continue;
        }
        expect(response.statusCode, `${label} → ${response.body}`).toBe(410);
        const body = response.json() as { success: boolean; data: unknown; error: { code: string; message: string; details: Record<string, unknown> } };
        expect(body.success, label).toBe(false);
        expect(body.data, label).toBeNull();
        expect(body.error, label).toMatchObject({ code: 'RESOURCE_MOVED', details: { resource, movedTo: F2_MOVED_RESOURCE_DESTINATIONS[resource] } });
        expect(body.error.message, label).toContain(F2_MOVED_RESOURCE_DESTINATIONS[resource]);
      }
    }
    expect(repositoryCalls).toEqual([]);
  });

  it('perfil vazio também recebe 410 (não é decisão de acesso)', async () => {
    const forRequest = vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(EMPTY_ACCESS);
    try {
      for (const resource of F2_MOVED_WORKSPACE_RESOURCES) {
        for (const route of routesOf(resource)) {
          const response = await sendAs(context.app, 'admin-1', { ...route, ...(route.method === 'POST' || route.method === 'PATCH' ? { payload: {} } : {}) });
          expect(response.statusCode, `${route.method} ${route.url}`).toBe(410);
        }
      }
    } finally {
      forRequest.mockRestore();
    }
    expect(repositoryCalls).toEqual([]);
  });

  it('PDV avançado: regra de comissão antiga e pagamento de comissão antiga respondem 410 (o motor da C6 é o único)', async () => {
    for (const actor of ['dono-1', 'admin-1', 'vendedor-1'] as const) {
      for (const route of POS_ADVANCED_MOVED) {
        const response = await sendAs(context.app, actor, { method: route.method, url: route.url, ...(route.method === 'POST' ? { payload: { vendor: 'Lucas', percent: 10, scope: 'geral' } } : {}) });
        const label = `${actor} ${route.method} ${route.url}`;
        expect(response.statusCode, `${label} → ${response.body}`).toBe(410);
        expect(response.json(), label).toMatchObject({ success: false, data: null, error: { code: 'RESOURCE_MOVED', details: { movedTo: route.movedTo } } });
      }
    }
    expect(repositoryCalls).toEqual([]);
  });

  it('sem sessão continua 401 (o 410 é só para quem está autenticado)', async () => {
    const response = await context.app.inject({ method: 'GET', url: '/api/contacts' });
    expect(response.statusCode).toBe(401);
  });

  it('GET /api/pos/advanced não lê mais regra nem comissão antigas (listas vazias; o motor da C6 tem as suas)', async () => {
    repositoryCalls.length = 0;
    const listAll = context.app.workspaceRecords.listAll as unknown as { mock: { calls: Array<[{ resource: string }]> } };
    listAll.mock.calls.length = 0;
    await sendAs(context.app, 'dono-1', { method: 'GET', url: '/api/pos/advanced' });
    const resources = listAll.mock.calls.map(([input]) => input.resource);
    expect(resources).not.toContain('pos-commission-rules');
    expect(resources).not.toContain('pos-commissions');
    expect(resources).not.toContain('pos-quotes');
  });
});
