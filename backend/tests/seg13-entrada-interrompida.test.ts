import { describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { Argon2PasswordVerifier, InMemoryAuthAttemptRepository, InMemoryAuthSessionAuditRepository, InMemoryCredentialRepository } from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyRequest } from 'fastify';
import type { AccessRepository } from '../api/src/access-control/access.repository.js';

/*
 * SEG-13: a entrada termina inteira ou não termina. Se algo que ela lê ou grava não responde, a pessoa recebe "tente de novo" (503) e não fica
 * sessão aberta que ninguém recebeu. A recusa durante o bloqueio não conta como erro novo.
 */
const PASSWORD = 'test-login-passphrase';
const now = '2026-07-02T00:00:00.000Z';
const down = () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); };

async function context(attempts = new InMemoryAuthAttemptRepository(), role: 'manager' | 'tenant_owner' = 'manager') {
  const built = await buildTestApp({}, {
    usersFallbackData: { users: [{ id: 'manager-1', email: 'manager-1@dz23.com.br', status: 'active', profile: { displayName: 'Manager One' }, createdAt: now, updatedAt: now }] },
    membershipFallbackData: {
      tenantMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', role, status: 'active' }],
      companyMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', role, status: 'active' }],
    },
    credentialRepository: new InMemoryCredentialRepository({ credentials: [{
      id: 'credential-1', userId: 'manager-1', passwordHash: await new Argon2PasswordVerifier({ memoryCost: 8192, timeCost: 1 }).hashPassword(PASSWORD),
      passwordAlgorithm: 'argon2id', passwordVersion: 1, status: 'active', createdAt: now, updatedAt: now,
    }] }),
    authAttemptRepository: attempts,
    authSessionAuditRepository: new InMemoryAuthSessionAuditRepository(),
  });
  const login = (password = PASSWORD) => built.app.inject({
    method: 'POST', url: '/api/auth/login', headers: { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0' },
    payload: { email: 'manager-1@dz23.com.br', password, tenantSlug: 'tenant-one', companySlug: 'company-one' },
  });
  return { ...built, attempts, login };
}
type Built = Awaited<ReturnType<typeof context>>;

describe('entrada interrompida no meio', () => {
  it.each<[string, (built: Built) => unknown]>([
    ['a leitura da pessoa', ({ app }) => vi.spyOn(app.users, 'validateUserActive').mockImplementation(down)],
    ['a leitura do vínculo', ({ app }) => vi.spyOn(app.membership, 'resolveMembership').mockImplementation(down)],
    ['a gravação da sessão', ({ sessions }) => vi.spyOn(sessions, 'createSession').mockImplementation(down)],
    ['a gravação do token de renovação', ({ sessions }) => vi.spyOn(sessions, 'markRefreshRotated').mockImplementation(down)],
    ['a trilha da sessão', ({ app }) => vi.spyOn(app.sessions as unknown as { recordAudit: () => void }, 'recordAudit').mockImplementation(down)],
    ['a segunda leitura da senha', ({ app }) => vi.spyOn(app.credentials, 'getByUserId').mockImplementation(down)],
  ])('%s não respondeu: 503, sem token e sem sessão aberta', async (_name, breakIt) => {
    const built = await context();
    breakIt(built);
    const response = await built.login();
    vi.restoreAllMocks();
    expect(response.statusCode, response.body).toBe(503);
    expect(response.headers['retry-after']).toBe('30');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.json()).toMatchObject({ code: 'AUTH_TEMPORARILY_UNAVAILABLE', message: 'Login indisponível no momento. Tente novamente em alguns minutos.' });
    expect(await built.sessions.listActiveSessionsByUser('manager-1')).toEqual([]);
    expect((await built.login()).statusCode).toBe(200);
    await built.close();
  });

  it('o que vem depois da sessão também: sem terminar, ela é encerrada', async () => {
    const built = await context(undefined, 'tenant_owner');
    const real = built.app.config.get.bind(built.app.config);
    // Quando esta leitura falha, o ambiente responde como o de produção, onde ela é obrigatória.
    let production = false;
    vi.spyOn(built.app.config, 'get').mockImplementation(((key: string) => (key === 'NODE_ENV' && production ? 'production' : real(key as never))) as never);
    const created = vi.spyOn(built.sessions, 'createSession');
    const status = vi.spyOn(built.app.billingProvisioning, 'getProfileOnboardingStatus').mockImplementation(() => { production = true; return down(); });
    const response = await built.login();
    expect(status).toHaveBeenCalledOnce();
    await expect(created.mock.results[0]!.value).resolves.toBeDefined();
    vi.restoreAllMocks();
    expect(response.statusCode, response.body).toBe(503);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(await built.sessions.listActiveSessionsByUser('manager-1')).toEqual([]);
    await built.close();
  });

  it('a recusa durante o bloqueio não o prolonga: só a senha errada conta', async () => {
    const attempts = new InMemoryAuthAttemptRepository();
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const base = { email: 'manager-1@dz23.com.br', passwordProvided: true };
    for (let n = 0; n < 5; n += 1) await attempts.recordAttempt({ ...base, status: 'failed', reason: 'LOGIN_PASSWORD_INVALID', attemptedAt: minutesAgo(16) });
    for (let n = 0; n < 5; n += 1) await attempts.recordAttempt({ ...base, status: 'denied', reason: 'LOGIN_BRUTE_FORCE_BLOCKED', attemptedAt: minutesAgo(5) });
    const built = await context(attempts);
    expect((await built.login()).statusCode).toBe(200);
    for (let n = 0; n < 5; n += 1) expect((await built.login('senha-errada')).statusCode).toBe(401);
    expect((await built.login()).statusCode).toBe(429);
    await built.close();
  });
});

describe('perfil de acesso que não deu para ler', () => {
  const request = (company = 'company-1') => ({
    authenticated: true, actor: { id: 'manager-1' },
    membershipContext: { tenantId: 'tenant_1', companyId: company, status: 'active', companyRole: 'manager', tenantRole: null },
  }) as unknown as FastifyRequest;

  it('é "tente de novo" (503), nunca recusa nem acesso; na volta, lê de novo', async () => {
    let broken = true;
    const access = new AccessService({ findMemberProfile: async () => (broken ? down() : null), findPresetProfile: async () => null } as unknown as AccessRepository);
    const same = request();
    await expect(access.forRequest(same)).rejects.toMatchObject({ statusCode: 503, code: 'AUTH_TEMPORARILY_UNAVAILABLE', expose: true, message: 'Não foi possível conferir o seu acesso agora. Tente de novo em instantes.' });
    broken = false;
    await expect(access.forRequest(same)).resolves.toMatchObject({ isOwner: false });
  });

  it('sem empresa na sessão continua sendo recusa', async () => {
    const access = new AccessService({} as AccessRepository);
    await expect(access.forRequest({ authenticated: true, actor: { id: 'x' } } as unknown as FastifyRequest)).rejects.toMatchObject({ statusCode: 403 });
  });
});
