import { randomUUID } from 'node:crypto';
import { AsyncResource } from 'node:async_hooks';

import Fastify from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { requireAccess } from '../api/src/access-control/require-access.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { ConnectionUsageError, needsTouch, refused } from '../api/src/connection-permissions/types.js';
import { createLoggerOptions } from '../api/src/core/logger.js';
import { successResponse } from '../api/src/core/responses.js';
import { claimDispatch, withDispatchTicket } from '../api/src/function-catalog/dispatch-context.js';
import { createFunctionDispatcher, dispatchProblem, fit } from '../api/src/function-catalog/dispatcher.js';
import { READ_ROUTES } from '../api/src/function-catalog/index.js';
import { DelegatedPrincipalService, withoutOwner } from '../api/src/oauth-server/delegated-principal.js';
import { registerAuthPlugin } from '../api/src/plugins/auth.js';
import { registerDelegatedAuthPlugin, requireHumanSession } from '../api/src/plugins/delegated-auth.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerLoggerPlugin } from '../api/src/plugins/logger.js';
import { registerSecurityPlugins } from '../api/src/plugins/security.js';
import { moduleMemoryOf } from '../api/src/public-api/v1/module-memory.js';
import { requireAuthentication, requirePermission } from '../api/src/security/index.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RouteAccessDecision } from '../api/src/access-control/route-access-inventory.js';
import type { AccessGrant, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ReservationInput, Reservation, UsageOutcome } from '../api/src/connection-permissions/usage.js';
import type { UseCheck } from '../api/src/connection-permissions/types.js';
import type { DispatchTicket } from '../api/src/function-catalog/dispatch-context.js';
import type { DispatchFile, DispatchPrincipal, DispatchRequest, FunctionDispatcherOptions } from '../api/src/function-catalog/dispatcher.js';
import type { FunctionCard, RouteKey } from '../api/src/function-catalog/index.js';

/*
 * F7-K3: o despacho interno com os plugins reais de segurança, sessão, guarda do token e erro, sem banco. As 20 rotas da tela no app inteiro
 * com Postgres estão em f7-despacho-interno.integration.test.ts. Dados e fichas SINTETICOS.
 */
const A = { tenantId: 'inquilino-sintetico', companyId: 'empresa-a' };
const CONNECTION = '11111111-1111-4111-8111-111111111111';
const UNIT = '22222222-2222-4222-8222-222222222222';
const ALL_SCOPES = { bankAccountIds: 'all', costCenterIds: 'all' } as const;
const grants = (...list: AccessGrant[]): EffectiveAccess => ({ profileId: 'p', profileName: 'Perfil SINTETICO', isOwner: false, scopes: ALL_SCOPES, grants: list });
const SELLER = grants({ resource: 'sales', actions: ['view', 'create'], ownOnly: true }, { resource: 'products', actions: ['view'], ownOnly: false });
const OWNER: EffectiveAccess = { ...grants(), isOwner: true };

const card = (route: RouteKey, over: Partial<FunctionCard> = {}): FunctionCard => ({
  key: 'vendas.prova', title: 'Prova', description: 'Prova SINTETICA.', keywords: [], route, groups: ['consultar'], area: 'vendas', risk: 'leitura', input: {}, foreignText: false,
  retry: { kind: 'unica' }, directory: false, since: 1, ...over,
});
const action = (route: RouteKey, over: Partial<FunctionCard> = {}): FunctionCard => card(route, { groups: ['vender_cobrar'], risk: 'medio', ...over });
const id = z.strictObject({ id: z.string() });

const profile: RouteAccessDecision = { kind: 'profile', checks: [['sales', 'view']], probe: 'deny' };
const kind = (name: 'role' | 'member'): RouteAccessDecision => ({ kind: name, reason: 'SINTETICO' });
const ROUTES: Record<string, RouteAccessDecision> = {
  'GET /api/vendas': profile, 'GET /api/vendas/:id': profile, 'GET /api/vendas/resumo': profile, 'POST /api/vendas': profile, 'POST /api/vendas/:id/receber': profile, 'DELETE /api/vendas/:id': profile, 'GET /api/vendas/:id/itens/:item': profile,
  'GET /api/grande': profile, 'GET /api/planilha': profile, 'GET /api/redireciona': profile, 'GET /api/lenta': profile, 'GET /api/dono': profile, 'GET /api/unidades': profile, 'GET /api/pessoa': kind('member'),
  'GET /api/aninhada': profile, 'GET /api/de-token': profile, 'POST /api/demorou': profile, 'GET /api/papel': kind('role'), 'POST /api/quebra': profile, 'POST /api/lenta': profile, 'POST /api/recusa': profile, 'GET /api/vazia': profile, 'GET /api/cai': profile,
};

const apps: FastifyInstance[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(apps.splice(0).map((app) => app.close())); });

type SetupOptions = Partial<Pick<FunctionDispatcherOptions, 'timeoutMs' | 'maxRows' | 'maxBytes' | 'storeFile'>> & { env?: NodeJS.ProcessEnv; checkDelayMs?: number };

