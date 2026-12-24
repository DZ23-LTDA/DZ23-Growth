import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { checkConnection, reserveUsage } from '../api/src/connection-permissions/index.js';
import { isPublicScope } from '../shared/src/public-scopes.js';
import { buildRealPublicApi, companyRows, realIdentities, seedPublicApiCompanies } from './helpers/f7-api-v1-real.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { ConnectionCard } from '../api/src/connection-permissions/index.js';
import type { DeveloperApiKeyPermission } from '../api/src/developer/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * JUNCAO-W3A da F7: as conexões (F7-K2) no aplicativo montado, com sessão, chave e token de verdade, Postgres (dz23_app, RLS forçado) e Redis.
 * A soma dos limites está em f7-conexoes-permissoes. Dados SINTETICOS; banco descartável.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'REDIS_INTEGRATION_URL']);
const PERMISSIONS: DeveloperApiKeyPermission[] = ['contacts:read', 'contacts:write'];
/** O catálogo ainda só tem consultas: a ação é SINTETICA. */
const ACTION: ConnectionCard = { key: 'vendas.criar_venda', title: 'Criar venda', route: 'POST /api/sales/documents', groups: ['vender_cobrar'], area: 'vendas', risk: 'alto', since: 1 };

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

describeWithDatabase('JUNCAO-W3A da F7: conexões no aplicativo montado', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let real: Awaited<ReturnType<typeof buildRealPublicApi>>;
  let identities: ReturnType<typeof realIdentities>;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let people: Awaited<ReturnType<typeof seedPublicApiCompanies>>['people'];
  let ana: string;

  const send = async (token: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => {
    const answer = await real.app.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...(url.startsWith('/api/v1/') && method !== 'GET' ? { 'idempotency-key': `conexoes-${randomUUID()}` } : {}) }, ...(payload ? { payload } : {}) });
    const body = answer.json() as { data?: any; code?: string; error?: { code?: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
    return { status: answer.statusCode, data: body.data, code: body.error?.code ?? body.code, text: answer.body };
  };
  /** Pela tela, como a pessoa cria. */
  const newKey = async () => {
    const answer = await send(ana, 'POST', '/api/developer/api-keys', { name: 'Chave SINTETICA', environment: 'production', permissions: PERMISSIONS, ipAllowlist: [] });
    expect(answer.status, answer.text).toBe(200);
    return { id: answer.data.apiKey.id as string, token: answer.data.oneTimeToken as string };
  };
  /** De antes da F7-K2: existe a chave, não existe a permissão da conexão. */
  const oldKey = async () => {
    const { record, oneTimeToken } = await real.app.developerApiKeys.create({ ...A, actorId: people.ana, requestId: 'semente', name: 'Chave antiga SINTETICA', environment: 'production', permissions: PERMISSIONS, ipAllowlist: [] });
    return { id: record.id, token: oneTimeToken };
  };
  const readCard = () => {
    const card = real.app.getFunctionCatalog().cards.find((item) => item.route === 'GET /api/parties');
    if (!card) throw new Error('sem ficha de clientes');
    return card;
  };
  const can = (connectionId: string, card: ConnectionCard, scopes: readonly string[] = []) => real.app.database.withTenantScope(A, (tx) => checkConnection(tx, { ...A, connectionId, tokenScopes: scopes.filter(isPublicScope) }, card));
  const reserve = (connectionId: string) => real.app.database.withTenantScope(A, (tx) => reserveUsage(tx, { ...A, connectionId, tokenScopes: [], operationId: randomUUID(), card: ACTION, amountCents: 1 }));
  const permissions = (id: string) => `/api/connections/${id}/permissions`;
  const contact = () => ({ kind: 'pj', name: `Cliente ${randomUUID()} SINTETICO` });

  beforeAll(async () => {
    await admin.connect();
    ({ A, B, people } = await seedPublicApiCompanies(admin));
    const many = 1_000_000;
    real = await buildRealPublicApi({ database: appUrl!, redis: redisUrl! }, { limits: { perCredential: many, perCompany: many, writesPerCredential: many } });
    identities = realIdentities(real);
    ana = await identities.session(people.ana, A);
  });
  afterAll(async () => {
    await real?.close();
    await admin.end();
  });

  it('chave nova: nasce "Só consultar", consulta e não age', async () => {
    const key = await newKey();
    const view = await send(ana, 'GET', permissions(key.id));
    expect(view.status, view.text).toBe(200);
    expect(view.data).toMatchObject({ kind: 'chave', configured: true, choice: 'consultar', ownerId: people.ana, paused: false });
    expect(view.data.allowed.length).toBeGreaterThan(0);
    expect(view.data.allowed.every((pair: string) => pair.startsWith('consultar.'))).toBe(true);
    expect(await can(key.id, readCard())).toEqual({ status: 'ok', connectionName: expect.stringContaining('SINTETICA') });
    expect(await can(key.id, ACTION)).toMatchObject({ status: 'recusado', reason: 'funcao_nao_ligada' });
    expect(await reserve(key.id)).toMatchObject({ status: 'recusado', reason: 'funcao_nao_ligada' });
    expect(await companyRows(admin, A, 'SELECT 1 FROM public.connection_daily_usage WHERE connection_id = $1', key.id)).toEqual([]);
  });

  it('chave antiga: segue com o que já podia na API e não ganha nenhuma função do catálogo', async () => {
    const key = await oldKey();
    expect((await send(key.token, 'GET', '/api/v1/contacts')).status).toBe(200);
    expect((await send(key.token, 'POST', '/api/v1/contacts', contact())).status).toBe(201);
    expect((await send(key.token, 'GET', '/api/v1/sales')).status).toBe(403);
    expect((await send(ana, 'GET', permissions(key.id))).data).toMatchObject({ configured: false, choice: null, allowed: [] });
    expect(await can(key.id, readCard())).toMatchObject({ status: 'recusado', reason: 'funcao_nao_ligada' });
    expect(await can(key.id, ACTION)).toMatchObject({ status: 'recusado', reason: 'funcao_nao_ligada' });
    // Girar pela própria pessoa não abre nada.
    expect((await send(ana, 'POST', `/api/developer/api-keys/${key.id}/rotate`)).status).toBe(200);
    expect(await can(key.id, readCard())).toMatchObject({ status: 'recusado', reason: 'funcao_nao_ligada' });
  });

  it('reduzir e pausar pela tela valem na chamada seguinte da chave, com trilha; retomar devolve', async () => {
    const key = await newKey();
    const reduced = await send(ana, 'PUT', permissions(key.id), { allowed: ['consultar.vendas'] });
    expect([reduced.status, reduced.data?.allowed], reduced.text).toEqual([200, ['consultar.vendas']]);
    expect(await can(key.id, readCard())).toMatchObject({ status: 'recusado', reason: 'funcao_nao_ligada' });
    expect((await send(key.token, 'GET', '/api/v1/contacts')).status).toBe(200);
    expect((await send(ana, 'POST', `/api/connections/${key.id}/pause`)).status).toBe(200);
    const paused = await send(key.token, 'GET', '/api/v1/contacts');
    expect([paused.status, paused.code], paused.text).toEqual([403, 'OAUTH_CONNECTION_PAUSED']);
    expect((await send(ana, 'POST', `/api/connections/${key.id}/resume`)).status).toBe(200);
    expect((await send(key.token, 'GET', '/api/v1/contacts')).status).toBe(200);
    const trail = await companyRows(admin, A, "SELECT action, actor_id FROM public.audit_trail WHERE record_id = $1 AND action LIKE 'connection.%' ORDER BY action", key.id);
    expect(trail).toEqual(['connection.pause', 'connection.permissions.update', 'connection.resume'].map((action) => ({ action, actor_id: people.ana })));
  });

  it.each([
    ['pediu o catálogo: nasce "Só consultar"', ['contacts:read', 'grupo:consultar'], 'consultar'],
    ['pediu só a API: o catálogo fica fechado', ['contacts:read'], null],
  ])('aplicativo que %s; pausado pela tela, o token para na hora', async (_name, scopes, choice) => {
    const token = await identities.appToken(people.ana, A, scopes);
    expect(token).toMatch(/^dz23_oat_/u);
    const [grant] = await companyRows(admin, A, 'SELECT id::text AS id FROM public.oauth_grants WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', people.ana);
    const id = String(grant?.id);
    expect((await send(ana, 'GET', permissions(id))).data).toMatchObject({ kind: 'aplicativo', configured: true, choice });
    expect((await can(id, readCard(), scopes)).status).toBe(choice === null ? 'recusado' : 'ok');
    expect((await send(token, 'GET', '/api/v1/contacts')).status).toBe(200);
    expect((await send(ana, 'POST', `/api/connections/${id}/pause`)).status).toBe(200);
    const paused = await send(token, 'GET', '/api/v1/contacts');
    expect([paused.status, paused.code], paused.text).toEqual([403, 'OAUTH_CONNECTION_PAUSED']);
  });

  it('a conexão não mexe no próprio poder, o vendedor não alcança a dos outros e a outra empresa recebe 404', async () => {
    const key = await newKey();
    const token = await identities.appToken(people.ana, A, ['contacts:read']);
    for (const credential of [key.token, token]) {
      for (const [method, url] of [['GET', permissions(key.id)], ['PUT', permissions(key.id)], ['POST', `/api/connections/${key.id}/resume`], ['GET', '/api/connections/settings'], ['PUT', '/api/connections/settings']] as const) {
        expect([method, url, (await send(credential, method, url, method === 'PUT' ? { choice: 'tudo' } : undefined)).status]).toEqual([method, url, 401]);
      }
    }
    const beto = await identities.session(people.beto, A);
    expect((await send(beto, 'GET', permissions(key.id))).status).toBe(404);
    expect((await send(beto, 'POST', `/api/connections/${key.id}/pause`)).status).toBe(404);
    expect((await send(beto, 'GET', '/api/connections/settings')).status).toBe(403);
    const anaInB = await identities.session(people.ana, B);
    expect((await send(anaInB, 'GET', permissions(key.id))).status).toBe(404);
    expect((await send(anaInB, 'POST', `/api/connections/${key.id}/pause`)).status).toBe(404);
    expect((await send(ana, 'GET', permissions(key.id))).data.paused).toBe(false);
  });

  it('a empresa liga os assistentes e muda o limite do dia pela tela; a outra empresa não muda', async () => {
    expect((await send(ana, 'GET', '/api/connections/settings')).data).toMatchObject({ mcpEnabled: false });
    const changed = await send(ana, 'PUT', '/api/connections/settings', { mcpEnabled: true, dayCents: 100_000 });
    expect([changed.status, changed.data], changed.text).toEqual([200, { mcpEnabled: true, dayCents: 100_000 }]);
    expect((await send(ana, 'GET', '/api/connections/settings')).data).toEqual({ mcpEnabled: true, dayCents: 100_000 });
    expect((await send(await identities.session(people.ana, B), 'GET', '/api/connections/settings')).data).toMatchObject({ mcpEnabled: false });
  });
});
