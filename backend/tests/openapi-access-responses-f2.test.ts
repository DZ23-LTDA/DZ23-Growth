import { describe, expect, it, vi } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { deny, filter, reason } from '../api/src/access-control/route-inventory/builders.js';
import { mergeRouteAccessFragments } from '../api/src/access-control/route-inventory/index.js';
import { ACCESS_DENIAL_CODES, accessErrorResponsesFor } from '../api/src/plugins/openapi-access-responses.js';
import { enrichOpenApiRouteSchema } from '../api/src/plugins/openapi-metadata.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { HttpMethod } from './helpers/access-members.js';
import { isRetiredWorkspaceResource } from '../api/src/workspace-records/moved-resources.js';

/*
 * F2-H5 (dívida da F1): a OpenAPI declara o 403 do perfil de acesso a partir do INVENTÁRIO de rotas
 * (`route-access-inventory.ts` + fragmentos `route-inventory/f2-*.ts`), não de listas manuais.
 *   1. Toda rota com decisão `profile` no inventário (F1 e F2) tem 403 no documento gerado, com
 *      `error.required: ['code', 'message']` e `error.code` como `enum` que traz os códigos de acesso.
 *   2. Sonda (não circular): um gerente com perfil VAZIO chama TODA rota registrada; cada rota que
 *      de fato responde 403 ACCESS_* tem o 403 documentado com aquele código no `enum` e está
 *      marcada `profile` no inventário (rota que nega pelo perfil marcada como `member`/`role`
 *      também falha aqui).
 *   3. Rota futura: basta entrar no inventário (fragmento) para herdar o 403; nada de lista.
 */
type Schema = { description?: string; properties?: Record<string, Schema>; required?: string[]; enum?: unknown[] };
type ResponseObject = Schema & { content?: Record<string, { schema?: Schema }> };
type Operation = { responses?: Record<string, ResponseObject> };
type OpenApi = { paths: Record<string, Record<string, Operation>> };

const uuid = '55555555-5555-4555-8555-555555555555';
const PARAM_VALUES: Record<string, string> = {
  toolName: 'tasks.create', templateKey: 'cobranca', channel: 'web_chat', kind: 'pdf', resource: 'contacts',
};

function openApiPath(url: string): string {
  return url.replace(/:([A-Za-z]+)/gu, '{$1}');
}

function concreteUrl(path: string): string {
  return path.replace(/:([A-Za-z]+)/gu, (_match, name: string) => PARAM_VALUES[name] ?? uuid);
}

/** Códigos do `enum` de `error.code` quando o 403 tem o contrato (code e message obrigatórios); senão null. */
function accessContractCodes(response: ResponseObject | undefined): string[] | null {
  if (!response) return null;
  const schema = response.content?.['application/json']?.schema ?? response;
  const error = schema.properties?.error;
  const required = error?.required ?? [];
  const codes = error?.properties?.code?.enum;
  if (!required.includes('code') || !required.includes('message') || !Array.isArray(codes) || codes.length === 0) return null;
  return codes.filter((code): code is string => typeof code === 'string');
}

function forbiddenOf(document: OpenApi, route: string): ResponseObject | undefined {
  const [method, path] = route.split(' ') as [string, string];
  return document.paths[openApiPath(path)]?.[method.toLowerCase()]?.responses?.['403'];
}

async function generatedDocument(): Promise<OpenApi> {
  const context = await buildTestApp();
  try {
    await context.app.ready();
    return context.app.swagger() as OpenApi;
  } finally {
    await context.close();
  }
}

