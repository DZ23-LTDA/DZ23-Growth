import { randomUUID } from 'node:crypto';

import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { marketplaceOrdersRouteAccess } from '../api/src/access-control/route-inventory/f7-lojas-pedidos.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemoryOrdersRepository } from '../api/src/marketplaces/orders/in-memory-orders.repository.js';
import { SimulatorMarketplaceProvider } from '../api/src/marketplaces/providers/simulador/adapter.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerMarketplaceOrderRoutes } from '../api/src/plugins/marketplace-orders.js';
import { MARKETPLACE_WEBHOOK_IP_MAX_PER_MINUTE, registerMarketplaceWebhookRoutes } from '../api/src/plugins/marketplace-webhooks.js';
import { startMarketplacesSimulator } from '../scripts/simuladores/marketplaces-simulador.js';
import { validEnv } from './helpers/env.js';

import type { AccessAction, AccessResource, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { MarketplaceId } from '../api/src/marketplaces/marketplace.port.js';
import '../api/src/plugins/auth.js';

/* F7-B4: a rota do aviso e as rotas da tela, sem banco e sem rede de fora. O aviso é só sinal. Dados SINTETICOS. */
const scope = { tenantId: 'inquilino-SINTETICO', companyId: 'empresa-SINTETICA' };
const open: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => { await Promise.all(open.splice(0).map((item) => item.close())); });

async function setup(marketplace: MarketplaceId = 'nuvemshop') {
  const simulator = await startMarketplacesSimulator();
  open.push(simulator);
  const remote = simulator.store(marketplace);
  const provider = new SimulatorMarketplaceProvider({ store: marketplace, baseUrl: simulator.url, allowUnconfirmed: true });
  const repository = new InMemoryOrdersRepository();
  const store = await repository.saveStore(undefined, scope, {
    marketplace, externalStoreId: remote.storeId, connectionId: randomUUID(), displayName: 'Loja SINTETICA', locationId: randomUUID(), salespersonId: null, payoutTermDays: 30,
  });
  await repository.updateStore(undefined, scope, store.id, { status: 'ativa', importFrom: new Date(0) });
  const received = vi.fn(async (..._args: unknown[]) => ({ recorded: true }));
  const app = Fastify();
  open.push(app);
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  await registerErrorHandlerPlugin(app);
  await app.register(rateLimit, { max: 100_000, timeWindow: '1 minute' });
  const looked = vi.fn((id: string) => repository.storeScope(id));
  await registerMarketplaceWebhookRoutes(app, {
    storeScope: looked, store: (target, id) => repository.storeById(undefined, target, id), provider: () => provider,
    notificationSecret: async () => remote.credentials.notificationSecret, receive: received,
  });
  const post = (delivery: { rawBody: Buffer; headers: Record<string, string> }, id = store.id) =>
    app.inject({ method: 'POST', url: `/api/webhooks/marketplaces/${id}`, headers: delivery.headers, payload: delivery.rawBody });
  const delivery = (options: Parameters<typeof remote.notify>[1] = {}) => {
    remote.notify(remote.addOrder().id, options);
    return remote.deliveries()[0]!;
  };
  return { app, remote, repository, store, received, looked, post, delivery };
}

