import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { LEGACY_FINANCE_RESOURCES } from '../api/src/finance/legacy/legacy-finance-resources.js';
import { F3_MOVED_RESOURCE_DESTINATIONS, ResourceMovedError, assertWorkspaceResourceNotMoved } from '../api/src/workspace-records/moved-resources.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, accessTestToken, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { HttpMethod } from './helpers/access-members.js';

/*
 * F3-C5: o financeiro ANTIGO de `workspace_records` acabou. Toda rota antiga — `/api/finance` (sem
 * subcaminho novo), `/api/finance/:id`, `/api/finance-categories[/:id]` e `/api/finance-cost-centers[/:id]` —
 * responde `410 RESOURCE_MOVED` com `details.movedTo`:
 *   - para TODO perfil, inclusive o dono e o perfil vazio (não é decisão de acesso: o recurso acabou);
 *   - ANTES de ler o corpo (corpo inválido, que não é JSON ou enorme não muda a resposta) e sem tocar o repositório;
 *   - sem devolver dado nenhum.
 * As rotas NOVAS do financeiro (`/api/finance/titles`, `/api/finance/categories`, `/api/finance/bank-accounts`…)
 * não mudam: nenhuma delas responde 410. O banco também recusa gravação (gatilho da migração
 * 20261203001900; integração em f3-corte-financeiro-legado.integration.test.ts).
 */
const ID = '44444444-4444-4444-8444-444444444444';

const EXPECTED_DESTINATIONS = {
  finance: '/api/finance/titles',
  'finance-categories': '/api/finance/categories',
  'finance-cost-centers': '/api/finance/cost-centers',
} as const;

function routesOf(resource: string): Array<{ method: HttpMethod; url: string }> {
  return [
    { method: 'GET', url: `/api/${resource}` },
    { method: 'GET', url: `/api/${resource}/${ID}` },
    { method: 'POST', url: `/api/${resource}` },
    { method: 'PATCH', url: `/api/${resource}/${ID}` },
    { method: 'DELETE', url: `/api/${resource}/${ID}` },
  ];
}

type ErrorBody = { success: boolean; data: unknown; error: { code: string; message: string; details: Record<string, unknown> } };

