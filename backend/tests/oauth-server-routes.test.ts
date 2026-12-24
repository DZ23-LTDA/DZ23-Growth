import Fastify from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';

import { requireAccess } from '../api/src/access-control/require-access.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { createLoggerOptions } from '../api/src/core/logger.js';
import { successResponse } from '../api/src/core/responses.js';
import { InMemoryOAuthRepository } from '../api/src/oauth-server/index.js';
import { s256Challenge } from '../api/src/oauth-server/pkce.js';
import { registerAuthPlugin } from '../api/src/plugins/auth.js';
import { registerConnectionPermissionRoutes } from '../api/src/plugins/connection-permissions.js';
import { DELEGATED_ROUTES, registerDelegatedAuthPlugin, requireDelegatedScope, requireHumanSession } from '../api/src/plugins/delegated-auth.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerLoggerPlugin } from '../api/src/plugins/logger.js';
import { registerOAuthClientRoutes } from '../api/src/plugins/oauth-clients.js';
import { registerOAuthServerRoutes } from '../api/src/plugins/oauth-server.js';
import { registerSecurityPlugins } from '../api/src/plugins/security.js';
import { WorkspaceModuleAccessError } from '../api/src/workspace-records/workspace-module-access.service.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ConnectionCard, ConnectionViewer } from '../api/src/connection-permissions/index.js';
import type { DelegatedRoute } from '../api/src/plugins/delegated-auth.js';

/*
 * F7-B3: rotas do servidor OAuth e a guarda do token, com os plugins reais de autenticação, segurança, limite, log e erro. Os
 * dados ficam em memória. O app montado inteiro contra o Postgres está em f7-identidade-delegada.integration.test.ts.
 */
const ISSUER = 'http://localhost:3333';
const API = `${ISSUER}/api/v1`;
const MCP = `${ISSUER}/mcp`;
const ORIGIN = 'http://localhost:5173';
const CIMD = 'https://app.sintetico.exemplo/oauth/cliente.json';
const REDIRECT = 'https://app.sintetico.exemplo/retorno';
const LOCAL = 'http://127.0.0.1:51004/retorno';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const STATE = 'estado-SINTETICO-unico';
const A = { tenantId: 'inquilino-sintetico', companyId: 'empresa-a' };
const FULL: EffectiveAccess = {
  profileId: 'p', profileName: 'Perfil SINTETICO', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  grants: [
    { resource: 'finance_receivables', actions: ['view'], ownOnly: false }, { resource: 'customers', actions: ['view', 'create', 'edit', 'delete'], ownOnly: false },
    { resource: 'settings', actions: ['view', 'edit'], ownOnly: false }, { resource: 'inventory', actions: ['view'], ownOnly: false },
  ],
};
const PROBES: DelegatedRoute[] = [
  { method: 'GET', url: '/prova/titulos', resource: 'api', scope: 'receivables:read', action: 'view' },
  { method: 'POST', url: '/prova/clientes', resource: 'api', scope: 'contacts:write', action: 'create' },
  { method: 'GET', url: '/prova/empresa/:companyId', resource: 'api', scope: 'contacts:read', action: 'view' },
  { method: 'POST', url: '/prova/ferramenta', resource: 'mcp', scope: 'por-chamada' },
];
/** F7-K2: fichas SINTETICAS. O perfil FULL alcança financeiro (só ver), cadastros e estoque; não alcança fiscal. */
const CARDS: ConnectionCard[] = [
  { key: 'financeiro.titulos', title: 'Títulos', route: 'GET /api/finance/titles', groups: ['consultar'], area: 'financeiro', risk: 'leitura', since: 1 },
  { key: 'cadastros.clientes', title: 'Clientes', route: 'GET /api/customers', groups: ['consultar'], area: 'cadastros', risk: 'leitura', since: 1 },
  { key: 'cadastros.criar_cliente', title: 'Cadastrar cliente', route: 'POST /api/customers', groups: ['cadastrar'], area: 'cadastros', risk: 'medio', since: 1 },
  { key: 'notas.emitir', title: 'Emitir nota', route: 'POST /api/notes', groups: ['fiscal'], area: 'fiscal', risk: 'alto', since: 1 },
];
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

