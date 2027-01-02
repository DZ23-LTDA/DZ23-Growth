import { afterEach, expect, it, vi } from 'vitest';

import { Argon2PasswordVerifier, InMemoryCredentialRepository } from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';

/*
 * O prazo da sessão é contado da entrada. Um painel aberto que busca sozinho, renovando o acesso,
 * termina na mesma hora que uma sessão sem nenhum pedido.
 */
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SESSION_DAYS = 30;
const PASSWORD = 'Primeira#Senha2026';
const browser = { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0' };
let close: (() => Promise<void>) | undefined;
let address = 0;

afterEach(async () => {
  vi.useRealTimers();
  await close?.();
});

it('busca automática com renovação não muda a hora em que a sessão termina', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T12:00:00.000Z') });
  const credentials = new InMemoryCredentialRepository();
  const passwordHash = await new Argon2PasswordVerifier().hashPassword(PASSWORD);
  await credentials.savePasswordHash({ userId: 'dona', passwordHash, passwordAlgorithm: 'argon2id', passwordVersion: 1, status: 'active' });
  const createdAt = '2026-07-02T00:00:00.000Z';
  const context = await buildTestApp({}, {
    usersFallbackData: { users: [{ id: 'dona', email: 'dona@example.com', status: 'active', profile: { displayName: 'Dona' }, createdAt, updatedAt: createdAt }] } as never,
    membershipFallbackData: {
      tenantMemberships: [{ actorId: 'dona', tenantId: 'tenant_1', role: 'tenant_owner', status: 'active' }],
      companyMemberships: [{ actorId: 'dona', tenantId: 'tenant_1', companyId: 'company-1', role: 'company_owner', status: 'active' }],
    },
    credentialRepository: credentials,
  });
  close = () => context.close();
  const nextAddress = () => `10.9.${Math.floor((address += 1) / 250) % 250}.${(address % 250) + 1}`;

  const signIn = async () => {
    const response = await context.app.inject({
      method: 'POST', url: '/api/auth/login', headers: browser, remoteAddress: nextAddress(), payload: { email: 'dona@example.com', password: PASSWORD },
    });
    expect(response.statusCode, response.body).toBe(200);
    const data = response.json().data as { accessToken: string; sessionId: string };
    return { ...data, cookie: /dz23_rt=([^;]+)/u.exec(String(response.headers['set-cookie']))?.[1] ?? '' };
  };
  const renew = (session: { sessionId: string; cookie: string }) => context.app.inject({
    method: 'POST', url: '/api/auth/refresh', remoteAddress: nextAddress(),
    headers: { ...browser, origin: context.config.get('APP_PUBLIC_URL'), cookie: `dz23_rt=${session.cookie}` },
    payload: { sessionId: session.sessionId },
  });

  const signedInAt = Date.now();
  const polling = await signIn();
  const idle = await signIn();
  const deadline = (await context.app.sessions.getSessionById(polling.sessionId))?.expiresAt;
  expect(Date.parse(deadline ?? '')).toBe(signedInAt + SESSION_DAYS * DAY);

  // Nas primeiras 4 horas, a cada 5 minutos, como o painel; depois, a cada 12 horas até o fim do prazo.
  const end = signedInAt + SESSION_DAYS * DAY;
  let searches = 0;
  for (let at = signedInAt + 5 * MINUTE; at < end; at += at < signedInAt + 4 * 60 * MINUTE ? 5 * MINUTE : 12 * 60 * MINUTE) {
    vi.setSystemTime(at);
    const renewed = await renew(polling);
    expect(renewed.statusCode, renewed.body).toBe(200);
    polling.accessToken = renewed.json().data.accessToken as string;
    polling.cookie = /dz23_rt=([^;]+)/u.exec(String(renewed.headers['set-cookie']))?.[1] ?? '';
    const search = await context.app.inject({
      method: 'GET', url: '/api/auth/me', remoteAddress: nextAddress(), headers: { ...browser, authorization: `Bearer ${polling.accessToken}` },
    });
    expect(search.statusCode).toBe(200);
    searches += 1;
  }
  expect(searches).toBeGreaterThan(100);
  expect((await context.app.sessions.getSessionById(polling.sessionId))?.expiresAt).toBe(deadline);

  vi.setSystemTime(end);
  for (const session of [polling, idle]) {
    const refused = await renew(session);
    expect(refused.statusCode, refused.body).toBe(401);
  }
  const after = await context.app.inject({
    method: 'GET', url: '/api/auth/me', remoteAddress: nextAddress(), headers: { ...browser, authorization: `Bearer ${polling.accessToken}` },
  });
  expect(after.statusCode).toBe(401);
}, 60_000);
