import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { inspect } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { createMarketplaceProvider } from '../api/src/marketplaces/index.js';
import { MARKETPLACES_SIMULATOR_DEFAULT_URL, readMarketplaceEnv } from '../api/src/marketplaces/marketplace-env.js';
import { MARKETPLACE_IDS, type MarketplaceId } from '../api/src/marketplaces/marketplace.port.js';
import { SimulatorMarketplaceProvider } from '../api/src/marketplaces/providers/simulador/adapter.js';
import { neutralDialect, startMarketplacesSimulator, type MarketplacesSimulator, type SimulatorDialect } from '../scripts/simuladores/marketplaces-simulador.js';
import { describeMarketplaceProviderContract, marketplaceErrorOf } from './marketplace-provider.contract.js';

/*
 * F7-A6 (REQ-F7-039, REQ-F7-046, REQ-F7-067): o adaptador do simulador passa na bateria comum, uma vez por loja, e produção
 * recusa o simulador. Só loopback; nenhuma chamada a loja real. Dados SINTETICOS.
 */
const TIMEOUT_MS = 400;
const open: MarketplacesSimulator[] = [];
const start = async (options: Parameters<typeof startMarketplacesSimulator>[0] = {}): Promise<MarketplacesSimulator> => {
  const simulator = await startMarketplacesSimulator(options);
  open.push(simulator);
  return simulator;
};
afterEach(async () => {
  await Promise.all(open.splice(0).map((simulator) => simulator.close()));
});

for (const id of MARKETPLACE_IDS) {
  describeMarketplaceProviderContract(`simulador como ${id}`, {
    store: id,
    timeoutMs: TIMEOUT_MS,
    allowUnconfirmed: true,
    neverInforms: [],
    start: async () => {
      let clock = Date.parse('2026-12-22T12:00:00.000Z');
      const now = () => new Date(clock);
      const simulator = await startMarketplacesSimulator({ now });
      return {
        provider: new SimulatorMarketplaceProvider({ store: id, baseUrl: simulator.url, timeoutMs: TIMEOUT_MS, allowUnconfirmed: true, now }),
        store: simulator.store(id),
        advance: (ms) => { clock += ms; },
        close: () => simulator.close(),
      };
    },
  });
}

describe('F7-A6: ambiente das lojas', () => {
  const codeOf = (source: Record<string, unknown>) => {
    try {
      readMarketplaceEnv(source);
      return 'ACEITO';
    } catch (error) {
      return (error as { code: string }).code;
    }
  };

  it('produção recusa o simulador, com ou sem endereço', () => {
    expect(codeOf({ NODE_ENV: 'production', MARKETPLACE_PROVIDER: 'simulador' })).toBe('MARKETPLACE_SIMULATOR_IN_PRODUCTION');
    expect(codeOf({ NODE_ENV: 'production', MARKETPLACE_PROVIDER: 'simulador', MARKETPLACES_SIMULATOR_URL: MARKETPLACES_SIMULATOR_DEFAULT_URL })).toBe('MARKETPLACE_SIMULATOR_IN_PRODUCTION');
    expect(readMarketplaceEnv({ NODE_ENV: 'production' }).MARKETPLACE_PROVIDER).toBe('conexao');
  });

  it('simulador só em loopback, sem usuário, caminho ou busca', () => {
    expect(readMarketplaceEnv({ NODE_ENV: 'test', MARKETPLACE_PROVIDER: 'simulador' }).MARKETPLACES_SIMULATOR_URL).toBe(MARKETPLACES_SIMULATOR_DEFAULT_URL);
    for (const url of [
      'http://10.0.0.5:4690', 'https://127.0.0.1:4690', 'http://127.0.0.1.exemplo.test:4690', 'http://usuario@127.0.0.1:4690', 'http://127.0.0.1:4690/x',
      'http://127.0.0.1:4690/?a=1', 'nada',
    ]) {
      expect(codeOf({ NODE_ENV: 'development', MARKETPLACE_PROVIDER: 'simulador', MARKETPLACES_SIMULATOR_URL: url }), url).toBe('MARKETPLACE_ENV_INVALID');
    }
    expect(codeOf({ MARKETPLACE_PROVIDER: 'outro' })).toBe('MARKETPLACE_ENV_INVALID');
    expect(readMarketplaceEnv({ MARKETPLACE_PROVIDER: '' }).MARKETPLACE_PROVIDER).toBe('conexao');
  });

  it('a fábrica confere de novo: em produção não cria o simulador, e sem adaptador real pede conexão', async () => {
    const production = { NODE_ENV: 'production', MARKETPLACE_PROVIDER: 'simulador', MARKETPLACES_SIMULATOR_URL: MARKETPLACES_SIMULATOR_DEFAULT_URL } as const;
    expect(() => createMarketplaceProvider({ store: 'shopify', env: production })).toThrow(expect.objectContaining({ code: 'MARKETPLACE_SIMULATOR_IN_PRODUCTION' }));
    for (const provider of ['conexao', 'none'] as const) {
      const error = await marketplaceErrorOf(() => createMarketplaceProvider({ store: 'shopify', env: { ...production, MARKETPLACE_PROVIDER: provider } }));
      expect(error).toMatchObject({ kind: 'not_attempted', code: 'MARKETPLACE_CONNECTION_REQUIRED' });
    }
    expect(createMarketplaceProvider({ store: 'shopify', env: { ...production, NODE_ENV: 'test' } }).simulated).toBe(true);
  });

  it('o adaptador do simulador não aceita endereço fora do loopback', () => {
    expect(() => new SimulatorMarketplaceProvider({ store: 'shopify', baseUrl: 'https://loja.exemplo.test' })).toThrow(/loopback/u);
  });
});

