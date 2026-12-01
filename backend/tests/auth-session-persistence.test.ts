import { describe, expect, it, vi } from 'vitest';

import {
  AuthAttemptsService,
  AuthAttemptRepositoryFactory,
  AuthenticateUserUseCase,
  DrizzleSessionRepository,
  InMemorySessionRepository,
  JwtTokenIssuer,
  SessionPolicy,
  SessionRepositoryFactory,
  SessionsService,
  SessionsUnavailableError,
  hashAuthAttemptValue,
  hashSessionToken,
} from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  MembershipRepositoryFactory,
  MembershipService,
} from '../api/src/membership/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import {
  InMemoryUserRepository,
  UsersService,
} from '../api/src/users/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { noSecondFactor } from './helpers/second-factor.js';

import type {
  AuthProvider,
  CreateSessionInput,
  SessionPersistenceClient,
  SessionPersistenceRow,
} from '../api/src/auth/index.js';
import type { DatabaseHealthStatus, DatabaseService as DatabaseServiceType } from '../api/src/database/index.js';
import type {
  CompanyMembership,
  InMemoryMembershipRepositoryData,
  TenantMembership,
} from '../api/src/membership/index.js';
import type { User } from '../api/src/users/index.js';

const now = new Date('2026-07-02T00:00:00.000Z');

class FakeSessionPersistenceClient implements SessionPersistenceClient {
  readonly rows = new Map<string, SessionPersistenceRow>();

  constructor(private readonly fail = false) {}

  // F1-FIX3 item 5: a troca atômica é coberta em session-switch-company(.integration).test.ts.
  async switchSession(): Promise<never> {
    throw new Error('switchSession não é usado neste teste.');
  }

  async insertSession(input: CreateSessionInput): Promise<SessionPersistenceRow> {
    this.throwIfFailed();

    const row: SessionPersistenceRow = {
      id: `session-${this.rows.size + 1}`,
      userId: input.userId,
      tenantId: input.tenantId,
      companyId: input.companyIds[0] ?? null,
      allowedBusinessUnitIds: input.allowedBusinessUnitIds ?? [],
      role: input.role,
      status: 'active',
      refreshTokenHash: null,
      previousRefreshTokenHash: null,
      refreshTokenVersion: input.refreshTokenVersion ?? 1,
      deviceLabel: input.metadata?.deviceName ?? input.metadata?.deviceId ?? null,
      ipHash: input.metadata?.ipHash ?? null,
      userAgentHash: input.metadata?.userAgentHash ?? null,
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(input.expiresAt),
      revokedAt: null,
      lastUsedAt: null,
      rotatedAt: null,
    };
    this.rows.set(row.id, row);

    return row;
  }

  async findSessionById(sessionId: string): Promise<SessionPersistenceRow | undefined> {
    this.throwIfFailed();

    return this.rows.get(sessionId);
  }

  async findRefreshTokenHash(sessionId: string): Promise<string | undefined> {
    this.throwIfFailed();

    return this.rows.get(sessionId)?.refreshTokenHash ?? undefined;
  }

  async findPreviousRefreshTokenHash(sessionId: string): Promise<string | undefined> {
    this.throwIfFailed();

    return this.rows.get(sessionId)?.previousRefreshTokenHash ?? undefined;
  }

  async revokeSession(input: Parameters<SessionPersistenceClient['revokeSession']>[0]): Promise<SessionPersistenceRow | undefined> {
    this.throwIfFailed();

    const existing = this.rows.get(input.sessionId);
    if (!existing) {
      return undefined;
    }

    const row: SessionPersistenceRow = {
      ...existing,
      status: 'revoked',
      revokedAt: input.revokedAt ? new Date(input.revokedAt) : now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);

    return row;
  }

  async updateSessionMetadata(input: Parameters<SessionPersistenceClient['updateSessionMetadata']>[0]): Promise<SessionPersistenceRow | undefined> {
    this.throwIfFailed();

    const existing = this.rows.get(input.sessionId);
    if (!existing) {
      return undefined;
    }

    const row: SessionPersistenceRow = {
      ...existing,
      deviceLabel: input.metadata.deviceName ?? input.metadata.deviceId ?? null,
      ipHash: input.metadata.ipHash ?? null,
      userAgentHash: input.metadata.userAgentHash ?? null,
      updatedAt: input.updatedAt ? new Date(input.updatedAt) : now,
    };
    this.rows.set(row.id, row);

    return row;
  }

