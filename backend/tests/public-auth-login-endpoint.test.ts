import { describe, expect, it } from 'vitest';

import {
  Argon2PasswordVerifier,
  AuthAttemptsUnavailableError,
  InMemoryAuthAttemptRepository,
  InMemoryAuthSessionAuditRepository,
  InMemoryCredentialRepository,
} from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';

import type { AuthAttemptRepository } from '../api/src/auth/index.js';
import type {
  CompanyMembership,
  InMemoryMembershipRepositoryData,
  MembershipRole,
  TenantMembership,
} from '../api/src/membership/index.js';
import type { InMemoryUserRepositoryData, User } from '../api/src/users/index.js';

const loginPassword = 'test-login-passphrase';
const now = '2026-07-02T00:00:00.000Z';
const endpoint = '/api/auth/login';

function userData(status: User['status'] = 'active'): InMemoryUserRepositoryData {
  return {
    users: [{
      id: 'manager-1',
      email: 'manager-1@dz23.com.br',
      status,
      profile: { displayName: 'Manager One' },
      createdAt: now,
      updatedAt: now,
    }],
  };
}

function membershipData(role: MembershipRole = 'manager'): InMemoryMembershipRepositoryData {
  const tenantMemberships: TenantMembership[] = [{
    actorId: 'manager-1',
    tenantId: 'tenant_1',
    role,
    status: 'active',
  }];
  const companyMemberships: CompanyMembership[] = [{
    actorId: 'manager-1',
    tenantId: 'tenant_1',
    companyId: 'company-1',
    role,
    status: 'active',
  }];

  return { tenantMemberships, companyMemberships };
}

async function credentialRepository(status: 'active' | 'inactive' | 'revoked' | 'rotating' = 'active') {
  const verifier = new Argon2PasswordVerifier({ memoryCost: 8192, timeCost: 1 });
  const passwordHash = await verifier.hashPassword(loginPassword);

  return new InMemoryCredentialRepository({
    credentials: [{
      id: 'credential-1',
      userId: 'manager-1',
      passwordHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
      status,
      createdAt: now,
      updatedAt: now,
    }],
  });
}

async function buildLoginContext(options: {
  userStatus?: User['status'];
  credentialStatus?: 'active' | 'inactive' | 'revoked' | 'rotating';
  credentialMissing?: boolean;
  membershipMissing?: boolean;
  membershipFallbackData?: InMemoryMembershipRepositoryData;
  attempts?: AuthAttemptRepository;
} = {}) {
  const attempts = options.attempts ?? new InMemoryAuthAttemptRepository();
  const audit = new InMemoryAuthSessionAuditRepository();
  const credentials = options.credentialMissing
    ? new InMemoryCredentialRepository()
    : await credentialRepository(options.credentialStatus ?? 'active');
  const context = await buildTestApp({}, {
    usersFallbackData: userData(options.userStatus ?? 'active'),
    membershipFallbackData: options.membershipMissing
      ? { tenantMemberships: [], companyMemberships: [] }
      : options.membershipFallbackData
        ? options.membershipFallbackData
      : membershipData(),
    credentialRepository: credentials,
    authAttemptRepository: attempts,
    authSessionAuditRepository: audit,
  });

  return {
    ...context,
    attempts,
    audit,
  };
}

async function postLogin(context: Awaited<ReturnType<typeof buildLoginContext>>, password = loginPassword) {
  return context.app.inject({
    method: 'POST',
    url: endpoint,
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0 Safari/537.36',
    },
    payload: {
      email: 'MANAGER-1@DZ23.COM.BR',
      password,
      tenantSlug: 'tenant-one',
      companySlug: 'company-one',
    },
  });
}

/** Registro de tentativas fora do ar: cada chamada falha como o repositório real. */
class UnavailableAuthAttempts implements AuthAttemptRepository {
  constructor(private readonly failOn: 'every-call' | 'mark-success' = 'every-call') {}

  private readonly delegate = new InMemoryAuthAttemptRepository();

  async recordAttempt(input: Parameters<AuthAttemptRepository['recordAttempt']>[0]) {
    if (this.failOn === 'every-call') throw new AuthAttemptsUnavailableError();
    return this.delegate.recordAttempt(input);
  }

  async countRecentFailures(input: Parameters<AuthAttemptRepository['countRecentFailures']>[0]) {
    if (this.failOn === 'every-call') throw new AuthAttemptsUnavailableError();
    return this.delegate.countRecentFailures(input);
  }

  async markSuccess(): Promise<void> {
    throw new AuthAttemptsUnavailableError();
  }
}