async function setup(options: { routes?: DelegatedRoute[]; extra?: (app: FastifyInstance) => void } = {}) {
  const logs: string[] = [];
  const clock = { now: undefined as Date | undefined };
  const people: Record<string, { member: boolean; role: string; access: EffectiveAccess; sessionAgeMs: number }> = {
    ana: { member: true, role: 'company_owner', access: FULL, sessionAgeMs: 60_000 },
    beto: { member: true, role: 'operator', access: FULL, sessionAgeMs: 60_000 },
  };
  const modules = { off: new Set<string>() };
  const repository = new InMemoryOAuthRepository();
  repository.personActive = (_scope, userId) => people[userId]?.member === true;
  const config = ConfigService.fromEnv(validEnv({ LOG_LEVEL: 'trace' }));
  let sequence = 0;
  const app: FastifyInstance = Fastify({
    logger: { ...createLoggerOptions(config.env), stream: { write: (line: string) => { logs.push(line); } } }, disableRequestLogging: true,
    genReqId: (request) => { const header = request.headers['x-request-id']; return typeof header === 'string' ? header : `req-${(sequence += 1)}`; },
  });
  apps.push(app);
  const membership = (userId: string, companyId = 'empresa-a') => {
    const person = people[userId];
    if (!person?.member) return { success: false, code: 'MEMBERSHIP_COMPANY_NOT_FOUND', message: '' };
    const base = { id: 'v', tenantId: A.tenantId, actorId: userId, status: 'active' };
    return { success: true, context: {
      actorId: userId, tenantId: A.tenantId, companyId, tenantMembership: { ...base, role: 'operator' }, companyMembership: { ...base, companyId, role: person.role },
      tenantRole: 'operator', companyRole: person.role, status: 'active', allowedCompanyIds: ['empresa-a', 'empresa-b'], allowedBusinessUnitIds: [], roles: [person.role],
    } };
  };
  const session = (id: string) => ({ id, userId: id.replace('sessao-', ''), tenantId: A.tenantId, status: 'active', createdAt: new Date(Date.now() - people[id.replace('sessao-', '')]!.sessionAgeMs).toISOString() });
  for (const [name, value] of Object.entries({
    users: { validateUserActive: async ({ userId }: { userId: string }) => ({ valid: true, context: { userId } }) },
    membership: { resolveMembership: async (_context: unknown, input: { actorId: string; companyId?: string }) => membership(input.actorId, input.companyId) },
    sessions: { validateSession: async (id: string) => ({ valid: true, session: session(id) }), getSessionById: async (id: string) => session(id) },
    companies: { getCompanyById: async (_context: unknown, id: string) => ({ id, name: `Padaria ${id} SINTETICA` }) },
    access: {
      effectiveFor: async (_tenant: string, _company: string, userId: string) => people[userId]!.access,
      forRequest: async (request: FastifyRequest) => request.delegated?.access ?? people[request.actor!.id]!.access,
    },
    workspaceModuleAccess: { assertEnabled: async (_scope: unknown, id: string) => { if (modules.off.has(id)) throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_NOT_INSTALLED', 'desligado', 409); } },
    getFunctionCatalog: () => ({ cards: CARDS }),
  })) app.decorate(name as never, value as never);
  await registerSecurityPlugins(app, config);
  await registerAuthPlugin(app, config);
  await registerDelegatedAuthPlugin(app, { routes: options.routes ?? PROBES });
  await registerLoggerPlugin(app);
  await registerErrorHandlerPlugin(app);
  await registerOAuthServerRoutes(app, config, {
    repository, now: () => clock.now ?? new Date(),
    clientMetadata: { resolve: async (clientId) => ({ clientId, name: '<b>Assistente</b> SINTETICO', redirectUris: [REDIRECT, 'http://127.0.0.1/retorno'], refreshAllowed: true }) },
  });
  await registerOAuthClientRoutes(app, { list: async (scope) => repository.state.clients.filter((client) => client.tenantId === scope.tenantId && client.companyId === scope.companyId) });
  const viewers: ConnectionViewer[] = [];
  const seen = async (viewer: ConnectionViewer) => { viewers.push(viewer); return {} as never; };
  await registerConnectionPermissionRoutes(app, { service: { view: seen, change: seen, pause: seen, resume: seen, companySettings: seen, changeCompanySettings: seen } });
  const reply = async (request: FastifyRequest) => successResponse({ kind: request.authKind, actor: request.actor?.id }, request.id);
  if (!options.extra) {
    app.get('/prova/titulos', { config: { authentication: 'custom', delegated: { resource: 'api', scope: 'receivables:read', action: 'view' } } }, async (request) => { await requireAccess(request, { resource: 'finance_receivables', action: 'view' }); return reply(request); });
    app.post('/prova/clientes', { config: { authentication: 'custom', delegated: { resource: 'api', scope: 'contacts:write', action: 'create' } } }, reply);
    app.get('/prova/empresa/:companyId', { config: { authentication: 'custom', delegated: { resource: 'api', scope: 'contacts:read', action: 'view' } } }, reply);
    app.post('/prova/ferramenta', { config: { authentication: 'custom', delegated: { resource: 'mcp', scope: 'por-chamada' } } }, async (request) => { await requireDelegatedScope(request, 'inventory:read', 'view'); return reply(request); });
    app.get('/tela/titulos', async (request) => { await requireAccess(request, { resource: 'finance_receivables', action: 'view' }); return reply(request); });
    app.get('/publica', { config: { authentication: 'custom' } }, reply);
    app.post('/tela/aprovar', { preValidation: async (request) => { requireHumanSession(request); } }, reply);
  }
  options.extra?.(app);
  await app.ready();

  const jwt = async (who: string) => new SignJWT({ tenantId: A.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [A], sessionId: `sessao-${who}` })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(who).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  const params = (over: Record<string, string> = {}) => ({
    response_type: 'code', client_id: CIMD, redirect_uri: REDIRECT, scope: 'receivables:read contacts:write', state: STATE, resource: API, code_challenge: s256Challenge(VERIFIER), code_challenge_method: 'S256', ...over,
  });
  const view = async (who = 'ana', query: Record<string, string> = params()) => app.inject({ method: 'GET', url: '/api/oauth/consent', query, headers: { authorization: `Bearer ${await jwt(who)}` } });
  const decide = async (who: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url: '/api/oauth/consent', headers: { authorization: `Bearer ${await jwt(who)}`, origin: ORIGIN, ...headers }, payload: body });
  const consent = async (who = 'ana', over: Record<string, string> = {}, scopes?: string[]) => {
    const query = params(over);
    const shown = (await view(who, query)).json().data;
    return decide(who, { params: query, requestHash: shown.requestHash, formToken: shown.formToken, companyId: 'empresa-a', decision: 'permitir', scopes: scopes ?? query.scope.split(' ') });
  };
  const form = (url: string, body: Record<string, string> | string, headers: Record<string, string> = {}) => app.inject({
    method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, payload: typeof body === 'string' ? body : new URLSearchParams(body).toString(),
  });
  const tokens = async (who = 'ana', over: Record<string, string> = {}, scopes?: string[]) => {
    const code = new URL((await consent(who, over, scopes)).json().data.redirectTo).searchParams.get('code')!;
    return (await form('/oauth/token', { grant_type: 'authorization_code', client_id: CIMD, code, code_verifier: VERIFIER, redirect_uri: over.redirect_uri ?? REDIRECT, resource: over.resource ?? API })).json() as { access_token: string; refresh_token: string; scope: string };
  };
  const call = (url: string, token: string, over: { method?: 'GET' | 'POST'; payload?: object; headers?: Record<string, string>; query?: Record<string, string> } = {}) => app.inject({
    method: over.method ?? 'GET', url, ...(over.query ? { query: over.query } : {}), ...(over.payload ? { payload: over.payload } : {}), headers: { authorization: `Bearer ${token}`, ...over.headers },
  });
  return { app, logs, clock, people, modules, repository, viewers, jwt, params, view, decide, consent, form, tokens, call };
}
type Context = Awaited<ReturnType<typeof setup>>;

describe('F7-B3: metadados', () => {
  it('servidor de autorização: S256, iss, CIMD e nenhum registro dinâmico', async () => {
    const { app } = await setup();
    const body = (await app.inject('/.well-known/oauth-authorization-server')).json();
    expect(body).toMatchObject({
      issuer: ISSUER, authorization_endpoint: `${ISSUER}/oauth/authorize`, token_endpoint: `${ISSUER}/oauth/token`, revocation_endpoint: `${ISSUER}/oauth/revoke`, response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
    });
    expect(body).not.toHaveProperty('registration_endpoint');
    expect(body.scopes_supported).not.toContain('invoices:write');
  });

  it('recurso protegido: um documento por recurso, com o endereço exato', async () => {
    const { app } = await setup();
    for (const [path, resource] of [['', MCP], ['/mcp', MCP], ['/api/v1', API]] as const) {
      expect((await app.inject(`/.well-known/oauth-protected-resource${path}`)).json()).toMatchObject({ resource, authorization_servers: [ISSUER], bearer_methods_supported: ['header'] });
    }
    expect((await app.inject('/.well-known/oauth-protected-resource/outra')).statusCode).toBe(404);
  });
});

describe('F7-B3: pedido e tela de autorização', () => {
  it('leva à tela do DZ23 só com os parâmetros conhecidos, sem cabeçalho que vaze o endereço e fora de moldura', async () => {
    const { app, params } = await setup();
    const response = await app.inject({ method: 'GET', url: '/oauth/authorize', query: { ...params(), intruso: 'x' } });
    expect(response.statusCode).toBe(302);
    const target = new URL(response.headers.location as string);
    expect(target.origin + target.pathname).toBe(`${ORIGIN}/autorizar`);
    expect(Object.fromEntries(target.searchParams)).toEqual(params());
    expect(response.headers).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' });
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect((await app.inject('/oauth/authorize?client_id=a&client_id=b')).statusCode).toBe(400);
  });

  it('mostra aplicativo, domínio de retorno, empresa, o que vai ver, por quanto tempo e como desligar', async () => {
    const { view } = await setup();
    const response = await view();
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-frame-options']).toBe('DENY');
    const { data } = response.json();
    expect(data).toMatchObject({
      client: { name: '<b>Assistente</b> SINTETICO', domain: 'app.sintetico.exemplo' }, redirectHost: 'app.sintetico.exemplo', redirectLocal: false, company: { id: 'empresa-a', name: 'Padaria empresa-a SINTETICA' }, recentSession: true,
      permissions: [
        { scope: 'receivables:read', label: 'Ver contas a receber', changesData: false, preselected: true, available: true },
        { scope: 'contacts:write', label: 'Cadastrar e editar clientes e contatos', changesData: true, preselected: false, available: true },
      ],
    });
    expect(data.howToDisconnect).toContain('Desconectar');
    expect(data.duration).toContain('30 dias');
    expect(data.limits.join(' ')).toContain('não aprova');
  });

  it('nada que muda dado, que avisa para fora ou que propõe ação vem marcado', async () => {
    const { view, params } = await setup();
    const { permissions } = (await view('ana', params({ scope: 'contacts:write products:write deals:write sales:write webhooks:manage receivables:read' }))).json().data as { permissions: { scope: string; preselected: boolean }[] };
    expect(permissions).toHaveLength(6);
    expect(permissions.filter((item) => item.preselected).map((item) => item.scope)).toEqual(['receivables:read']);
    const mcp = (await view('ana', params({ resource: MCP, scope: 'actions:propose' }))).json().data.permissions;
    expect(mcp).toMatchObject([{ scope: 'actions:propose', preselected: false }]);
  });

  it('retorno no próprio computador traz aviso extra; permissão que a pessoa não tem não pode ser marcada', async () => {
    const { view, params, consent } = await setup();
    const { data } = (await view('ana', params({ redirect_uri: LOCAL, scope: 'receivables:read payables:read' }))).json();
    expect(data).toMatchObject({ redirectLocal: true, redirectHost: '127.0.0.1:51004' });
    expect(data.warnings.join(' ')).toContain('neste computador');
    expect(data.permissions[1]).toMatchObject({ scope: 'payables:read', available: false, preselected: false });
    expect((await consent('ana', { scope: 'receivables:read payables:read' })).json()).toMatchObject({ code: 'OAUTH_CONSENT_SCOPES_INVALID' });
  });

  it('sem sessão ou com token de aplicativo → 401; aplicativo ou retorno desconhecido não redireciona', async () => {
    const { app, params, view, tokens, call } = await setup();
    expect((await app.inject({ method: 'GET', url: '/api/oauth/consent', query: params() })).statusCode).toBe(401);
    const { access_token: token } = await tokens();
    expect((await call('/api/oauth/consent', token, { query: params() })).statusCode).toBe(401);
    const bad = await view('ana', params({ redirect_uri: 'https://ataque.exemplo/' }));
    expect(bad.statusCode).toBe(400);
    expect(bad.json().details).toEqual({});
    const late = await view('ana', params({ scope: 'nao:existe' }));
    expect(late.statusCode).toBe(400);
    expect(new URL(late.json().details.returnTo).searchParams.get('error')).toBe('invalid_scope');
  });
});

describe('F7-B3: decisão da pessoa', () => {
  const body = async (context: Context, who = 'ana') => {
    const query = context.params();
    const { requestHash, formToken } = (await context.view(who, query)).json().data;
    return { params: query, requestHash, formToken, companyId: 'empresa-a', decision: 'permitir', scopes: ['receivables:read'] };
  };

  it('permitir devolve o endereço de retorno com código, estado e emissor; o escopo só diminui', async () => {
    const { tokens, consent } = await setup();
    const target = new URL((await consent()).json().data.redirectTo);
    expect(target.origin + target.pathname).toBe(REDIRECT);
    expect(target.searchParams.get('state')).toBe(STATE);
    expect(target.searchParams.get('iss')).toBe(ISSUER);
    expect((await tokens('ana', {}, ['receivables:read'])).scope).toBe('receivables:read');
    expect((await consent('ana', {}, ['receivables:read', 'inventory:read'])).json()).toMatchObject({ code: 'OAUTH_CONSENT_SCOPES_INVALID' });
    expect((await consent('ana', {}, [])).json()).toMatchObject({ code: 'OAUTH_CONSENT_SCOPES_INVALID' });
  });

  it('recusar volta com access_denied e não grava autorização', async () => {
    const context = await setup();
    const answer = await context.decide('ana', { ...await body(context), decision: 'recusar', scopes: [] });
    expect(new URL(answer.json().data.redirectTo).searchParams.get('error')).toBe('access_denied');
    expect(context.repository.state.grants).toHaveLength(0);
  });

  it('clique forjado: outra origem, sem origem, formulário de outra pessoa, adulterado ou vencido → 403 e nada gravado', async () => {
    const context = await setup();
    const good = await body(context);
    const others = await body(context, 'beto');
    const attempts = [
      await context.decide('ana', good, { origin: 'https://ataque.exemplo' }),
      await context.decide('ana', good, { origin: '' }),
      await context.decide('ana', good, { 'sec-fetch-site': 'cross-site' }),
      await context.decide('ana', { ...good, formToken: others.formToken }),
      await context.decide('ana', { ...good, formToken: `${good.formToken.slice(0, -6)}AAAAAA` }),
      await context.decide('ana', { ...good, formToken: '' }),
    ];
    context.clock.now = new Date(Date.now() + 10 * 60_000 + 1_000);
    attempts.push(await context.decide('ana', good));
    expect(attempts.map((item) => item.statusCode)).toEqual([403, 403, 403, 403, 403, 403, 403]);
    expect(context.repository.state.grants).toHaveLength(0);
  });

  it('sessão antiga → pede para entrar de novo; token de aplicativo não consente', async () => {
    const context = await setup();
    const good = await body(context);
    const { access_token: token } = await context.tokens();
    const before = context.repository.state.grants.length;
    context.people.ana!.sessionAgeMs = 15 * 60_000 + 1_000;
    expect((await context.view()).json().data.recentSession).toBe(false);
    const old = await context.decide('ana', good);
    expect([old.statusCode, old.json().code]).toEqual([403, 'OAUTH_CONSENT_SESSION_NOT_RECENT']);
    expect((await context.app.inject({ method: 'POST', url: '/api/oauth/consent', headers: { authorization: `Bearer ${token}`, origin: ORIGIN }, payload: good })).statusCode).toBe(401);
    expect(context.repository.state.grants).toHaveLength(before);
  });

  it('empresa ou pedido diferente do que foi mostrado → recusado', async () => {
    const context = await setup();
    const good = await body(context);
    expect((await context.decide('ana', { ...good, companyId: 'empresa-b' })).json().code).toBe('OAUTH_CONSENT_COMPANY_CHANGED');
    expect((await context.decide('ana', { ...good, params: { ...good.params, state: 'outro' } })).statusCode).toBe(400);
    expect((await context.view('ana', { ...good.params, state: 'a\u0000b' })).statusCode).toBe(400);
    expect(context.repository.state.grants).toHaveLength(0);
  });

  it('API desligada na empresa: não mostra nem autoriza', async () => {
    const context = await setup();
    const good = await body(context);
    context.modules.off.add('api-dev');
    expect((await context.view()).statusCode).toBe(409);
    expect((await context.decide('ana', good)).statusCode).toBe(409);
  });

  it('limite de tentativas por pessoa: a 11ª decisão no minuto → 429, e outra pessoa continua', async () => {
    const context = await setup();
    const good = await body(context);
    const statuses: number[] = [];
    for (let index = 0; index < 11; index += 1) statuses.push((await context.decide('ana', { ...good, formToken: 'x' })).statusCode);
    expect(statuses).toEqual([...Array.from({ length: 10 }, () => 403), 429]);
    expect((await context.decide('beto', { ...good, formToken: 'x' })).statusCode).toBe(403);
  });
});

describe('F7-B3: troca, renovação e revogação', () => {
  it('troca e renova, sem guardar em cache; revogar vale na chamada seguinte', async () => {
    const { form, tokens, call } = await setup();
    const first = await tokens();
    expect((await call('/prova/titulos', first.access_token)).statusCode).toBe(200);
    const renewed = await form('/oauth/token', { grant_type: 'refresh_token', client_id: CIMD, refresh_token: first.refresh_token });
    expect(renewed.statusCode).toBe(200);
    expect(renewed.headers).toMatchObject({ 'cache-control': 'no-store', pragma: 'no-cache' });
    expect((await call('/prova/titulos', first.access_token)).statusCode).toBe(401);
    const { access_token: token, refresh_token: refresh } = renewed.json();
    expect((await call('/prova/titulos', token)).statusCode).toBe(200);
    expect((await form('/oauth/revoke', { client_id: CIMD, token: refresh })).statusCode).toBe(200);
    expect((await call('/prova/titulos', token)).statusCode).toBe(401);
    expect((await form('/oauth/revoke', { client_id: CIMD, token: 'desconhecido' })).statusCode).toBe(200);
  });

  it('R-F7-60: suspensa → 503 temporarily_unavailable na troca e na renovação, sem Retry-After; ao voltar, o mesmo refresh token renova', async () => {
    const { form, tokens, consent, repository } = await setup();
    const { refresh_token: refresh } = await tokens();
    const code = new URL((await consent()).json().data.redirectTo).searchParams.get('code')!;
    const renew = () => form('/oauth/token', { grant_type: 'refresh_token', client_id: CIMD, refresh_token: refresh });
    repository.situation = () => ({ company: 'suspended', account: 'active' });
    // O SDK do MCP só apaga a autorização com invalid_grant, invalid_client ou unauthorized_client.
    for (const answer of [await renew(), await form('/oauth/token', { grant_type: 'authorization_code', client_id: CIMD, code, code_verifier: VERIFIER, redirect_uri: REDIRECT, resource: API })]) {
      expect([answer.statusCode, answer.json().error]).toEqual([503, 'temporarily_unavailable']);
      expect(answer.headers['retry-after']).toBeUndefined();
      expect(answer.headers['cache-control']).toBe('no-store');
    }
    repository.situation = () => ({ company: 'active', account: 'active' });
    expect((await renew()).statusCode).toBe(200);
  });

  it('erros no formato do OAuth: tipo, parâmetro repetido, JSON, código inválido, segredo por dois caminhos', async () => {
    const { app, form } = await setup();
    const error = async (work: Promise<{ statusCode: number; json(): { error: string } }>) => { const answer = await work; return [answer.statusCode, answer.json().error]; };
    expect(await error(form('/oauth/token', { grant_type: 'password' }))).toEqual([400, 'unsupported_grant_type']);
    expect(await error(form('/oauth/token', ''))).toEqual([400, 'invalid_request']);
    expect(await error(form('/oauth/token', 'grant_type=refresh_token&client_id=a&client_id=b&refresh_token=x'))).toEqual([400, 'invalid_request']);
    expect(await error(app.inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'refresh_token' } }))).toEqual([415, 'invalid_request']);
    expect(await error(form('/oauth/token', { grant_type: 'authorization_code', client_id: CIMD, code: 'x', code_verifier: VERIFIER }))).toEqual([400, 'invalid_grant']);
    expect(await error(form('/oauth/token', { grant_type: 'refresh_token', client_id: CIMD, client_secret: 'a', refresh_token: 'x' }, { authorization: `Basic ${Buffer.from(`${encodeURIComponent(CIMD)}:a`).toString('base64')}` }))).toEqual([400, 'invalid_request']);
  });

  it('limite de tentativas na troca: a 121ª no minuto → 429', async () => {
    const { form } = await setup();
    const statuses: number[] = [];
    for (let index = 0; index < 121; index += 1) statuses.push((await form('/oauth/token', { grant_type: 'refresh_token', client_id: CIMD, refresh_token: 'x' })).statusCode);
    expect([statuses[119], statuses[120]]).toEqual([400, 429]);
  });

  it('id de requisição enorme ou com segredo não impede derrubar a família nem entra na trilha', async () => {
    const { form, tokens, repository } = await setup();
    const first = await tokens();
    await form('/oauth/token', { grant_type: 'refresh_token', client_id: CIMD, refresh_token: first.refresh_token });
    for (const id of ['x'.repeat(500), first.refresh_token]) {
      expect((await form('/oauth/token', { grant_type: 'refresh_token', client_id: CIMD, refresh_token: first.refresh_token }, { 'x-request-id': id })).json().error).toBe('invalid_grant');
    }
    expect(repository.state.grants[0]!.revokedAt).not.toBeNull();
    expect(repository.state.events.every((event) => event.requestId.length <= 100 && !event.requestId.includes('dz23_o'))).toBe(true);
  });
});