describe('F2-H5: OpenAPI com 403 completo derivado do inventário de acesso', () => {
  it('os códigos de acesso do 403 são os da política (ação, só os seus, escopo)', () => {
    expect([...ACCESS_DENIAL_CODES].sort()).toEqual(['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED']);
  });

  it('toda rota com decisão profile no inventário (F1 e F2) tem 403 com code e message obrigatórios e enum de acesso', async () => {
    const document = await generatedDocument();
    const profileRoutes = Object.entries(ROUTE_ACCESS_INVENTORY).filter(([, decision]) => decision.kind === 'profile').map(([route]) => route);
    // O inventário tem centenas de rotas pelo perfil; a F2 entra pelos fragmentos.
    expect(profileRoutes.length).toBeGreaterThan(250);
    // F2-I3: /api/contacts (e os outros recursos movidos) respondem 410 a qualquer perfil, sem decisão por perfil.
    // F3-C5: o financeiro antigo (/api/finance/:id) também; o recurso genérico de exemplo passa a ser a agenda.
    expect(profileRoutes).toEqual(expect.arrayContaining(['GET /api/parties', 'POST /api/sales/documents', 'PATCH /api/tasks/:id', 'DELETE /api/calendar/:id']));
    expect(profileRoutes).not.toContain('PATCH /api/contacts/:id');
    expect(profileRoutes).not.toContain('DELETE /api/finance/:id');
    const problems: string[] = [];
    for (const route of profileRoutes) {
      const codes = accessContractCodes(forbiddenOf(document, route));
      if (codes === null) problems.push(`${route}: sem 403 com required [code, message] e enum`);
      else if (!codes.includes('ACCESS_ACTION_DENIED')) problems.push(`${route}: enum sem ACCESS_ACTION_DENIED (${codes.join(', ')})`);
    }
    expect(problems, 'rotas pelo perfil sem o 403 completo').toEqual([]);
  });

  it('PATCH e DELETE genéricos de todo recurso de registro declaram o 403', async () => {
    const document = await generatedDocument();
    // F2-I3: os 7 recursos movidos respondem 410 RESOURCE_MOVED (sem 403 a documentar); F3-C5: o financeiro antigo também.
    const generic = Object.keys(ROUTE_ACCESS_INVENTORY).filter((route) => /^(PATCH|DELETE) \/api\/[a-z-]+\/:id$/u.test(route))
      .filter((route) => !isRetiredWorkspaceResource(route.split('/')[2] ?? ''));
    expect(generic.length).toBeGreaterThan(40);
    expect(generic.filter((route) => accessContractCodes(forbiddenOf(document, route)) === null)).toEqual([]);
  });

  it('sonda em TODAS as rotas: quem responde 403 ACCESS_* está no inventário como profile e documenta aquele código', async () => {
    // F3 onda 4: a sonda passa de 600 requisições do mesmo IP num minuto; com o limite global padrão (300/min)
    // as rotas do fim da lista (ex.: POST /api/sales/documents) respondiam 429 em vez do 403 que se quer sondar.
    const context = await buildTestApp({ RATE_LIMIT_MAX: '100000' }, {
      billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      ...accessTestMemberData(),
    });
    try {
      await context.app.ready();
      vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(EMPTY_ACCESS);
      vi.spyOn(context.app.workspaceRecords, 'get').mockResolvedValue(undefined);
      vi.spyOn(context.app.workspaceRecords, 'list').mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50 });
      vi.spyOn(context.app.workspaceRecords, 'listAll').mockResolvedValue([]);
      const document = context.app.swagger() as OpenApi;
      const routes = [...new Set(context.app.routePolicyInventory
        .filter((route) => route.method !== 'HEAD' && route.method !== 'OPTIONS')
        .map((route) => `${route.method} ${route.path}`))].sort();
      const denying: Array<[string, string]> = [];
      for (const route of routes) {
        const [method, path] = route.split(' ') as [HttpMethod, string];
        const response = await sendAs(context.app, 'admin-1', { method, url: concreteUrl(path), ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }) });
        const code = errorCode(response.body) ?? '';
        if (response.statusCode === 403 && code.startsWith('ACCESS_')) denying.push([route, code]);
      }
      // A sonda não pode passar vazia: F1 e F2 têm centenas de rotas que negam ao perfil vazio.
      expect(denying.length).toBeGreaterThan(200);
      expect(denying.map(([route]) => route)).toEqual(expect.arrayContaining(['GET /api/parties', 'POST /api/sales/documents', 'GET /api/inbox/queues']));
      const notProfile = denying.filter(([route]) => ROUTE_ACCESS_INVENTORY[route]?.kind !== 'profile').map(([route]) => route);
      expect(notProfile, 'rotas que negam pelo perfil sem decisão profile no inventário').toEqual([]);
      const undocumented = denying
        .filter(([route, code]) => !(accessContractCodes(forbiddenOf(document, route)) ?? []).includes(code))
        .map(([route, code]) => `${route} → ${code}`);
      expect(undocumented, 'rotas que negam pelo perfil sem o 403 com aquele código').toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await context.close();
    }
  }, 120_000);

  it('rota futura herda o 403 só por entrar no inventário (fragmento), sem lista manual', () => {
    const inventory = mergeRouteAccessFragments({}, [{
      name: 'f2-futuro',
      routes: {
        'POST /api/futuro/:id/aprovar': deny([['sales', 'approve']]),
        'GET /api/futuro': filter([['sales', 'view']], 'lista filtrada pelo perfil'),
        'GET /api/futuro/publico': reason('public', 'Página pública do teste, sem sessão.'),
      },
    }]);
    const documented = accessErrorResponsesFor(inventory);
    const approve = documented('post', '/api/futuro/:id/aprovar?x=1')[403];
    expect(accessContractCodes(approve)).toEqual([...ACCESS_DENIAL_CODES]);
    expect(approve?.description).toContain('ACCESS_ACTION_DENIED');
    // Lista que filtra pelo perfil: o 403 é declarado, e a descrição diz que o perfil sem acesso recebe lista vazia.
    const list = documented('GET', '/api/futuro')[403];
    expect(accessContractCodes(list)).toEqual([...ACCESS_DENIAL_CODES]);
    expect(list?.description).toContain('lista');
    // Rota fora do perfil não ganha 403 inventado.
    expect(documented('GET', '/api/futuro/publico')).toEqual({});
    expect(documented('GET', '/api/nao-existe')).toEqual({});
  });

  it('na rota: 403 genérico (sem descrição) vira o do inventário; 403 próprio completo da rota é mantido', () => {
    const generic = enrichOpenApiRouteSchema({ response: { 403: { type: 'object', additionalProperties: true } } }, '/api/automation/rules', 'GET');
    expect(accessContractCodes((generic.response as Record<string, ResponseObject>)['403'])).toEqual([...ACCESS_DENIAL_CODES]);
    const own: ResponseObject = {
      description: 'Própria da rota (HTTP 403).',
      properties: { error: { required: ['code', 'message'], properties: { code: { enum: ['ACCESS_ACTION_DENIED', 'SALES_DISCOUNT_APPROVAL_REQUIRED'] } } } },
    };
    const kept = enrichOpenApiRouteSchema({ response: { 403: own } }, '/api/sales/documents', 'POST');
    expect((kept.response as Record<string, ResponseObject>)['403']).toBe(own);
    // 403 descrito mas sem o contrato (sem required/enum) não vale: entra o do inventário.
    const weak = enrichOpenApiRouteSchema({ response: { 403: { description: 'Proibido', type: 'object' } } }, '/api/parties', 'GET');
    expect(accessContractCodes((weak.response as Record<string, ResponseObject>)['403'])).toEqual([...ACCESS_DENIAL_CODES]);
    // 409 do perfil pronto ausente continua.
    const membership = enrichOpenApiRouteSchema(undefined, '/api/users/:id/membership', 'PATCH');
    expect(JSON.stringify((membership.response as Record<string, unknown>)['409'])).toContain('ACCESS_PRESET_MISSING');
  });
});