describe('F7-B4: aviso da loja', () => {
  it('assinado: 200 e só o sinal passa adiante, sem valor nem situação', async () => {
    const h = await setup();
    const response = await h.post(h.delivery({ lie: { total: '0.01', situacao: 'concluido' } }));
    expect(response.statusCode).toBe(200);
    expect(h.received).toHaveBeenCalledTimes(1);
    expect(h.received.mock.calls[0]).toEqual([scope, h.store.id, { resource: 'pedido', externalId: '1001', externalStoreId: h.remote.storeId, deliveryId: null, authenticity: 'assinatura' }]);
  });

  it.each(['invalida', 'ausente'] as const)('assinatura %s: 401 e nada gravado', async (signature) => {
    const h = await setup();
    const response = await h.post(h.delivery({ signature }));
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('MARKETPLACE_NOTIFICATION_INVALID');
    expect(h.received).not.toHaveBeenCalled();
  });

  it('um byte trocado depois de assinado: 401', async () => {
    const h = await setup();
    const { rawBody, headers } = h.delivery();
    const response = await h.post({ rawBody: Buffer.from(rawBody.toString('utf8').replace('1001', '1002')), headers });
    expect(response.statusCode).toBe(401);
  });

  it('assinado pelo mesmo aplicativo, mas de outra loja: 401 (ninguém avisa pela loja dos outros)', async () => {
    const h = await setup();
    const response = await h.post(h.delivery({ lie: { loja: '999999' } }));
    expect(response.statusCode).toBe(401);
    expect(h.received).not.toHaveBeenCalled();
  });

  it('endereço desconhecido, fora do formato ou de loja nunca ligada: 404 igual', async () => {
    const h = await setup();
    const answers = await Promise.all([randomUUID(), 'nada'].map((id) => h.post(h.delivery(), id)));
    await h.repository.updateStore(undefined, scope, h.store.id, { status: 'rascunho' });
    answers.push(await h.post(h.delivery()));
    expect(answers.map((answer) => [answer.statusCode, answer.json().error.code])).toEqual(Array(3).fill([404, 'ROUTE_NOT_FOUND']));
    expect(h.received).not.toHaveBeenCalled();
  });

  it('trocar o código da loja a cada pedido não escapa do limite: o endereço de rede também tem teto (FIX-F7-W2)', async () => {
    const h = await setup();
    const flood = (remoteAddress: string) => h.app.inject({ method: 'POST', url: `/api/webhooks/marketplaces/${randomUUID()}`, remoteAddress, headers: { 'content-type': 'application/json' }, payload: '{}' });
    for (let sent = 0; sent < MARKETPLACE_WEBHOOK_IP_MAX_PER_MINUTE; sent += 1) await flood('203.0.113.7');
    expect(h.looked).toHaveBeenCalledTimes(MARKETPLACE_WEBHOOK_IP_MAX_PER_MINUTE);
    const blocked = await flood('203.0.113.7');
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // Barrado antes do banco, e só quem abusou.
    expect(h.looked).toHaveBeenCalledTimes(MARKETPLACE_WEBHOOK_IP_MAX_PER_MINUTE);
    expect((await flood('203.0.113.8')).statusCode).toBe(404);
  });

  it('loja pausada continua recebendo o sinal, para não perder pedido', async () => {
    const h = await setup();
    await h.repository.updateStore(undefined, scope, h.store.id, { status: 'pausada' });
    expect((await h.post(h.delivery())).statusCode).toBe(200);
    expect(h.received).toHaveBeenCalledTimes(1);
  });

  it('corpo maior que 256 KB: 413; falha ao gravar: 5xx, e a loja repete', async () => {
    const h = await setup();
    expect((await h.post({ rawBody: Buffer.alloc(256 * 1024 + 1, 32), headers: { 'content-type': 'application/json' } })).statusCode).toBe(413);
    h.received.mockRejectedValueOnce(new Error('banco fora'));
    expect((await h.post(h.delivery())).statusCode).toBe(500);
  });
});

/* ---------------------------------------------------------------------------------------------- */

