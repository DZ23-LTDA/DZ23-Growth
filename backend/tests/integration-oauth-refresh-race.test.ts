/**
 * F7-FIX-SEG-3 (M3): desligar a conta do Google enquanto o acesso é renovado. A renovação nunca reativa o que a pessoa desligou, nem escreve
 * por cima de uma conta ligada de novo. Vale para a tela e para as IAs, que usam a mesma rota. Dados SINTETICOS.
 */
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  InMemoryIntegrationOAuthGrantRepository, InMemoryIntegrationOAuthStateRepository, IntegrationCredentialCrypto, IntegrationOAuthCrypto, IntegrationOAuthPersistenceService,
} from '../api/src/integration-connections/index.js';
import { GoogleOAuthProvider } from '../api/src/integration-oauth/google-oauth.provider.js';
import { GoogleWorkspaceConsumer } from '../api/src/integration-oauth/google-workspace.consumer.js';
import { buildTestApp } from './helpers/app.js';

import type { IntegrationOAuthAuditEvent } from '../api/src/integration-connections/index.js';

const scope = { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'manager-1' };
const provider = 'google_workspace' as const;
const SOON = () => new Date(Date.now() + 1_000);
const LATER = () => new Date(Date.now() + 3_600_000);
const saved = (accessToken: string, expiresAt: Date) => ({ providerId: provider, tokens: { accessToken, refreshToken: `renova-${accessToken}` }, scopes: ['calendar'], tokenType: 'Bearer', expiresAt });

describe('a gravação da renovação', () => {
  function setup() {
    const events: IntegrationOAuthAuditEvent[] = [];
    const grants = new InMemoryIntegrationOAuthGrantRepository();
    const service = new IntegrationOAuthPersistenceService({
      states: new InMemoryIntegrationOAuthStateRepository(), grants, audit: { record: async (event) => { events.push(event); } },
      crypto: new IntegrationOAuthCrypto(new IntegrationCredentialCrypto({ secret: '0123456789abcdef0123456789abcdef', keyId: 'k' })),
    });
    return { service, grants, events };
  }

  it('desligada no meio: recusa, continua desligada, e a trilha diz que não renovou', async () => {
    const { service, grants, events } = setup();
    await service.saveGrant(scope, saved('velho', SOON()));
    const { grant } = await service.getRuntimeTokens(scope, provider);
    await service.revoke(scope, provider);
    await expect(service.saveGrant(scope, { ...saved('novo', LATER()), operation: 'refresh', refreshOf: grant })).rejects.toMatchObject({ code: 'INTEGRATION_OAUTH_GRANT_NOT_ACTIVE', statusCode: 409 });
    expect(await grants.find(scope, provider)).toMatchObject({ status: 'revoked', version: 1 });
    expect(events.at(-1)).toMatchObject({ operation: 'refresh', outcome: 'failure', errorCode: 'INTEGRATION_OAUTH_GRANT_NOT_ACTIVE' });
  });

  it('sem dizer de qual partiu, também não reativa nem cria', async () => {
    const { service, grants } = setup();
    await expect(service.saveGrant(scope, { ...saved('novo', LATER()), operation: 'refresh' })).rejects.toMatchObject({ code: 'INTEGRATION_OAUTH_GRANT_NOT_ACTIVE' });
    expect(await grants.find(scope, provider)).toBeNull();
    await service.saveGrant(scope, saved('velho', SOON()));
    await service.revoke(scope, provider);
    await expect(service.saveGrant(scope, { ...saved('novo', LATER()), operation: 'refresh' })).rejects.toMatchObject({ code: 'INTEGRATION_OAUTH_GRANT_NOT_ACTIVE' });
    // Ligar de novo, pela tela, continua podendo.
    expect(await service.saveGrant(scope, saved('religada', LATER()))).toMatchObject({ status: 'active', version: 2 });
  });

  it('desligada e ligada de novo no meio: o acesso da ligação nova fica', async () => {
    const { service } = setup();
    await service.saveGrant(scope, saved('velho', SOON()));
    const { grant } = await service.getRuntimeTokens(scope, provider);
    await service.revoke(scope, provider);
    await service.saveGrant(scope, saved('outra-conta', LATER()));
    await expect(service.saveGrant(scope, { ...saved('novo', LATER()), operation: 'refresh', refreshOf: grant })).rejects.toMatchObject({ code: 'INTEGRATION_OAUTH_GRANT_CHANGED', statusCode: 409 });
    expect((await service.getRuntimeTokens(scope, provider)).tokens.accessToken).toBe('outra-conta');
  });
});

