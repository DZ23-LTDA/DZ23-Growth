import { afterEach, describe, expect, it } from 'vitest';

import { JwtTokenIssuer } from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

/*
 * FECHO-W7: a sessão que entrou de verdade tem um teto próprio (RATE_LIMIT_SESSION_MAX), medido no navegador. Quem não entrou,
 * as rotas públicas, o login e as rotas com teto próprio continuam com o de sempre, mesmo mandando um token válido.
 */
type Context = Awaited<ReturnType<typeof buildTestApp>>;
let context: Context | undefined;

afterEach(async () => {
  await context?.close();
  context = undefined;
});

async function open(env: Record<string, string>): Promise<Context> {
  context = await buildTestApp(env);
  return context;
}

async function tokenOf(target: Context): Promise<string> {
  const session = await target.sessions.createSession({
    userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1'], role: 'manager', metadata: {}, expiresAt: '2099-08-01T00:00:00.000Z',
  });
  return new JwtTokenIssuer(createJwtAuthConfig(target.config)).issueAccessToken({ session, allowedRoles: ['manager'] });
}

async function statuses(target: Context, times: number, url: string, token?: string): Promise<number[]> {
  const result: number[] = [];
  for (let index = 0; index < times; index += 1) {
    const response = await target.app.inject({ method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {} });
    result.push(response.statusCode);
  }
  return result;
}

describe('limite de pedidos da sessão autenticada', () => {
  it('a sessão usa o teto próprio e o abuso recebe 429 com a espera; outra sessão não é afetada', async () => {
    const target = await open({ RATE_LIMIT_MAX: '2', RATE_LIMIT_SESSION_MAX: '4' });
    const token = await tokenOf(target);
    expect(await statuses(target, 5, '/api/auth/me', token)).toEqual([200, 200, 200, 200, 429]);
    const blocked = await target.app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(await statuses(target, 1, '/api/auth/me', await tokenOf(target))).toEqual([200]);
  });

  it('quem não entrou continua no teto por IP', async () => {
    const target = await open({ RATE_LIMIT_MAX: '2', RATE_LIMIT_SESSION_MAX: '4' });
    expect(await statuses(target, 3, '/api/health')).toEqual([200, 200, 429]);
  });

  it('token inventado conta no IP e não ganha teto maior', async () => {
    const target = await open({ RATE_LIMIT_MAX: '2', RATE_LIMIT_SESSION_MAX: '4' });
    const response = await target.app.inject({ method: 'GET', url: '/api/auth/google/config', headers: { authorization: 'Bearer token-SINTETICO-invalido' } });
    expect(response.headers['x-ratelimit-limit']).toBe('2');
  });

  it('rota pública com token válido fica no teto comum e não gasta o da sessão', async () => {
    const target = await open({ RATE_LIMIT_MAX: '2', RATE_LIMIT_SESSION_MAX: '4' });
    const token = await tokenOf(target);
    const limits: unknown[] = [];
    for (let index = 0; index < 3; index += 1) {
      const response = await target.app.inject({ method: 'GET', url: '/api/auth/google/config', headers: { authorization: `Bearer ${token}` } });
      limits.push(response.headers['x-ratelimit-limit'], response.statusCode === 429);
    }
    expect(limits).toEqual(['2', false, '2', false, '2', true]);
    expect(await statuses(target, 1, '/api/auth/me', token)).toEqual([200]);
  });

  it('login não muda: teto de 10 por IP, mesmo com o da sessão alto', async () => {
    const target = await open({ RATE_LIMIT_SESSION_MAX: '5000' });
    const response = await target.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'ninguem@example.invalid', password: 'senha-SINTETICA' } });
    expect(response.statusCode).toBe(401);
    expect(response.headers['x-ratelimit-limit']).toBe('10');
  });

  it('o teto da sessão nunca fica abaixo do comum', async () => {
    const target = await open({ RATE_LIMIT_MAX: '50', RATE_LIMIT_SESSION_MAX: '4' });
    const response = await target.app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${await tokenOf(target)}` } });
    expect(response.headers['x-ratelimit-limit']).toBe('50');
  });
});