describe('F7-B3: token nas rotas', () => {
  it('rota declarada: identidade delegada, nunca sessão', async () => {
    const { tokens, call } = await setup();
    expect((await call('/prova/titulos', (await tokens()).access_token)).json().data).toEqual({ kind: 'delegado', actor: 'ana' });
  });

  it('rota que não declara escopo recusa o token: tela, pública, aprovação e aplicativos conectados', async () => {
    const { tokens, call, jwt } = await setup();
    const { access_token: token, refresh_token: refresh } = await tokens();
    for (const url of ['/tela/titulos', '/publica', '/api/oauth/grants', '/api/oauth/clients']) for (const value of [token, refresh]) expect((await call(url, value)).statusCode, url).toBe(401);
    expect((await call('/tela/aprovar', token, { method: 'POST' })).statusCode).toBe(401);
    expect((await call('/tela/aprovar', await jwt('ana'), { method: 'POST' })).json().data.kind).toBe('sessao');
    expect((await call('/prova/titulos', await jwt('ana'))).statusCode).toBe(401);
  });

  it('a lista de produção é fechada: declarar fora dela, pedir aprovar ou esquecer a guarda não sobe', async () => {
    expect(DELEGATED_ROUTES).toEqual([]);
    const route: DelegatedRoute = { method: 'GET', url: '/nova', resource: 'api', scope: 'sales:read', action: 'view' };
    const declare = (config: object) => (app: FastifyInstance) => { app.get('/nova', { config: { authentication: 'custom', ...config } as never }, async () => 'ok'); };
    await expect(setup({ routes: [], extra: declare({ delegated: { resource: 'api', scope: 'sales:read', action: 'view' } }) })).rejects.toThrow('DELEGATED_ROUTE_NOT_LISTED');
    await expect(setup({ routes: [route], extra: declare({ delegated: { resource: 'api', scope: 'products:read', action: 'view' } }) })).rejects.toThrow('DELEGATED_ROUTE_NOT_LISTED');
    await expect(setup({ routes: [route], extra: declare({ authentication: 'jwt', delegated: { resource: 'api', scope: 'sales:read', action: 'view' } }) })).rejects.toThrow('DELEGATED_ROUTE_AUTHENTICATION');
    await expect(setup({ routes: [{ ...route, action: 'approve' as never }], extra: declare({}) })).rejects.toThrow('DELEGATED_ROUTE_ACTION');
    await expect(setup({ routes: [route], extra: () => undefined })).rejects.toThrow('DELEGATED_ROUTE_MISSING');
  });

  it('sem token ou token ruim → 401 com o endereço dos metadados; recurso trocado → 401', async () => {
    const { app, tokens, call } = await setup();
    const none = await app.inject('/prova/titulos');
    expect(none.statusCode).toBe(401);
    expect(none.headers['www-authenticate']).toBe(`Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/api/v1", scope="receivables:read"`);
    const bad = await call('/prova/titulos', `dz23_oat_${'a'.repeat(43)}`);
    expect(bad.headers['www-authenticate']).toContain('error="invalid_token"');
    expect((await call('/prova/titulos', (await tokens('ana', { resource: MCP, scope: 'receivables:read' })).access_token)).statusCode).toBe(401);
  });

  it('falta escopo → 403 insufficient_scope com o escopo; falta permissão na pessoa → 403 do perfil, sem pedir nova autorização', async () => {
    const { tokens, call, people } = await setup();
    const { access_token: token } = await tokens('ana', {}, ['receivables:read']);
    const missing = await call('/prova/clientes', token, { method: 'POST', payload: { companyId: 'empresa-b' } });
    expect([missing.statusCode, missing.json().code]).toEqual([403, 'OAUTH_INSUFFICIENT_SCOPE']);
    expect(missing.headers['www-authenticate']).toContain('error="insufficient_scope"');
    expect(missing.headers['www-authenticate']).toContain('scope="contacts:write"');
    // Outro escopo do mesmo assunto não serve: vale o nome que a pessoa autorizou.
    expect((await call('/prova/titulos', (await tokens('ana', { scope: 'invoices:read' })).access_token)).json().code).toBe('OAUTH_INSUFFICIENT_SCOPE');
    people.ana!.access = { ...FULL, grants: [] };
    const demoted = await call('/prova/titulos', token);
    expect([demoted.statusCode, demoted.json().code]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    expect(demoted.headers['www-authenticate']).toBeUndefined();
  });

  it('módulo da empresa desligado vale na chamada seguinte', async () => {
    const { tokens, call, modules } = await setup();
    const { access_token: token } = await tokens();
    for (const name of ['api-dev', 'finance']) {
      expect((await call('/prova/titulos', token)).statusCode).toBe(200);
      modules.off.add(name);
      expect((await call('/prova/titulos', token)).json().code, name).toBe('WORKSPACE_MODULE_NOT_INSTALLED');
      modules.off.clear();
    }
  });

  it('identificador de outra empresa no corpo, na consulta, no cabeçalho ou no caminho → 404 igual', async () => {
    const { tokens, call } = await setup();
    const { access_token: token } = await tokens('ana', { scope: 'receivables:read contacts:write contacts:read' });
    const post = (payload: object) => call('/prova/clientes', token, { method: 'POST', payload });
    const attempts = [
      await call('/prova/titulos', token, { query: { companyId: 'empresa-b' } }), await call('/prova/titulos?company_id=empresa-a&company_id=empresa-b', token),
      await call('/prova/titulos', token, { headers: { 'x-company-id': 'empresa-b' } }), await call('/prova/titulos', token, { headers: { 'x-tenant-id': 'outro' } }),
      await post({ companyId: 'empresa-b' }), await post({ params: { arguments: [{ Company_ID: 'empresa-b' }] } }), await post({ tenantId: 'outro' }), await post({ companyIds: ['empresa-a', 'empresa-b'] }), await post({ companyId: { $ne: 'x' } }),
      await call('/prova/empresa/empresa-b', token),
    ];
    for (const answer of attempts) expect([answer.statusCode, answer.json().code]).toEqual([404, 'OAUTH_RECORD_NOT_FOUND']);
    expect((await post({ companyId: 'empresa-a', nome: 'x' })).statusCode).toBe(200);
    expect((await call('/prova/empresa/empresa-a', token)).statusCode).toBe(200);
  });

  it('por chamada (MCP): a ferramenta confere escopo, perfil e módulo dela', async () => {
    const { tokens, call, people, modules } = await setup();
    const run = (token: string) => call('/prova/ferramenta', token, { method: 'POST', payload: {} });
    expect((await run((await tokens('ana', { resource: MCP, scope: 'receivables:read' })).access_token)).json().code).toBe('OAUTH_INSUFFICIENT_SCOPE');
    const { access_token: token } = await tokens('ana', { resource: MCP, scope: 'inventory:read' });
    expect((await run(token)).statusCode).toBe(200);
    modules.off.add('inventory');
    expect((await run(token)).statusCode).toBe(409);
    modules.off.clear();
    people.ana!.access = { ...FULL, grants: [] };
    expect((await run(token)).json().code).toBe('ACCESS_ACTION_DENIED');
  });

  it('se o perfil recortado não chegar às rotas, a chamada falha fechada', async () => {
    const { app, tokens, call } = await setup();
    const { access_token: token } = await tokens();
    (app.access as { forRequest: unknown }).forRequest = async () => FULL;
    expect((await call('/prova/titulos', token)).statusCode).toBe(500);
  });
});

describe('F7-B3: aplicativos conectados e cadastrados', () => {
  it('cada pessoa vê e desconecta os seus; dono e administrador, os da empresa', async () => {
    const { tokens, call, jwt, app } = await setup();
    const ana = await tokens();
    const beto = await tokens('beto', {}, ['receivables:read']);
    const list = async (who: string, all = false) => (await call('/api/oauth/grants', await jwt(who), all ? { query: { todos: 'true' } } : {})).json();
    const [mine] = (await list('ana')).data;
    expect(mine).toMatchObject({ clientName: '<b>Assistente</b> SINTETICO', userId: 'ana', scopes: [{ scope: 'receivables:read', label: 'Ver contas a receber' }, { scope: 'contacts:write' }] });
    expect(JSON.stringify(mine)).not.toContain('dz23_o');
    expect((await list('ana', true)).data).toHaveLength(2);
    expect((await list('beto', true)).code).toBe('OAUTH_CLIENT_ADMIN_REQUIRED');
    const drop = async (who: string, id: string) => (await app.inject({ method: 'DELETE', url: `/api/oauth/grants/${id}`, headers: { authorization: `Bearer ${await jwt(who)}` } })).statusCode;
    expect(await drop('beto', mine.id)).toBe(404);
    expect((await call('/prova/titulos', ana.access_token)).statusCode).toBe(200);
    expect(await drop('ana', (await list('beto')).data[0].id)).toBe(200);
    expect((await call('/prova/titulos', beto.access_token)).statusCode).toBe(401);
    expect(await drop('ana', mine.id)).toBe(200);
    expect(await drop('ana', 'nao-e-uuid')).toBe(404);
  });

  it('cadastro manual: só dono ou administrador que edita as configurações, antes de ler o corpo', async () => {
    const { app, jwt, people, repository } = await setup();
    const create = async (who: string, payload: object) => app.inject({ method: 'POST', url: '/api/oauth/clients', headers: { authorization: `Bearer ${await jwt(who)}` }, payload });
    const good = { name: 'Sistema SINTETICO', redirectUris: [REDIRECT], confidential: true };
    expect((await create('beto', {})).json().code).toBe('OAUTH_CLIENT_ADMIN_REQUIRED');
    people.ana!.access = { ...FULL, grants: [] };
    expect((await create('ana', {})).json().code).toBe('ACCESS_ACTION_DENIED');
    people.ana!.access = FULL;
    expect((await create('ana', {})).statusCode).toBe(400);
    expect((await create('ana', { ...good, redirectUris: ['http://site.exemplo/'] })).json().code).toBe('OAUTH_INVALID_REQUEST');
    expect(repository.state.clients).toHaveLength(0);
    expect((await create('ana', good)).statusCode).toBe(201);
    expect(repository.state.events.at(-1)).toMatchObject({ action: 'cliente_cadastrado', userId: 'ana' });
  });

  it('segredo mostrado uma vez e guardado só como resumo; funciona na troca; desativar derruba', async () => {
    const context = await setup();
    const { app, jwt, repository, form, call } = context;
    const headers = { authorization: `Bearer ${await jwt('ana')}` };
    const { client, clientSecret } = (await app.inject({ method: 'POST', url: '/api/oauth/clients', headers, payload: { name: 'Sistema SINTETICO', redirectUris: [REDIRECT], confidential: true } })).json().data;
    const listed = await app.inject({ method: 'GET', url: '/api/oauth/clients', headers });
    expect(listed.json().data).toMatchObject([{ id: client.id, clientId: client.clientId, hasSecret: true, disabledAt: null }]);
    for (const text of [listed.body, JSON.stringify(repository.state)]) expect(text).not.toContain(clientSecret);
    expect(listed.body).not.toContain(repository.state.clients[0]!.secretHash!);
    const swap = async (secret: string) => {
      const code = new URL((await context.consent('ana', { client_id: client.clientId })).json().data.redirectTo).searchParams.get('code')!;
      return form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: VERIFIER }, { authorization: `Basic ${Buffer.from(`${client.clientId}:${secret}`).toString('base64')}` });
    };
    const wrong = await swap('errado');
    expect([wrong.statusCode, wrong.json().error, wrong.headers['www-authenticate']]).toEqual([401, 'invalid_client', 'Basic realm="oauth"']);
    const token = (await swap(clientSecret)).json().access_token;
    expect((await call('/prova/titulos', token)).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/oauth/clients/${client.id}`, headers: { authorization: `Bearer ${await jwt('beto')}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/oauth/clients/${client.id}`, headers })).statusCode).toBe(200);
    expect((await call('/prova/titulos', token)).statusCode).toBe(401);
  });
});

describe('F7-K2: o que a conexão pode nasce na autorização', () => {
  const allow = async (context: Context, over: Record<string, string>, scopes: string[], connection?: object) => {
    const query = context.params(over);
    const { requestHash, formToken } = (await context.view('ana', query)).json().data;
    return context.decide('ana', { params: query, requestHash, formToken, companyId: 'empresa-a', decision: 'permitir', scopes, ...(connection ? { connection } : {}) });
  };
  const MCP_GROUPS = { resource: MCP, scope: 'grupo:consultar grupo:fiscal' };

  it('a tela mostra as três escolhas, o que o perfil não alcança apagado com motivo, os limites e o texto da verdade', async () => {
    const { view, params } = await setup();
    const { data } = (await view('ana', params(MCP_GROUPS))).json();
    expect(data.permissions).toEqual([]);
    expect(data.connection).toMatchObject({
      defaultChoice: 'consultar', requestedGroups: ['consultar', 'fiscal'], catalogVersion: 1, limits: { perActionCents: 500_000, perDayCents: 2_000_000 },
      choices: [{ choice: 'consultar', allowed: ['consultar.cadastros', 'consultar.financeiro'] }, { choice: 'dia_a_dia', allowed: ['cadastrar.cadastros', 'consultar.cadastros', 'consultar.financeiro'] }, { choice: 'tudo' }],
    });
    expect(data.connection.groups.find((item: { group: string }) => item.group === 'fiscal')).toMatchObject({ available: false, reason: expect.stringContaining('perfil') });
    expect(data.connection.truth).toContain('não tem como saber se foi você ou a IA');
    expect(data.limits.join(' ')).not.toContain('não aprova');
    expect((await view()).json().data.connection).toBeNull();
  });

  it('sem escolher, nasce só consultar, mesmo que o aplicativo tenha pedido mais; a trilha e a conexão vão juntas', async () => {
    const context = await setup();
    expect((await allow(context, MCP_GROUPS, [])).statusCode).toBe(200);
    expect(context.repository.state.grants[0]!.scopes).toEqual(['grupo:consultar']);
    expect(context.repository.connections).toMatchObject([{ id: context.repository.state.grants[0]!.id, kind: 'aplicativo', ownerId: 'ana', allowed: ['consultar.cadastros', 'consultar.financeiro'], catalogVersion: 1 }]);
  });

  it('dia a dia e marcadas uma a uma valem até onde o perfil vai; acima dele, inexistente ou grupo na lista de permissões → recusado', async () => {
    const context = await setup();
    await allow(context, MCP_GROUPS, [], { choice: 'dia_a_dia' });
    await allow(context, MCP_GROUPS, [], { allowed: ['cadastrar.cadastros'] });
    expect(context.repository.state.grants.map((grant) => grant.scopes)).toEqual([['grupo:cadastrar', 'grupo:consultar'], ['grupo:cadastrar']]);
    for (const [scopes, connection] of [[[], { allowed: ['fiscal.fiscal'] }], [[], { allowed: ['cadastrar.vendas'] }], [[], { allowed: [] }], [['grupo:fiscal'], { choice: 'tudo' }]] as const) {
      expect((await allow(context, MCP_GROUPS, [...scopes], connection)).json().code).toBe('OAUTH_CONSENT_SCOPES_INVALID');
    }
    expect((await allow(context, MCP_GROUPS, [], { choice: 'tudo', allowed: ['cadastrar.cadastros'] })).statusCode).toBe(400);
    expect(context.repository.state.grants).toHaveLength(2);
  });

  it('aplicativo que só pediu os nomes antigos não ganha o catálogo', async () => {
    const context = await setup();
    expect((await allow(context, {}, ['receivables:read'], { choice: 'tudo' })).json().code).toBe('OAUTH_CONSENT_SCOPES_INVALID');
    expect((await allow(context, {}, ['receivables:read'])).statusCode).toBe(200);
    expect(context.repository.state.grants[0]!.scopes).toEqual(['receivables:read']);
    expect(context.repository.connections[0]!.allowed).toEqual([]);
  });

  it('pausada: nem lê, com 403 (o aplicativo guarda o token); retomada, o mesmo token volta', async () => {
    const { tokens, call, repository, logs } = await setup();
    const { access_token: token } = await tokens();
    const { id } = repository.state.grants[0]!;
    repository.paused.add(id);
    const answer = await call('/prova/titulos', token);
    expect([answer.statusCode, answer.json().code]).toEqual([403, 'OAUTH_CONNECTION_PAUSED']);
    expect(logs.join('')).not.toContain('delegated_access_unavailable');
    repository.paused.clear();
    expect((await call('/prova/titulos', token)).statusCode).toBe(200);
    repository.connectionPaused = async () => { throw new Error('banco fora SINTETICO'); };
    expect((await call('/prova/titulos', token)).statusCode).toBe(503);
  });

  it('token nenhum muda limite, grupo, pausa nem a empresa: 401 antes do corpo', async () => {
    const { tokens, app, viewers } = await setup();
    const { access_token: token } = await tokens();
    const id = '11111111-1111-4111-8111-111111111111';
    for (const [method, url] of [['GET', `/api/connections/${id}/permissions`], ['PUT', `/api/connections/${id}/permissions`], ['POST', `/api/connections/${id}/pause`], ['POST', `/api/connections/${id}/resume`],
      ['GET', '/api/connections/settings'], ['PUT', '/api/connections/settings']] as const) {
      for (const authorization of [`Bearer ${token}`, `Bearer dz23_live_${'a'.repeat(43)}`]) expect((await app.inject({ method, url, headers: { authorization }, ...(method === 'PUT' ? { payload: {} } : {}) })).statusCode, `${method} ${url}`).toBe(401);
    }
    expect(viewers).toEqual([]);
  });

  it('a rota diz quem administra e se a entrada é recente; empresa só para quem administra', async () => {
    const { call, jwt, people, viewers, app } = await setup();
    const url = '/api/connections/11111111-1111-4111-8111-111111111111/permissions';
    await call(url, await jwt('ana'));
    people.beto!.sessionAgeMs = 15 * 60_000 + 1_000;
    await call(url, await jwt('beto'));
    expect(viewers.map(({ userId, admin, recentSession }) => ({ userId, admin, recentSession }))).toEqual([{ userId: 'ana', admin: true, recentSession: true }, { userId: 'beto', admin: false, recentSession: false }]);
    expect((await call('/api/connections/settings', await jwt('beto'))).statusCode).toBe(403);
    expect((await call('/api/connections/nao-e-uuid/permissions', await jwt('ana'))).statusCode).toBe(404);
    const put = async (payload: object) => (await app.inject({ method: 'PUT', url, headers: { authorization: `Bearer ${await jwt('ana')}` }, payload })).statusCode;
    for (const payload of [{}, { choice: 'dono' }, { limits: { perDayCents: 10.5 } }, { limits: { perDayCents: -1 } }, { allowed: [], choice: 'tudo' }, { paused: false }]) expect(await put(payload), JSON.stringify(payload)).toBe(400);
    expect(await put({ choice: 'tudo' })).toBe(200);
  });
});

it('F7-B3: código, token, segredo, estado e retorno não aparecem no log (nível trace), nem com erro', async () => {
  const context = await setup();
  const { form, call, logs, consent } = context;
  const first = await context.tokens();
  const redirectTo = (await consent()).json().data.redirectTo as string;
  const code = new URL(redirectTo).searchParams.get('code')!;
  await form('/oauth/token', { grant_type: 'authorization_code', client_id: CIMD, code, code_verifier: 'curto', redirect_uri: REDIRECT });
  await context.app.inject(`/oauth/authorize?${new URLSearchParams(context.params()).toString()}`);
  await call('/tela/titulos', first.access_token);
  await call('/prova/titulos', first.access_token, { query: { companyId: 'empresa-b' } });
  context.repository.findToken = async () => { throw new Error('banco fora SINTETICO'); };
  expect((await call('/prova/titulos', first.access_token)).statusCode).toBe(503);
  const text = logs.join('');
  expect(text).toContain('request_completed');
  for (const secret of [first.access_token, first.refresh_token, code, STATE, redirectTo, REDIRECT, VERIFIER, encodeURIComponent(REDIRECT)]) expect(text.includes(secret), secret.slice(0, 12)).toBe(false);
  expect(text).not.toMatch(/dz23_o(?:at|rt|ac|cs)_/u);
});