  async markRefreshRotated(input: Parameters<SessionPersistenceClient['markRefreshRotated']>[0]): Promise<SessionPersistenceRow | undefined> {
    this.throwIfFailed();

    const existing = this.rows.get(input.sessionId);
    if (!existing) {
      return undefined;
    }

    const row: SessionPersistenceRow = {
      ...existing,
      previousRefreshTokenHash: input.refreshTokenHash
        ? existing.refreshTokenHash
        : existing.previousRefreshTokenHash,
      refreshTokenHash: input.refreshTokenHash ?? existing.refreshTokenHash,
      refreshTokenVersion: input.refreshTokenVersion ?? existing.refreshTokenVersion + 1,
      rotatedAt: input.rotatedAt ? new Date(input.rotatedAt) : now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);

    return row;
  }

  async listActiveSessionsByUser(userId: string, tenantId?: string): Promise<SessionPersistenceRow[]> {
    this.throwIfFailed();

    return [...this.rows.values()].filter((row) => (
      row.userId === userId
      && row.status === 'active'
      && (!tenantId || row.tenantId === tenantId)
    ));
  }

  private throwIfFailed(): void {
    if (this.fail) {
      throw new Error('session database failed with refresh-token-secret hash-secret');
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
  persistenceClient: SessionPersistenceClient = new FakeSessionPersistenceClient(),
): SessionRepositoryFactory {
  return new SessionRepositoryFactory(
    ConfigService.fromEnv(validEnv(env)),
    fakeDatabase(status),
    { persistenceClient },
  );
}

function sessionInput(): CreateSessionInput {
  const policy = new SessionPolicy();

  return {
    userId: 'user-1',
    tenantId: 'tenant_1',
    companyIds: ['company-1'],
    allowedBusinessUnitIds: ['22222222-2222-4222-8222-222222222222'],
    role: 'manager',
    metadata: policy.sanitizeMetadata({
      deviceName: 'Front Desk',
      ip: '203.0.113.10',
      userAgent: 'Mozilla Test Agent',
    }),
    expiresAt: policy.refreshTokenExpiresAt(now).toISOString(),
  };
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

function loginUseCase(sessions: SessionsService): AuthenticateUserUseCase {
  const config = ConfigService.fromEnv(validEnv());
  const database = new DatabaseService(config);
  const users = new UsersService(new InMemoryUserRepository({ users: [user()] }));
  const membership = new MembershipService(new MembershipRepositoryFactory(config, database, {
    fallbackData: membershipData(),
  }));
  const attempts = new AuthAttemptsService(new AuthAttemptRepositoryFactory(config, database));

  return new AuthenticateUserUseCase({
    secondFactor: noSecondFactor,
    users,
    membership,
    attempts,
    authProvider: authProvider(),
    sessionRepository: sessions,
    tokenIssuer: new JwtTokenIssuer(createJwtAuthConfig(config)),
  });
}

describe('Auth session persistence', () => {
  it('creates and gets a session through Drizzle repository fake', async () => {
    const repository = new DrizzleSessionRepository(new FakeSessionPersistenceClient());
    const session = await repository.createSession(sessionInput());

    expect(session).toMatchObject({
      userId: 'user-1',
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      allowedBusinessUnitIds: ['22222222-2222-4222-8222-222222222222'],
      role: 'manager',
      status: 'active',
      refreshTokenVersion: 1,
    });
    await expect(repository.getSessionById(session.id)).resolves.toMatchObject({
      id: session.id,
      metadata: {
        ipHash: hashAuthAttemptValue('203.0.113.10'),
        userAgentHash: hashAuthAttemptValue('Mozilla Test Agent'),
      },
    });
  });

  it('revokes, rotates and lists active sessions', async () => {
    const client = new FakeSessionPersistenceClient();
    const repository = new DrizzleSessionRepository(client);
    const session = await repository.createSession(sessionInput());
    const refreshToken = 'refresh-token-secret';
    const refreshTokenHash = hashAuthAttemptValue(refreshToken);

    await expect(repository.listActiveSessionsByUser('user-1')).resolves.toHaveLength(1);
    await expect(repository.markRefreshRotated({
      sessionId: session.id,
      refreshTokenHash,
      refreshTokenVersion: 2,
      rotatedAt: '2026-07-02T01:00:00.000Z',
    })).resolves.toMatchObject({
      refreshTokenVersion: 2,
      refreshRotatedAt: '2026-07-02T01:00:00.000Z',
    });
    expect(JSON.stringify(await repository.getSessionById(session.id))).not.toContain(refreshTokenHash);
    expect(JSON.stringify(await repository.getSessionById(session.id))).not.toContain(refreshToken);

    await expect(repository.revokeSession({
      sessionId: session.id,
      revokedAt: '2026-07-02T02:00:00.000Z',
    })).resolves.toMatchObject({
      status: 'revoked',
      revokedAt: '2026-07-02T02:00:00.000Z',
    });
    await expect(repository.listActiveSessionsByUser('user-1')).resolves.toHaveLength(0);
  });

  it('factory uses Drizzle repository when database is connected', async () => {
    const result = await factory('connected').create();

    expect(result.repository).toBeInstanceOf(DrizzleSessionRepository);
    expect(result.health).toMatchObject({
      status: 'connected',
      repository: 'drizzle',
      databaseStatus: 'connected',
    });
  });

  it('factory uses in-memory fallback in development and test', async () => {
    const testFactory = factory('disconnected', { NODE_ENV: 'test' });
    const devFactory = factory('disconnected', { NODE_ENV: 'development' });

    await expect(testFactory.create()).resolves.toMatchObject({
      repository: expect.any(InMemorySessionRepository),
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

  it('factory blocks silent fallback in production', async () => {
    const result = await factory('disconnected', { NODE_ENV: 'production' }).create();

    expect(result.health).toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      error: 'SESSIONS_UNAVAILABLE',
    });
    await expect(result.repository.getSessionById('session-1')).rejects.toBeInstanceOf(SessionsUnavailableError);
  });

  it('SessionsService exposes lifecycle and readiness-safe health', async () => {
    const sessions = new SessionsService(factory('disconnected', { NODE_ENV: 'test' }));

    await expect(sessions.createSession(sessionInput())).resolves.toMatchObject({ status: 'active' });
    await expect(sessions.health()).resolves.toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });
    await expect(sessions.shutdown()).resolves.toBeUndefined();
  });

  it('readiness includes sessions', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.sessions).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });

    await context.close();
  });