describe('F7-A6: o simulador', () => {
  it('FIX-F7-W1: recusa pedido com quantidade quebrada em vez de mandar "1.5.00"', async () => {
    const store = (await start()).store('nuvemshop');
    for (const quantity of [1.5, 0, -1]) expect(() => store.addOrder({ items: [{ title: 'X', quantity, unitPriceCents: 1_000 }] }), String(quantity)).toThrow('quantidade inteira');
  });

  it('por padrão respeita a tabela: função a_confirmar recusa sem chamar', async () => {
    const simulator = await start();
    const provider = new SimulatorMarketplaceProvider({ store: 'shopee', baseUrl: simulator.url });
    const session = { accessToken: 'x-SINTETICO', externalStoreId: null };
    for (const run of [
      () => provider.authorizeUrl({ redirectUri: 'https://a.test', state: 's' }), () => provider.exchangeAuthorization({ kind: 'credencial_do_app' }),
      () => provider.refreshAuthorization({ refreshToken: 'x' }), () => provider.verifyNotification({ rawBody: Buffer.from('{}'), headers: {}, secret: 's' }),
      () => provider.listOrders(session, { cursor: null }), () => provider.getOrder(session, '1'), () => provider.listListings(session, { cursor: null }),
      () => provider.updateStock(session, { listingId: '1', variationId: null, quantity: 1 }),
      () => provider.updateOrderStatus(session, { orderId: '1', status: 'enviado', tracking: null }), () => provider.listPayouts(session, { cursor: null }),
    ]) expect((await marketplaceErrorOf(run)).code).toBe('MARKETPLACE_CAPABILITY_UNCONFIRMED');
    expect((await provider.healthCheck(session)).status).toBe('nao_configurado');
    expect(simulator.store('shopee').calls()).toBe(0);
  });

  it('uma loja não enxerga o pedido nem aceita o token da outra', async () => {
    const simulator = await start();
    const make = (store: MarketplaceId) => new SimulatorMarketplaceProvider({ store, baseUrl: simulator.url });
    const { id } = simulator.store('nuvemshop').addOrder();
    const code = simulator.store('nuvemshop').authorizationCode();
    const grant = await make('nuvemshop').exchangeAuthorization({ kind: 'codigo', code, redirectUri: 'https://a.test' });
    const session = { accessToken: grant.accessToken, externalStoreId: grant.externalStoreId };
    expect((await make('nuvemshop').getOrder(session, id))?.externalId).toBe(id);
    expect((await marketplaceErrorOf(() => make('tray').getOrder(session, id))).code).toBe('MARKETPLACE_TOKEN_REJECTED');
  });

  it('o registro de chamadas não guarda token nem segredo', async () => {
    const simulator = await start();
    const store = simulator.store('nuvemshop');
    const provider = new SimulatorMarketplaceProvider({ store: 'nuvemshop', baseUrl: simulator.url });
    const code = store.authorizationCode();
    const grant = await provider.exchangeAuthorization({ kind: 'codigo', code, redirectUri: 'https://a.test' });
    await provider.listOrders({ accessToken: grant.accessToken, externalStoreId: null }, { cursor: null });
    expect(simulator.requests.map((item) => item.operation)).toEqual(['token', 'pedidos']);
    const dump = inspect(simulator.requests, { depth: 10 });
    for (const secret of [code, grant.accessToken, store.credentials.clientSecret]) expect(dump).not.toContain(secret);
  });

  it('entrega o aviso assinado num endereço local, com o corpo cru intacto; fora do loopback não sobe', async () => {
    await expect(startMarketplacesSimulator({ webhookUrl: 'https://exemplo.test/aviso' })).rejects.toThrow(/loopback/u);
    await expect(startMarketplacesSimulator({ host: '0.0.0.0' })).rejects.toThrow(/loopback/u);
    const received: Array<{ rawBody: Buffer; headers: Record<string, string> }> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({ rawBody: Buffer.concat(chunks), headers: request.headers as Record<string, string> });
        response.end();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const simulator = await start({ webhookUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/aviso` });
      const store = simulator.store('shopify');
      const { id } = store.addOrder();
      store.notify(id, { copies: 2 });
      expect(await store.deliver()).toBe(2);
      const provider = new SimulatorMarketplaceProvider({ store: 'shopify', baseUrl: simulator.url });
      expect(received.map((item) => provider.verifyNotification({ ...item, secret: store.credentials.notificationSecret }).externalId)).toEqual([id, id]);
    } finally {
      server.close();
    }
  });

  it('a tela de autorização volta com código e state só para endereço local', async () => {
    const simulator = await start();
    const provider = new SimulatorMarketplaceProvider({ store: 'nuvemshop', baseUrl: simulator.url });
    const open = (redirectUri: string) => fetch(provider.authorizeUrl({ redirectUri, state: 'estado-1' }), { redirect: 'manual' });
    const back = new URL((await open('http://127.0.0.1:5173/retorno?x=1')).headers.get('location')!);
    expect([back.origin, back.searchParams.get('x'), back.searchParams.get('state')]).toEqual(['http://127.0.0.1:5173', '1', 'estado-1']);
    const grant = await provider.exchangeAuthorization({ kind: 'codigo', code: back.searchParams.get('code')!, redirectUri: 'http://127.0.0.1:5173/retorno?x=1' });
    expect(grant.accessToken).not.toBe('');
    expect((await open('https://exemplo.test/retorno')).status).toBe(400);
  });

  it('outro dialeto conversa com o mesmo estado e as mesmas falhas (é assim que C6 e E5 testam os caminhos reais)', async () => {
    const dialect: SimulatorDialect = {
      parse: (request) => (request.path === '/2025-03/orders'
        ? { operation: { kind: 'pedidos', cursor: null, limit: 10, updatedSince: null }, accessToken: request.headers['x-token'] ?? null }
        : null),
      render: (result, context) => (result.ok && result.kind === 'pedidos'
        ? { status: 200, body: result.items.map((order) => ({ id: order.id, total: context.decimal(order.totalCents) })) }
        : neutralDialect.render(result, context)),
    };
    const simulator = await start({ dialects: { nuvemshop: dialect } });
    const store = simulator.store('nuvemshop');
    const { id } = store.addOrder({ items: [{ sku: 'X', title: 'X', quantity: 1, unitPriceCents: 19_990 }], shippingCents: 0, discountCents: 0 });
    const { accessToken } = store.staticAccess();
    const call = () => fetch(`${simulator.urlFor('nuvemshop')}/2025-03/orders`, { headers: { 'x-token': accessToken } });
    expect(await (await call()).json()).toEqual([{ id, total: '199.90' }]);
    store.limitFor(1_000);
    expect((await call()).status).toBe(429);
  });

  it('sobe pela linha de comando e avisa com clareza quando a porta está ocupada', async () => {
    const run = (port: string) => {
      const child = spawn(process.execPath, [resolve('node_modules/tsx/dist/cli.mjs'), 'scripts/simuladores/marketplaces-simulador.ts', '--port', port], { stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      return { child, output: () => output };
    };
    const taken = await start();
    const blocked = run(new URL(taken.url).port);
    const [code] = (await once(blocked.child, 'close')) as [number];
    expect(blocked.output()).toMatch(/porta \d+ .*ocupada/u);
    expect(code).toBe(1);

    const running = run('0');
    try {
      let port: string | undefined;
      for (let attempt = 0; attempt < 150 && !port; attempt += 1) {
        port = /http:\/\/127\.0\.0\.1:(\d+)/u.exec(running.output())?.[1];
        if (!port) await new Promise((done) => { setTimeout(done, 200); });
      }
      expect((await fetch(`http://127.0.0.1:${port}/lojas/nuvemshop/saude`)).status).toBe(401);
    } finally {
      running.child.kill();
      await once(running.child, 'close');
    }
  }, 90_000);
});
