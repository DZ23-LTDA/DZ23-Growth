import { describe, expect, it, vi } from 'vitest';

import { AccountFlowRepositoryFactory } from '../api/src/auth/account-flows/account-flow.factory.js';
import { AccountFlowService } from '../api/src/auth/account-flows/account-flow.service.js';
import {
  AuthAttemptRepositoryFactory,
  AuthAttemptsService,
  AuthAttemptsUnavailableError,
  AuthenticateUserUseCase,
  DrizzleAuthAttemptRepository,
  hashAuthAttemptValue,
  InMemoryAuthAttemptRepository,
} from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  MembershipRepositoryFactory,
  MembershipService,
} from '../api/src/membership/index.js';
import {
  InMemoryUserRepository,
  UsersService,
} from '../api/src/users/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { noSecondFactor } from './helpers/second-factor.js';

import type {
  AuthAttemptPersistenceClient,
  AuthAttemptPersistenceRecordInput,
  AuthAttemptPersistenceRow,
  AuthProvider,
} from '../api/src/auth/index.js';
import type { DatabaseHealthStatus, DatabaseService as DatabaseServiceType } from '../api/src/database/index.js';
import type {
  CompanyMembership,
  InMemoryMembershipRepositoryData,
  TenantMembership,
} from '../api/src/membership/index.js';
import type { User } from '../api/src/users/index.js';

const now = new Date('2026-07-02T00:00:00.000Z');

class FakeAuthAttemptPersistenceClient implements AuthAttemptPersistenceClient {
  readonly rows: AuthAttemptPersistenceRow[] = [];

  constructor(private readonly fail = false) {}

  async insertAttempt(input: AuthAttemptPersistenceRecordInput): Promise<AuthAttemptPersistenceRow> {
    this.throwIfFailed();

    const row: AuthAttemptPersistenceRow = {
      id: `attempt-${this.rows.length + 1}`,
      emailHash: input.emailHash,
      tenantId: input.tenantId,
      userId: input.userId,
      ipHash: input.ipHash,
      userAgentHash: input.userAgentHash,
      status: input.status,
      reasonCode: input.reasonCode,
      createdAt: input.createdAt ?? new Date(),
    };
    this.rows.push(row);

    return row;
  }

  async countRecentFailures(input: { emailHash: string; since: Date }): Promise<number> {
    this.throwIfFailed();

    return this.rows.filter((row) => (
      row.emailHash === input.emailHash
      && (row.status === 'failed' || row.status === 'denied')
      && row.createdAt >= input.since
    )).length;
  }

  async markSuccess(input: { emailHash: string; createdAt?: Date }): Promise<void> {
    await this.insertAttempt({
      emailHash: input.emailHash,
      status: 'success',
      reasonCode: 'LOGIN_SUCCESS',
      createdAt: input.createdAt ?? now,
    });
  }

  private throwIfFailed(): void {
    if (this.fail) {
      throw new Error('database unavailable for user@dz23.com.br 203.0.113.10 bearer-token password');
    }
  }
}

function fakeDatabase(status: DatabaseHealthStatus['status']): DatabaseServiceType {
  return {
    health: vi.fn(async () => ({
      status,
      uptime: 1,
      latencyMs: status === 'connected' ? 1 : null,
      checkedAt: new Date().toISOString(),
      pool: {
        configuredMin: 0,
        configuredMax: 1,
        poolSize: 0,
        activeConnections: 0,
        idleConnections: 0,
        waitingConnections: 0,
      },
    })),
    getClient: vi.fn(),
  } as unknown as DatabaseServiceType;
}

function factory(
  status: DatabaseHealthStatus['status'],
  env: NodeJS.ProcessEnv = {},
  persistenceClient: AuthAttemptPersistenceClient = new FakeAuthAttemptPersistenceClient(),
): AuthAttemptRepositoryFactory {
  return new AuthAttemptRepositoryFactory(
    ConfigService.fromEnv(validEnv(env)),
    fakeDatabase(status),
    { persistenceClient },
  );
}