type Grants = Array<{ resource: AccessResource; actions: AccessAction[]; ownOnly?: boolean }>;
async function screen(grants: Grants, isOwner = false) {
  const access: EffectiveAccess = { profileId: 'p', profileName: 'SINTETICO', isOwner, scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, grants: grants.map((grant) => ({ ownOnly: false, ...grant })) };
  const app = Fastify();
  open.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorate('access', { forRequest: async () => access } as never);
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-sem-sessao']) return;
    request.authenticated = true;
    request.actor = { id: 'pessoa', role: 'tenant_owner', tenantId: scope.tenantId, companyId: scope.companyId, companyIds: [scope.companyId] } as FastifyRequest['actor'];
    const member = { tenantId: scope.tenantId, actorId: 'pessoa', role: 'company_owner', status: 'active' };
    request.membershipContext = { actorId: 'pessoa', ...scope, tenantMembership: { ...member, role: 'tenant_owner' }, companyMembership: { ...member, companyId: scope.companyId }, tenantRole: 'tenant_owner',
      companyRole: 'company_owner', status: 'active', allowedCompanyIds: [scope.companyId], allowedBusinessUnitIds: [], roles: ['tenant_owner', 'company_owner'] } as never;
  });
  const routes: string[] = [];
  app.addHook('onRoute', (route) => { for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`); });
  const calls: string[] = [];
  const spy = (name: string, value: unknown) => async () => { calls.push(name); return value; };
  await registerErrorHandlerPlugin(app);
  await registerMarketplaceOrderRoutes(app, { services: () => ({
    intake: { list: spy('list', { items: [], nextCursor: null }), detail: spy('detail', null), retry: spy('retry', true), resolve: spy('resolve', true), informPayers: spy('payers', true), stores: spy('stores', []), configureStore: spy('configure', {}), activateStore: spy('activate', {}), pauseStore: spy('pause', {}) },
    mappings: { list: spy('mappings', []), link: spy('link', {}) },
  }) as never });
  return { app, routes, calls };
}
const id = randomUUID();
const ROUTES: Array<[string, string, AccessResource, AccessAction]> = [
  ['GET', '/api/marketplaces/orders', 'sales', 'view'], ['GET', `/api/marketplaces/orders/${id}`, 'sales', 'view'],
  ['POST', `/api/marketplaces/orders/${id}/retry`, 'sales', 'edit'], ['POST', `/api/marketplaces/orders/${id}/resolve`, 'sales', 'edit'],
  ['POST', `/api/marketplaces/orders/${id}/payers`, 'sales', 'edit'],
  ['GET', '/api/marketplaces/stores', 'sales', 'view'], ['PUT', '/api/marketplaces/stores', 'settings', 'edit'],
  ['POST', `/api/marketplaces/stores/${id}/activate`, 'settings', 'edit'], ['POST', `/api/marketplaces/stores/${id}/pause`, 'settings', 'edit'],
  ['GET', `/api/marketplaces/stores/${id}/items`, 'products', 'view'], ['PUT', `/api/marketplaces/stores/${id}/items`, 'products', 'edit'],
];
const inject = (app: FastifyInstance, method: string, url: string, headers: Record<string, string> = {}) => app.inject({ method: method as 'GET', url, headers, ...(method === 'GET' ? {} : { payload: { lixo: true } }) });

describe('F7-B4: rotas da tela', () => {
  it('o inventário de acesso tem exatamente as rotas registradas', async () => {
    const { routes } = await screen([]);
    const webhook = 'POST /api/webhooks/marketplaces/:storeId';
    expect([...routes, webhook].sort()).toEqual(Object.keys(marketplaceOrdersRouteAccess.routes).sort());
  });

  it.each(ROUTES)('%s %s: 401 sem sessão, 403 antes do corpo sem %s.%s', async (method, url, resource, action) => {
    const denied = await screen([{ resource: resource === 'sales' ? 'products' : 'sales', actions: ['view', 'edit'] }]);
    expect((await inject(denied.app, method, url, { 'x-sem-sessao': '1' })).statusCode).toBe(401);
    expect((await inject(denied.app, method, url)).statusCode).toBe(403);
    expect(denied.calls).toEqual([]);
    const allowed = await screen([{ resource, actions: [action] }]);
    expect((await inject(allowed.app, method, url)).statusCode, 'passa do acesso').not.toBe(403);
  });

  it('"só os seus" em vendas não vê os pedidos da empresa toda', async () => {
    const own = await screen([{ resource: 'sales', actions: ['view', 'edit'], ownOnly: true }]);
    for (const [method, url] of ROUTES.filter((route) => route[2] === 'sales')) expect((await inject(own.app, method, url)).json().error.code).toBe('ACCESS_OWN_ONLY');
  });

  it('quem pagou: só centavos inteiros, sem negativo, texto nem campo desconhecido', async () => {
    const { app, calls } = await screen([{ resource: 'sales', actions: ['edit'] }]);
    const send = async (payload: object) => (await app.inject({ method: 'POST', url: `/api/marketplaces/orders/${id}/payers`, payload })).statusCode;
    for (const bad of [
      { discount: { sellerCents: -1, storeCents: 1 } }, { discount: { sellerCents: 1.5, storeCents: 0 } }, { discount: { sellerCents: '1', storeCents: 0 } }, { discount: { sellerCents: 1 } },
      { shipping: { buyerCents: 1, sellerCents: 0 } }, { fee: { paidBy: 'ninguem' } }, { total: 1 },
    ]) expect(await send(bad), JSON.stringify(bad)).toBe(400);
    expect(calls).toEqual([]);
    expect(await send({ discount: { sellerCents: 0, storeCents: 500 }, fee: { paidBy: 'comprador' } })).toBe(202);
    expect(calls).toEqual(['payers']);
  });

  it('pedido de outra empresa ou inexistente: 404', async () => {
    const { app } = await screen([{ resource: 'sales', actions: ['view'] }]);
    expect((await app.inject({ method: 'GET', url: `/api/marketplaces/orders/${id}` })).statusCode).toBe(404);
  });
});