function expectAuthTemporarilyUnavailable(response: Awaited<ReturnType<typeof postLogin>>) {
  expect(response.statusCode).toBe(503);
  expect(response.headers['retry-after']).toBe('30');
  expect(response.headers['set-cookie']).toBeUndefined();
  const body = response.json();
  expect(body).toMatchObject({
    success: false,
    code: 'AUTH_TEMPORARILY_UNAVAILABLE',
    message: 'Login indisponível no momento. Tente novamente em alguns minutos.',
    error: {
      code: 'AUTH_TEMPORARILY_UNAVAILABLE',
      message: 'Login indisponível no momento. Tente novamente em alguns minutos.',
    },
  });
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain('accessToken');
  expect(serialized).not.toContain('refreshToken');
  expect(serialized).not.toContain('sessionId');
}

describe('Public auth login endpoint', () => {
  describe('when the auth attempts repository is unavailable', () => {
    it('answers 503 AUTH_TEMPORARILY_UNAVAILABLE with valid credentials and never issues a session', async () => {
      const context = await buildLoginContext({ attempts: new UnavailableAuthAttempts() });
      const response = await postLogin(context);

      expectAuthTemporarilyUnavailable(response);
      // F0-B7: nenhuma sessão foi gravada no repositório.
      expect(await context.sessions.listActiveSessionsByUser('manager-1')).toEqual([]);
      await context.close();
    });

    it('answers 503 AUTH_TEMPORARILY_UNAVAILABLE with invalid credentials', async () => {
      const context = await buildLoginContext({ attempts: new UnavailableAuthAttempts() });
      const response = await postLogin(context, 'test-wrong-passphrase');

      expectAuthTemporarilyUnavailable(response);
      // F0-B7: nenhuma sessão foi gravada no repositório.
      expect(await context.sessions.listActiveSessionsByUser('manager-1')).toEqual([]);
      await context.close();
    });

    it('answers 503 when the repository fails only after the password was verified', async () => {
      const context = await buildLoginContext({ attempts: new UnavailableAuthAttempts('mark-success') });
      const response = await postLogin(context);

      expectAuthTemporarilyUnavailable(response);
      // F0-B7: nenhuma sessão foi gravada no repositório.
      expect(await context.sessions.listActiveSessionsByUser('manager-1')).toEqual([]);
      await context.close();
    });
  });

  it('uses the dedicated Google authentication client before the integration OAuth client', async () => {
    const context = await buildTestApp({
      GOOGLE_AUTH_CLIENT_ID: 'auth-client.apps.googleusercontent.com',
      GOOGLE_CLIENT_ID: 'integration-client.apps.googleusercontent.com',
    });

    const response = await context.app.inject({
      method: 'GET',
      url: '/api/auth/google/config',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        enabled: true,
        clientId: 'auth-client.apps.googleusercontent.com',
      },
    });
    await context.close();
  });

  it('logs in with valid credentials and returns a safe token response', async () => {
    const context = await buildLoginContext();
    const response = await postLogin(context);
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        accessToken: expect.any(String),
        expiresAt: expect.any(String),
        user: {
          userId: 'manager-1',
          name: 'Manager One',
          status: 'active',
        },
        tenant: {
          tenantId: 'tenant_1',
        },
        companies: [{ companyId: 'company-1' }],
        permissions: expect.arrayContaining(['user:read:self', 'company:read', 'ai:memory:read']),
        effectiveRole: 'manager',
      },
    });
    expect(serialized).not.toContain(loginPassword);
    expect(body.data).not.toHaveProperty('refreshToken');
    expect(response.headers['set-cookie']).toContain('dz23_rt=');
    expect(response.headers['set-cookie']).toContain('HttpOnly');
    expect(response.headers['set-cookie']).toContain('SameSite=Strict');
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('refreshTokenHash');
    expect(serialized).not.toContain('dz23_rt_');
    const sessions = await context.sessions.listActiveSessionsByUser('manager-1');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.metadata).toMatchObject({
      deviceName: 'Computador · Chrome · Windows',
      ipHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
      userAgentHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(JSON.stringify(sessions[0]?.metadata)).not.toContain('Mozilla/5.0');
    expect(context.attempts.list().map((attempt) => attempt.reason)).toContain('LOGIN_SUCCESS');
    await expect(context.audit.listByUser('manager-1')).resolves.toEqual([
      expect.objectContaining({ action: 'session_created', status: 'success' }),
    ]);

    await context.close();
  });

  it('rejects invalid passwords and records the attempt without leaking secrets', async () => {
    const context = await buildLoginContext();
    const response = await postLogin(context, 'test-wrong-passphrase');
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'LOGIN_PASSWORD_INVALID',
    });
    expect(context.attempts.list().map((attempt) => attempt.reason)).toContain('LOGIN_PASSWORD_INVALID');
    expect(serialized).not.toContain('test-wrong-passphrase');
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('accessToken');
    expect(serialized).not.toContain('refreshToken');

    await context.close();
  });

  it('rejects missing users', async () => {
    const context = await buildTestApp({}, {
      usersFallbackData: { users: [] },
      membershipFallbackData: membershipData(),
      credentialRepository: await credentialRepository(),
      authAttemptRepository: new InMemoryAuthAttemptRepository(),
    });
    const response = await context.app.inject({
      method: 'POST',
      url: endpoint,
      payload: {
        email: 'missing@dz23.com.br',
        password: loginPassword,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      code: 'LOGIN_PASSWORD_INVALID',
      message: 'Invalid login credentials.',
    });

    await context.close();
  });

  it('rejects blocked and suspended users', async () => {
    for (const status of ['blocked', 'suspended'] as const) {
      const context = await buildLoginContext({ userStatus: status });
      const response = await postLogin(context);

      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({
        code: 'LOGIN_PASSWORD_INVALID',
        message: 'Invalid login credentials.',
      });

      await context.close();
    }
  });

  it('rejects missing credentials', async () => {
    const context = await buildLoginContext({ credentialMissing: true });
    const response = await postLogin(context);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      code: 'LOGIN_PASSWORD_INVALID',
      message: 'Invalid login credentials.',
    });

    await context.close();
  });

  it('rejects missing membership after credentials pass', async () => {
    const context = await buildLoginContext({ membershipMissing: true });
    const response = await postLogin(context);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      code: 'LOGIN_PASSWORD_INVALID',
      message: 'Invalid login credentials.',
    });

    await context.close();
  });

  it('logs in with valid credentials and a single tenant membership when tenant scope is omitted', async () => {
    const context = await buildLoginContext();
    const response = await context.app.inject({
      method: 'POST',
      url: endpoint,
      payload: {
        email: 'MANAGER-1@DZ23.COM.BR',
        password: loginPassword,
      },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        tenant: {
          tenantId: 'tenant_1',
        },
        companies: [{ companyId: 'company-1' }],
        effectiveRole: 'manager',
      },
    });
    expect(serialized).not.toContain(loginPassword);
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('refreshTokenHash');
    await expect(context.sessions.listActiveSessionsByUser('manager-1')).resolves.toHaveLength(1);

    await context.close();
  });

  it('issues actor-safe tokens when membership roles include company owner', async () => {
    const context = await buildLoginContext({
      membershipFallbackData: {
        tenantMemberships: [{
          actorId: 'manager-1',
          tenantId: 'tenant_1',
          role: 'tenant_owner',
          status: 'active',
        }],
        companyMemberships: [{
          actorId: 'manager-1',
          tenantId: 'tenant_1',
          companyId: 'company-1',
          role: 'company_owner',
          status: 'active',
        }],
      },
    });
    const loginResponse = await context.app.inject({
      method: 'POST',
      url: endpoint,
      payload: {
        email: 'MANAGER-1@DZ23.COM.BR',
        password: loginPassword,
      },
    });
    const loginBody = loginResponse.json();

    expect(loginResponse.statusCode).toBe(200);
    expect(loginBody).toMatchObject({
      success: true,
      data: {
        effectiveRole: 'tenant_owner',
        sessionId: expect.any(String),
      },
    });

    const meResponse = await context.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: {
        authorization: `Bearer ${loginBody.data.accessToken}`,
      },
    });

    expect(meResponse.statusCode).toBe(200);
    expect(meResponse.json()).toMatchObject({
      success: true,
      data: {
        user: {
          userId: 'manager-1',
        },
        tenant: {
          tenantId: 'tenant_1',
        },
      },
    });

    await context.close();
  });

  it('blocks brute force through auth attempts', async () => {
    const attempts = new InMemoryAuthAttemptRepository();
    for (let index = 0; index < 5; index += 1) {
      await attempts.recordAttempt({
        email: 'manager-1@dz23.com.br',
        status: 'failed',
        reason: 'LOGIN_PASSWORD_INVALID',
        passwordProvided: true,
      });
    }
    const context = await buildLoginContext({ attempts });
    const response = await postLogin(context);

    expect(response.statusCode).toBe(429);
    expect(response.json()).toMatchObject({
      code: 'LOGIN_BRUTE_FORCE_BLOCKED',
    });

    await context.close();
  });

  it('does not leak password, hash, token or headers in login errors', async () => {
    const context = await buildLoginContext();
    const response = await context.app.inject({
      method: 'POST',
      url: endpoint,
      headers: {
        authorization: 'Bearer malformed-token-value',
        cookie: 'session=test-cookie-secret',
      },
      payload: {
        email: 'manager-1@dz23.com.br',
        password: 'test-wrong-passphrase',
      },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(401);
    expect(serialized).not.toContain('test-wrong-passphrase');
    expect(serialized).not.toContain('malformed-token-value');
    expect(serialized).not.toContain('test-cookie-secret');
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('accessToken');
    expect(serialized).not.toContain('refreshToken');

    await context.close();
  });
});