function user(): User {
  return {
    id: 'user-1',
    email: 'user@dz23.com.br',
    status: 'active',
    profile: { displayName: 'User One' },
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

function membershipData(): InMemoryMembershipRepositoryData {
  const tenantMemberships: TenantMembership[] = [{
    actorId: 'user-1',
    tenantId: 'tenant_1',
    role: 'manager',
    status: 'active',
  }];
  const companyMemberships: CompanyMembership[] = [{
    actorId: 'user-1',
    tenantId: 'tenant_1',
    companyId: 'company-1',
    role: 'manager',
    status: 'active',
  }];

  return { tenantMemberships, companyMemberships };
}

function authProvider(): AuthProvider {
  return {
    async resolveTenantId() {
      return 'tenant_1';
    },
  };
}

function loginUseCase(attempts: AuthAttemptsService): AuthenticateUserUseCase {
  const config = ConfigService.fromEnv(validEnv());
  const database = new DatabaseService(config);
  const users = new UsersService(new InMemoryUserRepository({ users: [user()] }));
  const membership = new MembershipService(new MembershipRepositoryFactory(config, database, {
    fallbackData: membershipData(),
  }));

  return new AuthenticateUserUseCase({
    secondFactor: noSecondFactor,
    users,
    membership,
    attempts,
    authProvider: authProvider(),
  });
}

describe('Auth attempt persistence', () => {
  it('hashes normalized values with SHA-256', () => {
    const hash = hashAuthAttemptValue('  USER@DZ23.COM.BR  ');

    expect(hash).toHaveLength(64);
    expect(hash).toBe(hashAuthAttemptValue('user@dz23.com.br'));
    expect(hash).not.toContain('user@dz23.com.br');
  });

  it('records attempts with hashes only in persistence', async () => {
    const client = new FakeAuthAttemptPersistenceClient();
    const repository = new DrizzleAuthAttemptRepository(client);
    const attempt = await repository.recordAttempt({
      email: 'USER@DZ23.COM.BR',
      status: 'failed',
      reason: 'LOGIN_USER_NOT_FOUND',
      passwordProvided: true,
      tenantId: 'tenant_1',
      userId: 'user-1',
      ip: '203.0.113.10',
      userAgent: 'Mozilla Test Agent',
    });
    const stored = JSON.stringify(client.rows);

    expect(attempt.email).toBe('user@dz23.com.br');
    expect(client.rows[0]).toMatchObject({
      emailHash: hashAuthAttemptValue('user@dz23.com.br'),
      tenantId: 'tenant_1',
      userId: 'user-1',
      ipHash: hashAuthAttemptValue('203.0.113.10'),
      userAgentHash: hashAuthAttemptValue('Mozilla Test Agent'),
      status: 'failed',
      reasonCode: 'LOGIN_USER_NOT_FOUND',
    });
    expect(stored).not.toContain('USER@DZ23.COM.BR');
    expect(stored).not.toContain('203.0.113.10');
    expect(stored).not.toContain('Mozilla Test Agent');
  });

  it('counts recent failures and marks success through repository fake', async () => {
    const client = new FakeAuthAttemptPersistenceClient();
    const repository = new DrizzleAuthAttemptRepository(client);

    for (let index = 0; index < 3; index += 1) {
      await repository.recordAttempt({
        email: 'user@dz23.com.br',
        status: 'failed',
        reason: 'LOGIN_USER_NOT_FOUND',
        passwordProvided: true,
      });
    }
    await repository.markSuccess({ email: 'user@dz23.com.br' });

    await expect(repository.countRecentFailures({
      email: 'user@dz23.com.br',
      since: new Date('2026-07-01T00:00:00.000Z'),
    })).resolves.toBe(3);
    expect(client.rows.at(-1)).toMatchObject({
      status: 'success',
      reasonCode: 'LOGIN_SUCCESS',
    });
  });

  it('does not count requested login audit rows as brute force failures', async () => {
    const client = new FakeAuthAttemptPersistenceClient();
    const repository = new DrizzleAuthAttemptRepository(client);

    for (let index = 0; index < 8; index += 1) {
      await repository.recordAttempt({
        email: 'user@dz23.com.br',
        status: 'requested',
        reason: 'LOGIN_REQUESTED',
        passwordProvided: true,
      });
    }
    await repository.markSuccess({ email: 'user@dz23.com.br' });

    await expect(repository.countRecentFailures({
      email: 'user@dz23.com.br',
      since: new Date('2026-07-01T00:00:00.000Z'),
    })).resolves.toBe(0);
  });

  it('factory uses Drizzle repository when database is connected', async () => {
    const result = await factory('connected').create();

    expect(result.repository).toBeInstanceOf(DrizzleAuthAttemptRepository);
    expect(result.health).toMatchObject({
      status: 'connected',
      repository: 'drizzle',
      databaseStatus: 'connected',
    });
  });

  it('factory uses in-memory fallback when database is disconnected in development/test', async () => {
    const testFactory = factory('disconnected', { NODE_ENV: 'test' });
    const devFactory = factory('disconnected', { NODE_ENV: 'development' });

    await expect(testFactory.create()).resolves.toMatchObject({
      repository: expect.any(InMemoryAuthAttemptRepository),
      health: {
        status: 'fallback',
        repository: 'in-memory',
        databaseStatus: 'disconnected',
      },
    });
    await expect(devFactory.health()).resolves.toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
    });
  });

  it('factory forbids silent in-memory fallback in production', async () => {
    const result = await factory('disconnected', { NODE_ENV: 'production' }).create();

    expect(result.health).toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      databaseStatus: 'disconnected',
      error: 'AUTH_ATTEMPTS_UNAVAILABLE',
    });
    await expect(result.repository.countRecentFailures({
      email: 'user@dz23.com.br',
      since: now,
    })).rejects.toBeInstanceOf(AuthAttemptsUnavailableError);
  });

  it('banco fora na primeira chamada não fica guardado: com ele de volta, a seguinte funciona', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' }));
    const database = fakeDatabase('connected');
    const up = await database.health();
    const attempts = new AuthAttemptsService(new AuthAttemptRepositoryFactory(config, database, { persistenceClient: new FakeAuthAttemptPersistenceClient() }));
    const flows = new AccountFlowService(new AccountFlowRepositoryFactory(config, database));
    const recent = () => attempts.countRecentFailures({ email: 'user@dz23.com.br', since: now });
    vi.mocked(database.health).mockResolvedValue({ ...up, status: 'disconnected' });
    await expect(recent()).rejects.toBeInstanceOf(AuthAttemptsUnavailableError);
    const before = await flows.repository();
    vi.mocked(database.health).mockResolvedValue(up);
    await expect(recent()).resolves.toBe(0);
    const after = await flows.repository();
    expect(after).not.toBe(before);
    // Conectado, a leitura fica guardada: não pergunta ao banco a cada chamada.
    vi.mocked(database.health).mockClear();
    await recent();
    expect(await flows.repository()).toBe(after);
    expect(database.health).not.toHaveBeenCalled();
  });

  it('service health, record, count, mark success and shutdown are lifecycle-safe', async () => {
    const attempts = new AuthAttemptsService(factory('disconnected', { NODE_ENV: 'test' }));

    await attempts.recordAttempt({
      email: 'user@dz23.com.br',
      status: 'failed',
      reason: 'LOGIN_USER_NOT_FOUND',
      passwordProvided: true,
    });
    await expect(attempts.countRecentFailures({
      email: 'user@dz23.com.br',
      since: new Date('2026-07-01T00:00:00.000Z'),
    })).resolves.toBe(1);
    await expect(attempts.markSuccess({ email: 'user@dz23.com.br' })).resolves.toBeUndefined();
    await expect(attempts.health()).resolves.toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });
    await expect(attempts.shutdown()).resolves.toBeUndefined();
  });

  it('readiness includes authAttempts with disconnected-safe fallback', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.authAttempts).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });

    await context.close();
  });

  it('AuthenticateUserUseCase records attempts through AuthAttemptsService', async () => {
    const client = new FakeAuthAttemptPersistenceClient();
    const attempts = new AuthAttemptsService(factory('connected', {}, client));
    const result = await loginUseCase(attempts).execute({
      email: 'user@dz23.com.br',
      password: 'placeholder-password',
    });

    expect(result).toMatchObject({ success: true });
    expect(client.rows.map((row) => row.status)).toEqual(['requested', 'success']);
    expect(JSON.stringify(client.rows)).not.toContain('placeholder-password');
  });

  it('brute force policy uses persistible recent failures', async () => {
    const client = new FakeAuthAttemptPersistenceClient();
    const attempts = new AuthAttemptsService(factory('connected', {}, client));

    for (let index = 0; index < 5; index += 1) {
      await attempts.recordAttempt({
        email: 'user@dz23.com.br',
        status: 'failed',
        reason: 'LOGIN_USER_NOT_FOUND',
        passwordProvided: true,
      });
    }

    const result = await loginUseCase(attempts).execute({
      email: 'user@dz23.com.br',
      password: 'placeholder-password',
    });

    expect(result).toMatchObject({
      success: false,
      code: 'LOGIN_BRUTE_FORCE_BLOCKED',
    });
  });

  it('normalizes persistence failures without leaking sensitive data', async () => {
    const attempts = new AuthAttemptsService(factory(
      'connected',
      { NODE_ENV: 'test' },
      new FakeAuthAttemptPersistenceClient(true),
    ));

    await expect(attempts.recordAttempt({
      email: 'user@dz23.com.br',
      status: 'failed',
      reason: 'LOGIN_USER_NOT_FOUND',
      passwordProvided: true,
      ip: '203.0.113.10',
      userAgent: 'Bearer token agent',
    })).rejects.toMatchObject({
      code: 'AUTH_ATTEMPTS_UNAVAILABLE',
    });

    await expect(attempts.recordAttempt({
      email: 'user@dz23.com.br',
      status: 'failed',
      reason: 'LOGIN_USER_NOT_FOUND',
      passwordProvided: true,
      ip: '203.0.113.10',
      userAgent: 'Bearer token agent',
    })).rejects.not.toThrow(/user@dz23\.com\.br|203\.0\.113\.10|Bearer token agent|password/u);
  });
});