async function setup({ env = {}, checkDelayMs = 0, ...over }: SetupOptions = {}) {
  const logs: string[] = [];
  const people: Record<string, { member: boolean; active: boolean; role: string; access: EffectiveAccess }> = {
    beto: { member: true, active: true, role: 'sales', access: SELLER }, ana: { member: true, active: true, role: 'company_owner', access: OWNER },
  };
  const state = { paused: false, broken: false, sequence: [] as string[], check: { status: 'ok' } as UseCheck, reservation: { status: 'ok', day: '2027-01-10', replayed: false } as Reservation, reservations: [] as ReservationInput[], settled: [] as [string, UsageOutcome][] };
  const hits: { route: string; authKind: string; body: unknown; params: unknown; query: unknown; headers: Record<string, unknown>; ip: string }[] = [];
  const config = ConfigService.fromEnv(validEnv({ LOG_LEVEL: 'trace', RATE_LIMIT_MAX: '100000', ...env }));
  const app: FastifyInstance = Fastify({ logger: { ...createLoggerOptions(config.env), stream: { write: (line: string) => { logs.push(line); } } }, disableRequestLogging: true, genReqId: () => randomUUID() });
  apps.push(app);
  const users = { validateUserActive: async ({ userId }: { userId: string }) => (people[userId]?.active ? { valid: true, context: { userId } } : { valid: false, code: 'USER_BLOCKED' }) };
  const membership = { resolveMembership: async (_context: unknown, input: { actorId: string; companyId?: string }) => {
    if (state.broken) throw new Error('banco fora SINTETICO');
    const person = people[input.actorId];
    if (!person?.member) return { success: false, code: 'MEMBERSHIP_COMPANY_NOT_FOUND', message: '' };
    const base = { id: 'v', tenantId: A.tenantId, actorId: input.actorId, status: 'active' };
    return { success: true, context: {
      actorId: input.actorId, tenantId: A.tenantId, companyId: input.companyId, tenantMembership: { ...base, role: 'operator' }, companyMembership: { ...base, companyId: input.companyId, role: person.role },
      tenantRole: 'operator', companyRole: person.role, status: 'active', allowedCompanyIds: ['empresa-a', 'empresa-b'], allowedBusinessUnitIds: [], roles: [person.role],
    } };
  } };
  const access = {
    effectiveFor: async (_tenant: string, _company: string, userId: string) => people[userId]!.access,
    forRequest: async (request: FastifyRequest) => request.delegated?.access ?? people[request.actor!.id]!.access,
  };
  const principals = new DelegatedPrincipalService({
    oauth: { introspect: async () => ({ active: false }) }, repository: { withFamily: vi.fn(), scopeDenial: async () => null, connectionPaused: async () => state.paused }, users, membership, access,
  } as never);
  for (const [name, value] of Object.entries({
    users, membership, access, sessions: { validateSession: async (sessionId: string) => ({ valid: true, session: { userId: sessionId.replace('sessao-', ''), tenantId: A.tenantId } }) },
    oauthServer: { principals, endpoints: {} }, workspaceModuleAccess: { assertEnabled: async () => undefined },
    database: { withTenantScope: async (_scope: unknown, work: (tx: unknown) => unknown) => work({ execute: async () => ({ rows: [{ id: UNIT }] }) }) },
  })) app.decorate(name as never, value as never);
  await registerSecurityPlugins(app, config);
  await registerAuthPlugin(app, config);
  await registerDelegatedAuthPlugin(app, { routes: [{ method: 'GET', url: '/api/de-token', resource: 'api', scope: 'contacts:read', action: 'view' }] });
  await registerLoggerPlugin(app);
  await registerErrorHandlerPlugin(app);

  const seen = (request: FastifyRequest) => { state.sequence.push('rota'); hits.push({ route: `${request.method} ${request.routeOptions.url}`, authKind: request.authKind, body: request.body, params: request.params, query: request.query, headers: request.headers, ip: request.ip }); };
  const sales = async (request: FastifyRequest, action: 'view' | 'create' = 'view') => { requireAuthentication(request); seen(request); return requireAccess(request, { resource: 'sales', action }); };
  const gate: { release: () => void; held: Promise<void> } = { release: () => undefined, held: Promise.resolve() };
  gate.held = new Promise((resolve) => { gate.release = resolve; });

  app.get('/api/vendas', async (request) => { await sales(request); return successResponse({ items: [{ id: '1', note: 'texto SINTETICO' }], query: request.query }, request.id); });
  app.get('/api/vendas/resumo', async (request) => { seen(request); return successResponse({ segredo: 'rota B' }, request.id); });
  app.get('/api/vendas/:id', async (request) => { await sales(request); throw Object.assign(new Error('Venda não encontrada.'), { statusCode: 404, code: 'SALE_NOT_FOUND', expose: true }); });
  app.get('/api/vendas/:id/itens/:item', async (request) => { await sales(request); return successResponse(request.params, request.id); });
  app.delete('/api/vendas/:id', async (request) => { seen(request); return successResponse({ apagou: true }, request.id); });
  app.post('/api/vendas', async (request) => { await sales(request, 'create'); return successResponse({ id: 'nova', body: request.body }, request.id); });
  app.post('/api/vendas/:id/receber', async (request) => { await sales(request, 'create'); return successResponse({ recebido: true }, request.id); });
  app.post('/api/recusa', async (request) => { seen(request); throw Object.assign(new Error('Estoque insuficiente.'), { statusCode: 422, code: 'STOCK_SHORT', expose: true }); });
  app.post('/api/quebra', async (request) => { seen(request); throw new Error('caiu SINTETICO'); });
  app.post('/api/lenta', async (request) => { seen(request); await gate.held; return successResponse({ ok: true }, request.id); });
  app.get('/api/lenta', async (request) => { seen(request); await gate.held; return successResponse({ lido: 'segredo SINTETICO' }, request.id); });
  app.get('/api/grande', async (request) => { seen(request); return successResponse({ items: Array.from({ length: 250 }, (_, index) => ({ index, tags: Array.from({ length: 3 }, () => 'x') })), total: 250 }, request.id); });
  app.get('/api/planilha', async (request, reply) => { seen(request); return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', "attachment; filename=\"vendas.csv\"; filename*=UTF-8''vendas%20do%20m%C3%AAs.csv").send('a;b\r\n1;2'); });
  app.get('/api/redireciona', async (request, reply) => { seen(request); return reply.redirect('https://arquivos.sintetico.exemplo/x?assinatura=1', 302); });
  app.get('/api/de-token', { config: { authentication: 'custom', delegated: { resource: 'api', scope: 'contacts:read', action: 'view' } } }, async (request) => { seen(request); return successResponse({}, request.id); });
  app.post('/api/demorou', async (request) => { seen(request); throw Object.assign(new Error('Demorou.'), { statusCode: 408, code: 'REQUEST_TIMEOUT', expose: true }); });
  app.get('/api/vazia', async (request, reply) => { seen(request); return reply.code(204).send(); });
  app.get('/api/cai', async (request) => { seen(request); throw new Error('caiu SINTETICO'); });
  app.get('/api/dono', async (request) => { seen(request); const effective = await request.server.access.forRequest(request); return successResponse({ isOwner: effective.isOwner, grants: effective.grants.length, personIsOwner: request.delegated?.personIsOwner }, request.id); });
  app.get('/api/unidades', async (request) => { requirePermission(request, 'workspace:data:write', { ...A, businessUnitId: UNIT, scope: 'company' }); return successResponse({ ok: true }, request.id); });
  app.get('/api/pessoa', { preValidation: async (request) => { requireHumanSession(request); } }, async (request) => successResponse({}, request.id));
  app.get('/api/papel', async (request) => { seen(request); return successResponse({}, request.id); });
  app.get('/api/aninhada', async (request) => {
    seen(request);
    const inner = await request.server.inject({ method: 'GET', url: '/api/vendas' });
    const again = await dispatcher.dispatch(ask(card('GET /api/vendas'))).then(() => 'despachou', (error: Error) => error.message);
    return successResponse({ inner: inner.statusCode, again }, request.id);
  });

  const cards = new Map<string, FunctionCard>();
  const files: DispatchFile[] = [];
  const dispatcher = createFunctionDispatcher(app, {
    cardOf: (key) => cards.get(key), inventory: ROUTES,
    usage: {
      check: async () => { state.sequence.push('confere'); if (checkDelayMs > 0) await new Promise((resolve) => { setTimeout(resolve, checkDelayMs); }); if (state.broken) throw new Error('banco fora SINTETICO'); return state.check; },
      reserve: async (input) => { state.sequence.push('reserva'); state.reservations.push(input); return state.reservation; },
      settle: async (_connection, operationId, outcome) => { state.sequence.push(outcome); state.settled.push([operationId, outcome]); },
    },
    storeFile: async (file) => { files.push(file); return { link: 'https://arquivos.sintetico.exemplo/temporario', expiresInSeconds: 300 }; },
    ...over,
  });
  await app.ready();

  const principal = (userId = 'beto', more: Partial<DispatchPrincipal> = {}): DispatchPrincipal => ({
    tokenId: 't', grantId: CONNECTION, clientId: 'c', scopes: ['grupo:consultar', 'grupo:vender_cobrar'], resource: 'r', expiresAt: new Date(Date.now() + 60_000),
    actor: { id: userId } as never, membershipContext: { ...A } as never, ...more,
  });
  const ask = (target: FunctionCard, more: Partial<DispatchRequest> = {}): DispatchRequest => {
    cards.set(target.key, target);
    return { principal: principal(), card: target, input: {}, signal: new AbortController().signal, ...more };
  };
  const run = (target: FunctionCard, more: Partial<DispatchRequest> = {}) => dispatcher.dispatch(ask(target, more));
  const failure = (work: Promise<unknown>) => work.then((value) => { throw new Error(`devia ter falhado: ${JSON.stringify(value)}`); }, (error: { code?: string; outcome?: string; reason?: string; statusCode?: number; message: string }) => error);
  const jwt = async (who: string) => new SignJWT({ tenantId: A.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [A], sessionId: `sessao-${who}` })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(who).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  const screen = async (url: string, who = 'beto') => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${await jwt(who)}` } });
  return { app, people, state, hits, logs, files, gate, dispatcher, principal, ask, run, failure, screen, cards };
}

const VENDA = card('GET /api/vendas/:id', { input: { params: id } });
const LISTA = card('GET /api/vendas', { input: { query: z.strictObject({ status: z.string().optional(), dia: z.array(z.string()).optional() }) } });
const NOVA = action('POST /api/vendas', { input: { body: z.object({ total: z.number(), chave: z.string().optional() }) }, retry: { kind: 'chave', field: 'chave' }, amountCents: (input) => (input as { body: { total: number } }).body.total });

describe('F7-K3: a ficha A não alcança a rota B', () => {
  it('parâmetro que cairia numa rota irmã responde registro não encontrado, e nenhuma das duas rotas roda', async () => {
    const t = await setup();
    const answer = await t.run(VENDA, { input: { params: { id: 'resumo' } } });
    expect(answer).toMatchObject({ status: 404, data: { error: { code: 'OAUTH_RECORD_NOT_FOUND', message: 'Registro não encontrado.' } } });
    expect(t.hits).toEqual([]);
  });

  it.each(['..', '.', '../resumo', 'x/../resumo', '1/itens/2', '%2e%2e', '1%2Fitens%2F2', '1?status=x', '1#x', '..\\resumo', '1\u0000', '1\r\nauthorization: x', '', 'x'.repeat(201), { a: 1 }, ['1'], null])('parâmetro de caminho %j é recusado antes de qualquer rota', async (value) => {
    const t = await setup();
    expect(await t.failure(t.run(VENDA, { input: { params: { id: value } } }))).toMatchObject({ code: 'FUNCTION_INPUT_INVALID' });
    expect(t.hits).toEqual([]);
  });

  it('acento e espaço chegam inteiros; faltar um parâmetro ou mandar outro é recusado', async () => {
    const t = await setup();
    const two = card('GET /api/vendas/:id/itens/:item', { input: { params: z.strictObject({ id: z.string(), item: z.string() }) } });
    expect(await t.run(two, { input: { params: { id: 'José da Silva', item: 7 } } })).toMatchObject({ status: 200, data: { data: { id: 'José da Silva', item: '7' } } });
    for (const params of [{ id: '1' }, { id: '1', item: '2', url: '/api/papel' }, undefined, 'x']) expect(await t.failure(t.run(two, { input: { params } })), JSON.stringify(params)).toMatchObject({ code: 'FUNCTION_INPUT_INVALID' });
  });

  it('método, endereço e cabeçalho não são campos: vêm da ficha', async () => {
    const t = await setup();
    for (const extra of [{ method: 'DELETE' }, { url: '/api/papel' }, { headers: { authorization: 'x' } }, { route: 'GET /api/papel' }, { principal: 'ana' }]) {
      expect(await t.failure(t.run(VENDA, { input: { params: { id: '1' }, ...extra } })), JSON.stringify(extra)).toMatchObject({ code: 'FUNCTION_INPUT_INVALID' });
    }
    expect(t.hits).toEqual([]);
    await t.run(VENDA, { input: { params: { id: '1' } } });
    expect(t.hits.map((hit) => hit.route)).toEqual(['GET /api/vendas/:id']);
    expect(t.hits[0]!.headers).not.toHaveProperty('authorization');
  });

  it('filtro ou corpo que a ficha não declara é recusado; o declarado chega como a tela mandaria', async () => {
    const t = await setup();
    expect(await t.failure(t.run(LISTA, { input: { query: { empresa: 'x' } } }))).toMatchObject({ code: 'FUNCTION_INPUT_INVALID', message: expect.stringContaining('empresa') });
    expect(await t.failure(t.run(LISTA, { input: { query: { status: { a: 1 } } } }))).toMatchObject({ code: 'FUNCTION_INPUT_INVALID' });
    expect(await t.failure(t.run(LISTA, { input: { body: {} } }))).toMatchObject({ code: 'FUNCTION_INPUT_INVALID' });
    expect(await t.failure(t.run(NOVA, { input: { body: { total: 1, approvedBy: 'x' } }, idempotencyKey: randomUUID() }))).toMatchObject({ code: 'FUNCTION_INPUT_INVALID' });
    expect(t.hits).toEqual([]);
    expect(await t.run(LISTA, { input: { query: { status: 'a&dia=9', dia: ['1', '2'] } } })).toMatchObject({ data: { data: { query: { status: 'a&dia=9', dia: ['1', '2'] } } } });
  });

  it('só a ficha do catálogo: uma igual, montada por fora, é recusada', async () => {
    const t = await setup();
    const request = t.ask(LISTA);
    expect(await t.failure(t.dispatcher.dispatch({ ...request, card: { ...LISTA } }))).toMatchObject({ code: 'FUNCTION_NOT_DISPATCHABLE' });
    expect(await t.failure(t.dispatcher.dispatch({ ...request, card: { ...LISTA, key: 'nao.existe' } }))).toMatchObject({ code: 'FUNCTION_NOT_DISPATCHABLE' });
    expect(t.state.sequence).toEqual([]);
  });
});

describe('F7-K3: rota que nenhuma função alcança', () => {
  it.each([
    ['GET /api/papel', {}, 'papel'], ['GET /api/nao-existe', {}, 'fora do inventário'], ['GET /api/vendas', { risk: 'tela', exception: 'acesso' }, 'só na tela'], ['DELETE /api/vendas/:id', {}, 'consulta que apaga'],
    ['GET /api/vendas/*', {}, 'curinga'], ['GET /api/vendas/../papel', {}, 'caminho relativo'], ['TRACE /api/vendas', {}, 'método'],
  ] as const)('%s é recusada (%o)', async (route, over) => {
    const t = await setup();
    expect(await t.failure(t.run(card(route as RouteKey, over as Partial<FunctionCard>)))).toMatchObject({ code: 'FUNCTION_NOT_DISPATCHABLE', statusCode: 403 });
    expect(t.hits).toEqual([]);
    expect(t.state.sequence).toEqual([]);
  });

  it('no inventário inteiro, nem consulta nem ação alcança sessão, senha, token, chave, webhook, conexão, papel ou plataforma', () => {
    const forbidden = /\/(?:auth|oauth|integration-oauth|developer|webhooks|platform|internal|public|connections|passkeys|claims)(?:\/|$)|api-keys|\/api\/v1\//u;
    const administration = /^(?:POST|PUT|PATCH|DELETE) .*\/(?:access|users|certificates?|billing|integration-connections)(?:\/|$)/u;
    const routes = Object.entries(ROUTE_ACCESS_INVENTORY);
    let sensitive = 0;
    for (const [route, decision] of routes) {
      const bad = forbidden.test(route) || ['role', 'platform', 'internal', 'api-key', 'public'].includes(decision.kind);
      if (bad) { sensitive += 1; expect(dispatchProblem(card(route as RouteKey)), route).not.toBeNull(); }
      if (bad || decision.kind === 'self' || administration.test(route)) expect(dispatchProblem(action(route as RouteKey)), route).not.toBeNull();
    }
    expect(sensitive).toBeGreaterThan(150);
    expect(dispatchProblem(card('GET /api/sales/documents'))).toBeNull();
  });

  it('as consultas do catálogo que ficam só na tela são estas, e nenhuma outra', () => {
    expect(READ_ROUTES.filter((route) => dispatchProblem(card(route)) !== null).sort()).toEqual([
      'GET /api/developer/api-keys', 'GET /api/developer/logs', 'GET /api/developer/test-company', 'GET /api/developer/webhooks', 'GET /api/developer/webhooks/alerts', 'GET /api/developer/webhooks/deliveries',
      'GET /api/integration-oauth', 'GET /api/oauth/clients', 'GET /api/oauth/grants', 'GET /api/whatsapp/evolution/connection-state',
    ]);
  });

  it('rota feita para token não aceita o bilhete', async () => {
    const t = await setup();
    expect(await t.run(card('GET /api/de-token'))).toMatchObject({ status: 404, data: { error: { code: 'OAUTH_RECORD_NOT_FOUND' } } });
    expect(t.hits).toEqual([]);
  });

  it('rota que pede uma pessoa com sessão recusa o despacho', async () => {
    const t = await setup();
    expect(await t.run(card('GET /api/pessoa'))).toMatchObject({ status: 401, data: { error: { code: 'AUTH_REQUIRED' } } });
  });
});

describe('F7-K3: o bilhete não se forja', () => {
  const forged = { 'x-dispatch': '1', 'x-dz23-dispatch': 'vendas.prova', 'x-function-key': 'vendas.prova', 'x-delegated': 'true', 'x-user-id': 'ana', 'user-agent': 'dz23-funcao', 'x-forwarded-for': '127.0.0.1' };

  it('pedido de fora com cabeçalho, campo ou token inventado segue 401 na rota da tela', async () => {
    const t = await setup();
    for (const headers of [forged, { ...forged, authorization: 'Bearer dz23_oat_SINTETICO' }, { ...forged, authorization: 'Bearer x.y.z' }]) {
      const answer = await t.app.inject({ method: 'GET', url: '/api/vendas?dispatch=1&functionKey=vendas.prova', headers });
      expect(answer.statusCode).toBe(401);
    }
    expect(t.hits).toEqual([]);
  });

  it('pedidos de rede para a MESMA rota, enquanto o despacho roda, continuam 401', async () => {
    const t = await setup();
    const base = await t.app.listen({ port: 0, host: '127.0.0.1' });
    const running = t.run(card('GET /api/lenta'));
    await vi.waitFor(() => { expect(t.hits).toHaveLength(1); });
    const outside = await Promise.all(Array.from({ length: 20 }, () => fetch(`${base}/api/vendas`, { headers: { 'x-dispatch': '1' } }).then((answer) => answer.status)));
    t.gate.release();
    expect(await running).toMatchObject({ status: 200 });
    expect(outside).toEqual(Array.from({ length: 20 }, () => 401));
    expect(t.hits.map((hit) => hit.authKind)).toEqual(['delegado']);
  });

  it('vale uma vez: chamada interna que a rota faça não leva a identidade, e uma função não despacha outra', async () => {
    const t = await setup();
    expect(await t.run(card('GET /api/aninhada', { key: 'vendas.aninhada' }))).toMatchObject({ status: 200, data: { data: { inner: 401, again: expect.stringMatching(/não terminou/u) } } });
  });

  const ticket = (over: Partial<DispatchTicket> = {}): DispatchTicket => ({
    functionKey: 'vendas.prova', method: 'GET', path: '/api/vendas', url: '/api/vendas', address: 'fd00::1', gate: Promise.resolve(),
    identity: { ...A, userId: 'beto', connectionId: CONNECTION, clientId: 'c', tokenId: 't', scopes: ['grupo:consultar'], resource: 'r', expiresAt: new Date(Date.now() + 60_000) }, ...over,
  });

  it('o bilhete só serve ao pedido exato: outro método, endereço, rota ou origem é recusado, e a segunda vez não vale', async () => {
    const t = await setup();
    const ask = (over: Partial<DispatchTicket>, request: { method?: 'GET' | 'POST'; url?: string; remoteAddress?: string } = {}) =>
      withDispatchTicket(ticket(over), async () => (await t.app.inject({ method: 'GET', url: '/api/vendas', remoteAddress: 'fd00::1', ...request })).statusCode);
    expect(await ask({})).toBe(200);
    expect(await ask({}, { method: 'POST' })).toBe(404);
    expect(await ask({}, { url: '/api/vendas?status=x' })).toBe(404);
    expect(await ask({}, { url: '/api/%76endas' })).toBe(404);
    expect(await ask({ url: '/api/vendas/resumo' }, { url: '/api/vendas/resumo' })).toBe(404);
    expect(await ask({}, { remoteAddress: '203.0.113.9' })).toBe(404);
    expect(await withDispatchTicket(ticket(), async () => {
      const first = await t.app.inject({ method: 'GET', url: '/api/vendas', remoteAddress: 'fd00::1' });
      const second = await t.app.inject({ method: 'GET', url: '/api/vendas', remoteAddress: 'fd00::1' });
      return [first.statusCode, second.statusCode];
    })).toEqual([200, 401]);
  });

  it('trabalho que ficou para trás não acha bilhete que ainda valha', async () => {
    const t = await setup();
    let late: AsyncResource | undefined;
    await withDispatchTicket(ticket(), async () => { late = new AsyncResource('SINTETICO'); });
    const answer = await late!.runInAsyncScope(() => t.app.inject({ method: 'GET', url: '/api/vendas', remoteAddress: 'fd00::1' }).then((reply) => reply.statusCode));
    expect(answer).toBe(401);
    expect(claimDispatch({ method: 'GET' } as never)).toEqual({ status: 'fora' });
  });

  it('duas pessoas ao mesmo tempo: cada pedido leva a sua', async () => {
    const t = await setup();
    const who = card('GET /api/dono');
    const answers = await Promise.all(Array.from({ length: 60 }, (_, index) => t.run(who, { principal: t.principal(index % 2 === 0 ? 'ana' : 'beto') })));
    expect(answers.map((answer) => (answer.data as { data: { personIsOwner: boolean } }).data.personIsOwner)).toEqual(Array.from({ length: 60 }, (_, index) => index % 2 === 0));
  });
});

describe('F7-K3: vale o acesso da pessoa, lido agora', () => {
  it('o dono não chega como dono, mas alcança o que o perfil dele alcança, em todas as unidades', async () => {
    const t = await setup();
    expect(await t.run(card('GET /api/dono'), { principal: t.principal('ana') })).toMatchObject({ data: { data: { isOwner: false, personIsOwner: true } } });
    expect((await t.run(card('GET /api/unidades'), { principal: t.principal('ana') })).status).toBe(200);
    expect((await t.run(card('GET /api/unidades'), { principal: t.principal('beto') })).status).toBe(403);
    expect(withoutOwner(OWNER)).toMatchObject({ isOwner: false, scopes: ALL_SCOPES });
    expect(withoutOwner(OWNER).grants.every((grant) => !grant.ownOnly && grant.actions.length === 5)).toBe(true);
    expect(withoutOwner(SELLER)).toBe(SELLER);
  });

  it('a mesma recusa e o mesmo erro da tela, com o mesmo código e a mesma mensagem', async () => {
    const t = await setup();
    const same = (body: string) => { const { error, code, message, success } = JSON.parse(body) as Record<string, unknown>; return { error, code, message, success }; };
    const missing = await t.screen('/api/vendas/1');
    const dispatched = await t.run(VENDA, { input: { params: { id: '1' } } });
    expect(dispatched.status).toBe(missing.statusCode);
    expect(same(JSON.stringify(dispatched.data))).toEqual(same(missing.body));
    t.people.beto!.access = grants();
    const denied = await t.screen('/api/vendas');
    expect(denied.statusCode).toBe(403);
    expect(same(JSON.stringify((await t.run(LISTA)).data))).toEqual(same(denied.body));
  });

  it('perfil rebaixado, pessoa bloqueada, tirada da empresa, conexão pausada e token vencido valem na chamada seguinte', async () => {
    const t = await setup();
    const status = async (more: Partial<DispatchRequest> = {}) => (await t.run(LISTA, more)).status;
    expect(await status()).toBe(200);
    t.people.beto!.active = false;
    expect(await status()).toBe(401);
    t.people.beto!.active = true;
    t.people.beto!.member = false;
    expect(await status()).toBe(401);
    t.people.beto!.member = true;
    t.state.paused = true;
    expect(await status()).toBe(403);
    t.state.paused = false;
    expect(await status({ principal: t.principal('beto', { expiresAt: new Date(Date.now() - 1) }) })).toBe(401);
    expect(await status()).toBe(200);
    expect(t.hits).toHaveLength(2);
  });

  it('não conseguir ler o acesso é negar', async () => {
    const t = await setup();
    t.state.broken = true;
    expect(await t.failure(t.run(LISTA))).toMatchObject({ code: 'FUNCTION_ACCESS_UNAVAILABLE', statusCode: 503 });
    const direct = createFunctionDispatcher(t.app, { cardOf: (key) => t.cards.get(key), inventory: ROUTES, usage: { check: async () => ({ status: 'ok' }), reserve: vi.fn(), settle: vi.fn() } });
    expect((await direct.dispatch(t.ask(LISTA))).status).toBe(503);
    expect(t.hits).toEqual([]);
  });

  it('campo de outra empresa no corpo responde como registro inexistente', async () => {
    const t = await setup();
    const other = action('POST /api/vendas', { input: { body: z.object({ total: z.number(), companyId: z.string() }) } });
    expect(await t.run(other, { input: { body: { total: 1, companyId: 'empresa-b' } }, idempotencyKey: randomUUID() })).toMatchObject({ status: 404, data: { error: { code: 'OAUTH_RECORD_NOT_FOUND' } } });
    expect(t.hits).toEqual([]);
  });

  it('o limite de pedidos por endereço conta por conexão, não soma todo mundo', async () => {
    const t = await setup({ env: { RATE_LIMIT_MAX: '3' } });
    const statuses = async (grantId: string) => { const list: number[] = []; for (let index = 0; index < 4; index += 1) list.push((await t.run(LISTA, { principal: t.principal('beto', { grantId }) })).status); return list; };
    expect(await statuses(CONNECTION)).toEqual([200, 200, 200, 429]);
    expect(await statuses(randomUUID())).toEqual([200, 200, 200, 429]);
    expect(t.hits.every((hit) => /^fd[0-9a-f]{2}:/u.test(hit.ip))).toBe(true);
  });

  it('ação despachada apaga a memória de módulos da empresa, como a da tela; o registro leva só identificadores', async () => {
    const t = await setup();
    const forget = vi.spyOn(moduleMemoryOf(t.app), 'forget');
    await t.run(LISTA);
    expect(forget).not.toHaveBeenCalled();
    await t.run(NOVA, { input: { body: { total: 4321 } }, idempotencyKey: randomUUID() });
    expect(forget).toHaveBeenCalledWith('empresa-a');
    const line = t.logs.find((entry) => entry.includes('function_dispatched'))!;
    expect(JSON.parse(line)).toMatchObject({ functionKey: 'vendas.prova', connectionId: CONNECTION });
    expect(t.logs.join('')).not.toContain('4321');
  });
});

describe('F7-K3: o que volta', () => {
  it('lista grande é cortada em 100 linhas com aviso; a que cabe volta intacta, na mesma ordem', async () => {
    const t = await setup();
    const big = await t.run(card('GET /api/grande'));
    const { data } = big.data as { data: { items: unknown[]; total: number } };
    expect([data.items.length, data.total]).toEqual([100, 250]);
    expect(big.notice).toMatch(/até 100 linhas/u);
    const small = await t.run(LISTA);
    expect(small.notice).toBeUndefined();
  });

  it('pesada demais: menos linhas; uma linha só que não cabe não sai, com aviso', () => {
    const rows = Array.from({ length: 80 }, (_, index) => ({ index, text: 'x'.repeat(100) }));
    const cut = fit({ items: rows }, 10_000, 100, 2_000);
    expect((cut.data as { items: unknown[] }).items.length).toBe(12);
    expect(cut.notice).toMatch(/até 12 linhas/u);
    expect(fit({ text: 'x'.repeat(5_000) }, 5_011, 100, 2_000)).toEqual({ data: null, notice: expect.stringMatching(/grande demais/u) });
    const whole = { items: rows };
    expect(fit(whole, 100, 100, 2_000).data).toBe(whole);
  });

  it('arquivo vira link temporário com nome e tamanho; redirecionamento e resposta vazia não quebram', async () => {
    const t = await setup();
    expect(await t.run(card('GET /api/planilha'))).toEqual({
      status: 200, foreignText: false, notice: 'O link do arquivo vale 5 minutos.',
      data: { arquivo: { nome: 'vendas do mês.csv', tipo: 'text/csv; charset=utf-8', tamanho: 8, link: 'https://arquivos.sintetico.exemplo/temporario', validadeSegundos: 300 } },
    });
    expect(t.files).toEqual([{ ...A, name: 'vendas do mês.csv', type: 'text/csv; charset=utf-8', body: Buffer.from('a;b\r\n1;2') }]);
    expect(await t.run(card('GET /api/redireciona'))).toMatchObject({ status: 302, data: { link: 'https://arquivos.sintetico.exemplo/x?assinatura=1' } });
    expect(await t.run(card('GET /api/vazia'))).toEqual({ status: 204, data: null, foreignText: false });
  });

  it('sem armazenamento, avisa em vez de mandar o conteúdo', async () => {
    const t = await setup({ storeFile: async () => { throw new Error('fora do ar SINTETICO'); } });
    expect(await t.run(card('GET /api/planilha'))).toMatchObject({ status: 200, data: null, notice: expect.stringMatching(/Baixe pela tela/u) });
  });

  it('o padrão guarda na pasta da empresa, assina por 5 minutos e apaga depois do prazo', async () => {
    const t = await setup();
    const storage = { putObject: vi.fn(async (_input: { key: string }) => undefined), deleteObject: vi.fn(async () => undefined), createSignedDownloadUrl: vi.fn(async (input: { key: string }) => `https://a.exemplo/${input.key}`) };
    Object.assign(t.app, { storage });
    const real = createFunctionDispatcher(t.app, { cardOf: (key) => t.cards.get(key), inventory: ROUTES, usage: { check: async () => ({ status: 'ok' }), reserve: vi.fn(), settle: vi.fn() } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answer = await real.dispatch(t.ask(card('GET /api/planilha')));
    const { key } = storage.putObject.mock.calls[0]![0];
    expect(key).toMatch(/^tenants\/inquilino-sintetico\/companies\/empresa-a\/funcao-temporario\/\d{4}\/\d{2}\/[0-9a-f-]{36}-vendas_do_ms\.csv$/u);
    expect(storage.createSignedDownloadUrl).toHaveBeenCalledWith(expect.objectContaining({ key, ttlSeconds: 300, contentDisposition: expect.stringMatching(/^attachment;/u) }));
    expect(answer.data).toMatchObject({ arquivo: { link: `https://a.exemplo/${key}` } });
    expect(storage.deleteObject).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(361_000);
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
  });

  it('texto vindo de fora sai marcado, pela ficha', async () => {
    const t = await setup();
    expect((await t.run(card('GET /api/vendas', { foreignText: true }))).foreignText).toBe(true);
    expect((await t.run(LISTA)).foreignText).toBe(false);
  });
});

describe('F7-K3: conexão, limite, cancelamento e repetição', () => {
  it('consulta não reserva: confere antes e de novo antes de entregar', async () => {
    const t = await setup();
    await t.run(LISTA);
    expect(t.state.sequence).toEqual(['confere', 'rota', 'confere']);
  });

  it('a rota espera a conferência da conexão: recusa que demora não deixa a rota começar', async () => {
    const t = await setup({ checkDelayMs: 80 });
    t.state.check = refused('conexao_pausada');
    for (const target of [LISTA, NOVA]) expect(await t.failure(t.run(target, { idempotencyKey: randomUUID() }))).toMatchObject({ code: 'FUNCTION_CONNECTION_REFUSED' });
    expect(t.hits).toEqual([]);
    expect(t.state.reservations).toEqual([]);
    // Recusada no começo e religada no meio: vale a primeira resposta.
    Object.defineProperty(t.state, 'check', { get: () => (t.state.sequence.filter((step) => step === 'confere').length % 2 === 1 ? refused('conexao_pausada') : { status: 'ok' }) });
    t.state.sequence.length = 0;
    expect(await t.failure(t.run(LISTA))).toMatchObject({ code: 'FUNCTION_CONNECTION_REFUSED' });
  });

  it('ação reserva antes e grava o resultado depois: deu certo, a tela recusou, caiu', async () => {
    const t = await setup();
    const key = randomUUID();
    expect(await t.run(NOVA, { input: { body: { total: 150_000 } }, idempotencyKey: key })).toMatchObject({ status: 200, data: { data: { id: 'nova', body: { total: 150_000, chave: key } } } });
    expect(t.state.sequence).toEqual(['confere', 'reserva', 'rota', 'concluida', 'confere']);
    expect(t.state.reservations[0]).toMatchObject({ ...A, connectionId: CONNECTION, operationId: key, amountCents: 150_000, tokenScopes: ['grupo:consultar', 'grupo:vender_cobrar'] });
    expect(await t.run(action('POST /api/recusa'), { idempotencyKey: key })).toMatchObject({ status: 422, data: { error: { code: 'STOCK_SHORT', message: 'Estoque insuficiente.' } } });
    expect(await t.run(action('POST /api/quebra'), { idempotencyKey: key })).toMatchObject({ status: 500 });
    expect(await t.run(action('POST /api/demorou'), { idempotencyKey: key })).toMatchObject({ status: 408 });
    expect(t.state.settled).toEqual([[key, 'concluida'], [key, 'falhou'], [key, 'incerta'], [key, 'incerta']]);
  });

  it('conexão pausada, desligada, sem a função ou acima do limite: nada roda e nada é gravado', async () => {
    const t = await setup();
    for (const reason of ['conexao_pausada', 'conexao_encerrada', 'assistentes_desligados', 'funcao_nao_ligada'] as const) {
      t.state.check = refused(reason);
      for (const target of [LISTA, NOVA]) expect(await t.failure(t.run(target, { input: {}, idempotencyKey: randomUUID() })), reason).toMatchObject({ code: 'FUNCTION_CONNECTION_REFUSED', reason, outcome: 'nao_aconteceu', statusCode: 403 });
    }
    t.state.check = { status: 'ok' };
    t.state.reservation = needsTouch('limite_do_dia');
    expect(await t.failure(t.run(NOVA, { input: { body: { total: 1 } }, idempotencyKey: randomUUID() }))).toMatchObject({ code: 'FUNCTION_NEEDS_TOUCH', reason: 'limite_do_dia', outcome: 'nao_aconteceu' });
    // Pausada entre a conferência e a reserva.
    t.state.reservation = refused('conexao_pausada');
    expect(await t.failure(t.run(NOVA, { input: { body: { total: 1 } }, idempotencyKey: randomUUID() }))).toMatchObject({ code: 'FUNCTION_CONNECTION_REFUSED' });
    expect(t.hits).toEqual([]);
    expect(t.state.settled).toEqual([]);
  });

  it('pausada com o pedido em curso: a consulta não entrega o que leu; a ação conta o que houve, sem os dados', async () => {
    const t = await setup();
    const reading = t.run(card('GET /api/lenta'));
    await vi.waitFor(() => { expect(t.hits).toHaveLength(1); });
    t.state.check = refused('conexao_pausada');
    t.gate.release();
    const stopped = await t.failure(reading);
    expect(stopped).toMatchObject({ code: 'FUNCTION_CONNECTION_REFUSED', reason: 'conexao_pausada' });
    expect(JSON.stringify(stopped)).not.toContain('segredo');
    t.state.check = { status: 'ok' };
    const acting = await setup();
    const key = randomUUID();
    const work = acting.run(action('POST /api/lenta', { foreignText: true }), { idempotencyKey: key });
    await vi.waitFor(() => { expect(acting.hits).toHaveLength(1); });
    acting.state.check = refused('conexao_pausada');
    acting.gate.release();
    expect(await work).toEqual({ status: 200, data: null, foreignText: false, notice: expect.stringMatching(/A ação terminou, mas a conexão foi pausada/u) });
    expect(acting.state.settled).toEqual([[key, 'concluida']]);
  });

  it('cancelar ou estourar o tempo: consulta some; ação fica incerta e não devolve o limite', async () => {
    const t = await setup({ timeoutMs: 150 });
    const cancel = new AbortController();
    const reading = t.failure(t.run(card('GET /api/lenta'), { signal: cancel.signal }));
    await vi.waitFor(() => { expect(t.hits).toHaveLength(1); });
    cancel.abort();
    expect(await reading).toMatchObject({ code: 'FUNCTION_CANCELED', outcome: 'nao_aconteceu' });
    const start = performance.now();
    expect(await t.failure(t.run(card('GET /api/lenta')))).toMatchObject({ code: 'FUNCTION_TIMEOUT', statusCode: 504 });
    expect(performance.now() - start).toBeLessThan(5_000);
    const [slow, stopped] = [randomUUID(), randomUUID()];
    expect(await t.failure(t.run(action('POST /api/lenta'), { idempotencyKey: slow }))).toMatchObject({ code: 'FUNCTION_TIMEOUT', outcome: 'incerto' });
    const second = new AbortController();
    const acting = t.failure(t.run(action('POST /api/lenta'), { idempotencyKey: stopped, signal: second.signal }));
    await vi.waitFor(() => { expect(t.hits).toHaveLength(4); });
    second.abort();
    expect(await acting).toMatchObject({ code: 'FUNCTION_CANCELED', outcome: 'incerto' });
    expect(t.state.settled).toEqual([[slow, 'incerta'], [stopped, 'incerta']]);
    t.gate.release();
  });

  it('já cancelado: nem confere a conexão; cancelado durante a reserva: devolve e não roda', async () => {
    const t = await setup();
    expect(await t.failure(t.run(LISTA, { signal: AbortSignal.abort() }))).toMatchObject({ code: 'FUNCTION_CANCELED' });
    expect(t.state.sequence).toEqual([]);
    const cancel = new AbortController();
    const key = randomUUID();
    Object.defineProperty(t.state, 'reservation', { configurable: true, get: () => { cancel.abort(); return { status: 'ok', day: '2027-01-10', replayed: false }; } });
    expect(await t.failure(t.run(NOVA, { input: { body: { total: 1 } }, idempotencyKey: key, signal: cancel.signal }))).toMatchObject({ code: 'FUNCTION_CANCELED', outcome: 'nao_aconteceu' });
    expect(t.state.settled).toEqual([[key, 'falhou']]);
    const again = new AbortController();
    Object.defineProperty(t.state, 'reservation', { configurable: true, get: () => { again.abort(); return { status: 'ok', day: '2027-01-10', replayed: true }; } });
    expect(await t.failure(t.run(NOVA, { input: { body: { total: 1 } }, idempotencyKey: key, signal: again.signal }))).toMatchObject({ code: 'FUNCTION_CANCELED', outcome: 'incerto' });
    expect(t.state.settled).toHaveLength(1);
    expect(t.hits).toEqual([]);
  });

  it('a mesma operação de novo: rota com chave recebe a mesma chave; rota sem chave não roda outra vez', async () => {
    const t = await setup();
    const key = randomUUID();
    t.state.reservation = { status: 'ok', day: '2027-01-10', replayed: true };
    await t.run(NOVA, { input: { body: { total: 1, chave: 'escolhida-pela-ia' } }, idempotencyKey: key });
    expect(t.hits[0]!.body).toEqual({ total: 1, chave: key });
    const byHeader = action('POST /api/vendas', { input: { body: z.object({ total: z.number() }) }, retry: { kind: 'chave', field: 'Idempotency-Key' } });
    await t.run(byHeader, { input: { body: { total: 1 } }, idempotencyKey: key });
    expect(t.hits[1]!.headers['idempotency-key']).toBe(key);
    expect(await t.failure(t.run(action('POST /api/vendas/:id/receber', { input: { params: id } }), { input: { params: { id: '1' } }, idempotencyKey: key }))).toMatchObject({ code: 'FUNCTION_ALREADY_RUN', outcome: 'incerto' });
    expect(t.hits).toHaveLength(2);
    // Repetição que falha não devolve o que a primeira gastou.
    t.state.settled.length = 0;
    await t.run(action('POST /api/recusa', { retry: { kind: 'chave', field: 'chave' } }), { idempotencyKey: key });
    expect(t.state.settled).toEqual([]);
  });

  it('operação que já terminou, sem número ou com número inválido não roda', async () => {
    const t = await setup();
    for (const key of [undefined, '', 'abc']) expect(await t.failure(t.run(NOVA, { input: { body: { total: 1 } }, idempotencyKey: key }))).toMatchObject({ code: 'FUNCTION_KEY_REQUIRED' });
    Object.defineProperty(t.state, 'reservation', { configurable: true, get: () => { throw new ConnectionUsageError('CONNECTION_USAGE_CONFLICT', 'SINTETICO'); } });
    expect(await t.failure(t.run(NOVA, { input: { body: { total: 1 } }, idempotencyKey: randomUUID() }))).toMatchObject({ code: 'FUNCTION_OPERATION_CLOSED', statusCode: 409 });
    expect(t.hits).toEqual([]);
  });

  it('o resultado que não pôde ser gravado não esconde o que aconteceu', async () => {
    const t = await setup();
    t.state.settled.push = () => { throw new Error('banco fora SINTETICO'); };
    expect(await t.run(NOVA, { input: { body: { total: 1 } }, idempotencyKey: randomUUID() })).toMatchObject({ status: 200 });
    expect(t.logs.join('')).toContain('function_dispatch_settle_failed');
  });

  it('valor: vem da ficha com o registro relido; ficha que não sabe, erra ou dá quebrado pede toque (null)', async () => {
    const t = await setup();
    const amount = async (over: Partial<FunctionCard>, more: Partial<DispatchRequest> = {}) => { await t.run(action('POST /api/recusa', over), { idempotencyKey: randomUUID(), ...more }); return t.state.reservations.at(-1)!.amountCents; };
    expect(await amount({ amountCents: (_input, before) => (before as { cents: number }).cents }, { before: { cents: 990 } })).toBe(990);
    expect(await amount({ amountCents: (_input, before) => (before as { cents: number }).cents })).toBeNull();
    expect(await amount({ amountCents: () => 1.5 })).toBeNull();
    expect(await amount({ amountCents: () => -1 })).toBeNull();
    expect(await amount({ risk: 'alto' })).toBeNull();
    expect(await amount({ amountCents: 'sem_valor' })).toBe('sem_valor');
    expect(await amount({})).toBe('sem_valor');
  });

  it('ação em massa conta os itens do corpo, mesmo sem ninguém dizer', async () => {
    const t = await setup();
    const many = action('POST /api/vendas', { maxItems: 20, input: { body: z.object({ total: z.number(), ids: z.array(z.string()) }) } });
    const body = { total: 1, ids: Array.from({ length: 35 }, String) };
    await t.run(many, { input: { body }, idempotencyKey: randomUUID() });
    await t.run(many, { input: { body }, idempotencyKey: randomUUID(), items: 70 });
    await t.run(NOVA, { input: { body: { total: 1 } }, idempotencyKey: randomUUID() });
    expect(t.state.reservations.map((entry) => entry.items)).toEqual([35, 70, undefined]);
  });
});