describe('na rota da agenda do Google', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { vi.restoreAllMocks(); await close?.(); close = undefined; });

  async function setup() {
    const { app, close: end } = await buildTestApp({ GOOGLE_CLIENT_ID: 'exemplo-sintetico.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'placeholder-client-secret', GOOGLE_REDIRECT_URI: 'https://www.dz23.com.br/volta' }, {
      membershipFallbackData: {
        tenantMemberships: [{ actorId: 'manager-1', tenantId: scope.tenantId, role: 'operator', status: 'active' }],
        companyMemberships: [{ actorId: 'manager-1', tenantId: scope.tenantId, companyId: scope.companyId, role: 'company_owner', status: 'active' }],
      },
    });
    close = end;
    const now = Math.floor(Date.now() / 1_000);
    const authorization = `Bearer ${await new SignJWT({ tenantId: scope.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId: scope.tenantId, companyId: scope.companyId }] })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'))}`;
    const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, headers: { authorization }, ...(payload ? { payload } : {}) });
    let account = 0;
    vi.spyOn(GoogleOAuthProvider.prototype, 'exchangeCode').mockImplementation(async () => { account += 1; return { accessToken: `conta-${account}`, refreshToken: `renova-${account}`, scopes: ['calendar'], tokenType: 'Bearer', expiresInSeconds: account === 1 ? 1 : 3_600 }; });
    vi.spyOn(GoogleOAuthProvider.prototype, 'revoke').mockResolvedValue(undefined);
    const list = vi.spyOn(GoogleWorkspaceConsumer.prototype, 'listCalendarEvents').mockResolvedValue({ items: [] } as never);
    const refresh = vi.spyOn(GoogleOAuthProvider.prototype, 'refresh');
    const connect = async () => {
      const start = await call('POST', '/api/integration-oauth/google_workspace/start');
      expect(start.statusCode, start.body).toBe(200);
      const state = new URL(start.json().data.authorizationUrl).searchParams.get('state');
      expect((await call('POST', '/api/integration-oauth/callback', { providerId: provider, code: 'codigo-sintetico', state })).statusCode).toBe(200);
    };
    const connections = async () => (await call('GET', '/api/integration-oauth')).json().data as { status: string }[];
    await connect();
    return { call, connect, connections, list, refresh, events: () => call('GET', '/api/integrations/google/calendar/events') };
  }
  const renewed = { accessToken: 'renovado', scopes: ['calendar'], tokenType: 'Bearer', expiresInSeconds: 3_600 };

  it('desligar durante a renovação: a conta continua desligada, e o acesso novo não é usado', async () => {
    const t = await setup();
    t.refresh.mockImplementation(async () => { expect((await t.call('DELETE', '/api/integration-oauth/google_workspace')).json().data).toMatchObject({ disconnected: true }); return renewed; });
    const answer = await t.events();
    expect(answer.statusCode).toBe(409);
    expect(answer.json().error.code).toBe('INTEGRATION_OAUTH_GRANT_NOT_ACTIVE');
    expect(t.list).not.toHaveBeenCalled();
    expect(await t.connections()).toEqual([]);
  });

  it('desligar e ligar outra conta durante a renovação: usa a conta nova', async () => {
    const t = await setup();
    t.refresh.mockImplementation(async () => { await t.call('DELETE', '/api/integration-oauth/google_workspace'); await t.connect(); return renewed; });
    expect((await t.events()).statusCode).toBe(200);
    expect(t.list).toHaveBeenCalledWith('conta-2', expect.anything());
  });

  it('sem corrida, a renovação continua guardada e usada', async () => {
    const t = await setup();
    t.refresh.mockResolvedValue(renewed);
    expect((await t.events()).statusCode).toBe(200);
    expect((await t.events()).statusCode).toBe(200);
    expect(t.refresh).toHaveBeenCalledTimes(1);
    expect(t.list).toHaveBeenLastCalledWith('renovado', expect.anything());
  });
});
