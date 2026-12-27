import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AuthAttemptsUnavailableError,
  InMemoryAuthAttemptRepository,
  InMemoryCredentialRepository,
  verifyGoogleIdToken,
} from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';

import type * as AuthModule from '../api/src/auth/index.js';
import type { AuthAttemptRepository } from '../api/src/auth/index.js';

/*
 * F0-B7 (auditoria Codex da D4): o 503 AUTH_TEMPORARILY_UNAVAILABLE do login também vale nas
 * entrada federada (Google na web; as entradas do app de celular saíram na F0-B8, DEC-54). A
 * verificação do token do provedor é substituída por um dublê; o vínculo da identidade roda num
 * banco falso em memória.
 */
vi.mock('../api/src/auth/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof AuthModule>();
  return {
    ...original,
    verifyGoogleIdToken: vi.fn(async () => ({ subject: 'google-sub-1', email: 'manager-1@dz23.com.br' })),
  };
});

const now = '2026-07-02T00:00:00.000Z';

class UnavailableAuthAttempts implements AuthAttemptRepository {
  async recordAttempt(): Promise<never> { throw new AuthAttemptsUnavailableError(); }
  async countRecentFailures(): Promise<never> { throw new AuthAttemptsUnavailableError(); }
  async markSuccess(): Promise<never> { throw new AuthAttemptsUnavailableError(); }
}

/** Banco falso só para a tabela de identidades federadas (select/insert/update encadeados). */
function fakeFederatedDatabase() {
  const rows: Array<{ id: string; userId: string; subject: string; email: string }> = [];
  const chain = (result: () => unknown) => {
    const node: Record<string, unknown> = {};
    for (const method of ['from', 'where', 'limit', 'values', 'onConflictDoNothing', 'set']) node[method] = (value?: unknown) => {
      if (method === 'values' && value && typeof value === 'object') rows.push(value as (typeof rows)[number]);
      return node;
    };
    node.execute = async () => result();
    return node;
  };
  return {
    select: () => chain(() => rows.slice(0, 1)),
    insert: () => chain(() => []),
    update: () => chain(() => []),
  };
}

async function buildContext(attempts: AuthAttemptRepository) {
  const context = await buildTestApp({ GOOGLE_AUTH_CLIENT_ID: 'auth-client.apps.googleusercontent.com' }, {
    usersFallbackData: {
      users: [{ id: 'manager-1', email: 'manager-1@dz23.com.br', status: 'active', profile: { displayName: 'Manager One' }, createdAt: now, updatedAt: now }],
    },
    membershipFallbackData: {
      tenantMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', role: 'manager', status: 'active' }],
      companyMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' }],
    },
    credentialRepository: new InMemoryCredentialRepository(),
    authAttemptRepository: attempts,
  });
  const database = fakeFederatedDatabase();
  (context.app.database as unknown as { withFederatedSubject: unknown }).withFederatedSubject =
    async (_subject: string, fn: (db: unknown) => Promise<unknown>) => fn(database);
  return context;
}

const entries = [
  { name: 'Google na web', url: '/api/auth/google', payload: { credential: `google-${'x'.repeat(120)}`, acceptTerms: true }, origin: true },
] as const;

const contexts: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
});

describe('503 do login nas entradas federadas (F0-B7)', () => {
  it.each(entries)('$name: registro de tentativas fora do ar responde 503 com Retry-After e sem sessão', async (entry) => {
    const context = await buildContext(new UnavailableAuthAttempts());
    contexts.push(context);
    const response = await context.app.inject({
      method: 'POST',
      url: entry.url,
      headers: {
        'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0',
        ...(entry.origin ? { origin: context.config.get('APP_PUBLIC_URL') } : {}),
      },
      payload: entry.payload,
    });

    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('30');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.json()).toMatchObject({ success: false, error: { code: 'AUTH_TEMPORARILY_UNAVAILABLE' } });
    expect(JSON.stringify(response.json())).not.toMatch(/accessToken|refreshToken|sessionId/u);
    expect(await context.sessions.listActiveSessionsByUser('manager-1')).toEqual([]);
  });

  it('SEG-13: sem conseguir conferir o token com o Google, 503 com "tente de novo" e sem sessão', async () => {
    const context = await buildContext(new InMemoryAuthAttemptRepository());
    contexts.push(context);
    vi.mocked(verifyGoogleIdToken).mockRejectedValueOnce(new TypeError('fetch failed'));
    const response = await context.app.inject({
      method: 'POST', url: '/api/auth/google', headers: { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0', origin: context.config.get('APP_PUBLIC_URL') },
      payload: { credential: `google-${'x'.repeat(120)}`, acceptTerms: true },
    });
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('30');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.json()).toMatchObject({ error: { code: 'AUTH_TEMPORARILY_UNAVAILABLE' } });
    expect(await context.sessions.listActiveSessionsByUser('manager-1')).toEqual([]);
  });

  it('SEG-13: em produção, sem conseguir ler as empresas da pessoa, 503 com "tente de novo"; a tentativa não conta como recusa', async () => {
    const attempts = new InMemoryAuthAttemptRepository();
    const context = await buildContext(attempts);
    contexts.push(context);
    const recorded = vi.spyOn(attempts, 'recordAttempt');
    let production = false;
    const get = context.app.config.get.bind(context.app.config);
    vi.spyOn(context.app.config, 'get').mockImplementation(((key: never) => (key === 'NODE_ENV' && production ? 'production' : get(key))) as never);
    // O app de teste não tem banco: a configuração de produção vale a partir da leitura que cai.
    const client = context.app.database.getClient.bind(context.app.database);
    vi.spyOn(context.app.database, 'getClient').mockImplementation(() => new Proxy(client(), {
      get(target, property) {
        const original = Reflect.get(target, property) as unknown;
        if (property !== 'execute') return original;
        return async (query: { queryChunks?: unknown }) => {
          if (!JSON.stringify(query.queryChunks ?? '').includes('list_login_tenants')) return (original as (input: unknown) => unknown).call(target, query);
          production = true;
          throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        };
      },
    }));
    const response = await context.app.inject({
      method: 'POST', url: '/api/auth/google', headers: { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0', origin: context.config.get('APP_PUBLIC_URL') },
      payload: { credential: `google-${'x'.repeat(120)}`, acceptTerms: true },
    });
    expect(response.statusCode, response.body).toBe(503);
    expect(response.headers['retry-after']).toBe('30');
    expect(response.json()).toMatchObject({ error: { code: 'AUTH_TEMPORARILY_UNAVAILABLE' } });
    expect(recorded.mock.calls.map(([attempt]) => attempt.status)).toEqual(['requested']);
    expect(await context.sessions.listActiveSessionsByUser('manager-1')).toEqual([]);
  });

  it('controle: com o registro de tentativas no ar, a mesma entrada entra (200, cookie e sessão ativa)', async () => {
    const context = await buildContext(new InMemoryAuthAttemptRepository());
    contexts.push(context);
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/auth/google',
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0', origin: context.config.get('APP_PUBLIC_URL') },
      payload: { credential: `google-${'x'.repeat(120)}`, acceptTerms: true },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ success: true, data: { user: { userId: 'manager-1' }, sessionId: expect.any(String) } });
    expect(String(response.headers['set-cookie'])).toMatch(/^dz23_rt=dz23_rt_.*HttpOnly/u);
    expect(await context.sessions.listActiveSessionsByUser('manager-1')).toHaveLength(1);
  });
});