describe('F3-C5: o financeiro antigo responde 410 RESOURCE_MOVED', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  const repositoryCalls: string[] = [];

  beforeAll(async () => {
    context = await buildTestApp({}, {
      billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      ...accessTestMemberData(),
    });
    await context.app.ready();
    for (const method of ['get', 'list', 'listAll', 'create', 'update', 'delete'] as const) {
      const target = context.app.workspaceRecords as unknown as Record<string, (...args: unknown[]) => unknown>;
      if (typeof target[method] !== 'function') continue;
      vi.spyOn(target, method).mockImplementation(async (...args: unknown[]) => {
        const input = args[0] as { resource?: string } | undefined;
        repositoryCalls.push(`${method}:${input?.resource ?? '?'}`);
        throw new Error('o recurso movido não pode chegar ao repositório');
      });
    }
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await context.close();
  });

  async function sendRaw(route: { method: HttpMethod; url: string }, payload: string, contentType: string) {
    return context.app.inject({
      method: route.method, url: route.url, payload,
      headers: { authorization: `Bearer ${await accessTestToken('dono-1')}`, 'content-type': contentType },
    });
  }

  const legacyCalls = () => repositoryCalls.filter((call) => (LEGACY_FINANCE_RESOURCES as readonly string[]).some((resource) => call.endsWith(`:${resource}`)));

  it('cada recurso antigo tem destino no financeiro novo', () => {
    expect(F3_MOVED_RESOURCE_DESTINATIONS).toEqual(EXPECTED_DESTINATIONS);
    expect(Object.keys(F3_MOVED_RESOURCE_DESTINATIONS).sort()).toEqual([...LEGACY_FINANCE_RESOURCES].sort());
  });

  it.each(LEGACY_FINANCE_RESOURCES)('/api/%s: 410 com movedTo para todo perfil (inclusive o dono), sem corpo nem dado', async (resource) => {
    for (const actor of ACCESS_TEST_MEMBER_IDS) {
      for (const route of routesOf(resource)) {
        const withBody = route.method === 'POST' || route.method === 'PATCH';
        const response = await sendAs(context.app, actor, { ...route, ...(withBody ? { payload: { naoExiste: true, direction: 'receber', amountCents: 100, name: 'x'.repeat(5000) } } : {}) });
        const label = `${actor} ${route.method} ${route.url}`;
        expect(response.statusCode, `${label} → ${response.body}`).toBe(410);
        const body = response.json() as ErrorBody;
        expect(body.success, label).toBe(false);
        expect(body.data, label).toBeNull();
        expect(body.error, label).toMatchObject({ code: 'RESOURCE_MOVED', details: { resource, movedTo: EXPECTED_DESTINATIONS[resource] } });
        expect(body.error.message, label).toContain(EXPECTED_DESTINATIONS[resource]);
      }
    }
    expect(legacyCalls()).toEqual([]);
  });

  it('o 410 vem antes de ler o corpo: corpo que não é JSON (ou com tipo estranho) não vira 400 nem 415', async () => {
    for (const resource of LEGACY_FINANCE_RESOURCES) {
      for (const route of routesOf(resource).filter((item) => item.method === 'POST' || item.method === 'PATCH')) {
        const broken = await sendRaw(route, '{"isto não é json', 'application/json');
        expect(broken.statusCode, `${route.method} ${route.url} → ${broken.body}`).toBe(410);
        const odd = await sendRaw(route, 'texto solto', 'application/x-tipo-desconhecido');
        expect(odd.statusCode, `${route.method} ${route.url} (tipo estranho) → ${odd.body}`).toBe(410);
        expect((odd.json() as ErrorBody).error.code).toBe('RESOURCE_MOVED');
      }
    }
    expect(legacyCalls()).toEqual([]);
  });

  it('perfil vazio também recebe 410 (não é decisão de acesso)', async () => {
    const forRequest = vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(EMPTY_ACCESS);
    try {
      for (const resource of LEGACY_FINANCE_RESOURCES) {
        for (const route of routesOf(resource)) {
          const response = await sendAs(context.app, 'admin-1', { ...route, ...(route.method === 'POST' || route.method === 'PATCH' ? { payload: {} } : {}) });
          expect(response.statusCode, `${route.method} ${route.url}`).toBe(410);
        }
      }
    } finally {
      forRequest.mockRestore();
    }
    expect(legacyCalls()).toEqual([]);
  });

  it('sem sessão continua 401 (o 410 é só para quem está autenticado)', async () => {
    for (const resource of LEGACY_FINANCE_RESOURCES) {
      const response = await context.app.inject({ method: 'GET', url: `/api/${resource}` });
      expect(response.statusCode, resource).toBe(401);
    }
  });

  it('subcaminho que não existe no financeiro novo cai na rota antiga /api/finance/:id e recebe 410', async () => {
    for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
      const response = await sendAs(context.app, 'dono-1', { method, url: '/api/finance/nao-existe', ...(method === 'PATCH' ? { payload: {} } : {}) });
      expect(response.statusCode, `${method} /api/finance/nao-existe`).toBe(410);
      expect((response.json() as ErrorBody).error.details).toMatchObject({ movedTo: '/api/finance/titles' });
    }
  });

  it('nenhuma rota NOVA do financeiro (/api/finance/<subcaminho>) responde 410', async () => {
    const legacy = new Set(['/api/finance', '/api/finance/:id']);
    const routes = [...new Map(context.app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.method !== 'OPTIONS')
      .filter((route) => route.path.startsWith('/api/finance/') && !legacy.has(route.path))
      .map((route) => [`${route.method} ${route.path}`, route])).values()];
    expect(routes.length).toBeGreaterThan(50);
    for (const route of routes) {
      const url = route.path.replace(/:([A-Za-z]+)/gu, ID);
      const withBody = route.method === 'POST' || route.method === 'PATCH' || route.method === 'PUT';
      const response = await sendAs(context.app, 'dono-1', { method: route.method as HttpMethod, url, ...(withBody ? { payload: {} } : {}) });
      const code = response.headers['content-type']?.toString().includes('json') ? (response.json() as Partial<ErrorBody>).error?.code : undefined;
      expect(response.statusCode, `${route.method} ${route.path} → ${response.body.slice(0, 300)}`).not.toBe(410);
      expect(code, `${route.method} ${route.path}`).not.toBe('RESOURCE_MOVED');
    }
    const titles = await sendAs(context.app, 'dono-1', { method: 'GET', url: '/api/finance/titles' });
    expect(titles.statusCode, titles.body).toBe(200);
    const categories = await sendAs(context.app, 'dono-1', { method: 'GET', url: '/api/finance/categories' });
    expect(categories.statusCode, categories.body).toBe(200);
  });

  it('inventário: as 15 rotas antigas viram "recurso movido" (membro, 410 sem dado) e as novas mantêm a decisão própria', () => {
    for (const resource of LEGACY_FINANCE_RESOURCES) {
      for (const route of routesOf(resource)) {
        const key = `${route.method} ${route.url.replace(ID, ':id')}`;
        expect(ROUTE_ACCESS_INVENTORY[key], key).toEqual({ kind: 'member', reason: 'F3: recurso movido; responde 410 sem dado' });
      }
    }
    expect(ROUTE_ACCESS_INVENTORY['GET /api/finance/titles']?.kind).toBe('profile');
    expect(ROUTE_ACCESS_INVENTORY['GET /api/finance/categories']?.kind).toBe('profile');
    expect(ROUTE_ACCESS_INVENTORY['GET /api/finance/bank-accounts']?.kind).toBe('profile');
  });

  it('a guarda do domínio de registros recusa os recursos antigos com o mesmo erro (qualquer caminho de código)', () => {
    for (const resource of LEGACY_FINANCE_RESOURCES) {
      expect(() => assertWorkspaceResourceNotMoved(resource)).toThrow(ResourceMovedError);
    }
    expect(() => assertWorkspaceResourceNotMoved('tasks')).not.toThrow();
  });
});