  it('AuthenticateUserUseCase creates persistible session and stores only refresh hash internally', async () => {
    const client = new FakeSessionPersistenceClient();
    const sessions = new SessionsService(factory('connected', {}, client));
    const result = await loginUseCase(sessions).execute({
      email: 'user@dz23.com.br',
      password: 'placeholder-password',
    });
    const persistedRows = [...client.rows.values()];
    const serializedRows = JSON.stringify(persistedRows);

    expect(result).toMatchObject({
      success: true,
      session: {
        issued: true,
      },
    });
    expect(persistedRows).toHaveLength(1);
    expect(persistedRows[0]).toMatchObject({
      refreshTokenVersion: 2,
    });
    if (result.success && result.session.issued) {
      expect(persistedRows[0]?.refreshTokenHash).toBe(hashSessionToken(result.session.refreshToken));
      expect(serializedRows).not.toContain(result.session.refreshToken);
    }
  });

  it('normalizes persistence failures without leaking token or hash material', async () => {
    const sessions = new SessionsService(factory(
      'connected',
      { NODE_ENV: 'test' },
      new FakeSessionPersistenceClient(true),
    ));
    const refreshToken = 'refresh-token-secret';
    const refreshTokenHash = hashAuthAttemptValue(refreshToken);

    await expect(sessions.markRefreshRotated({
      sessionId: 'session-1',
      refreshTokenHash,
    })).rejects.toMatchObject({
      code: 'SESSIONS_UNAVAILABLE',
    });
    await expect(sessions.markRefreshRotated({
      sessionId: 'session-1',
      refreshTokenHash,
    })).rejects.not.toThrow(/refresh-token-secret|hash-secret/u);

    const repository = new DrizzleSessionRepository(new FakeSessionPersistenceClient(true));
    await expect(repository.getRefreshTokenHash('session-1')).rejects.toBeInstanceOf(SessionsUnavailableError);
  });
});
