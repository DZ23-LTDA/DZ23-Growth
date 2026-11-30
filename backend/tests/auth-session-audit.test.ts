import { describe, expect, it, vi } from 'vitest';

import {
  AuthSessionAuditRepositoryFactory,
  AuthSessionAuditService,
  AuthSessionAuditUnavailableError,
  DrizzleAuthSessionAuditRepository,
  InMemoryAuthSessionAuditRepository,
  InMemorySessionRepository,
  SessionsService,
  hashSessionToken,
} from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type {
  AuthSessionAuditPersistenceClient,
  AuthSessionAuditPersistenceRecordInput,
  AuthSessionAuditPersistenceRow,
} from '../api/src/auth/index.js';
import type { DatabaseHealthStatus, DatabaseService as DatabaseServiceType } from '../api/src/database/index.js';

const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';
const refreshToken = 'dz23_rt_initial_refresh_token';

class FakeAuthSessionAuditPersistenceClient implements AuthSessionAuditPersistenceClient {
  readonly rows: AuthSessionAuditPersistenceRow[] = [];

  constructor(private readonly fail = false) {}

  async insertEvent(input: AuthSessionAuditPersistenceRecordInput): Promise<AuthSessionAuditPersistenceRow> {
    this.throwIfFailed();

    const row: AuthSessionAuditPersistenceRow = {
      id: `audit-${this.rows.length + 1}`,
      userId: input.userId ?? null,
      tenantId: input.tenantId ?? null,
      companyId: input.companyId ?? null,
      sessionId: input.sessionId ?? null,
      action: input.action,
      status: input.status,
      reasonCode: input.reasonCode ?? null,
      requestId: input.requestId ?? null,
      ipHash: input.ipHash ?? null,
      userAgentHash: input.userAgentHash ?? null,
      createdAt: input.createdAt ?? new Date('2026-07-02T00:00:00.000Z'),
    };
    this.rows.push(row);

    return row;
  }

  async listBySession(sessionId: string): Promise<AuthSessionAuditPersistenceRow[]> {
    this.throwIfFailed();

    return this.rows.filter((row) => row.sessionId === sessionId);
  }

  async listByUser(userId: string): Promise<AuthSessionAuditPersistenceRow[]> {
    this.throwIfFailed();

    return this.rows.filter((row) => row.userId === userId);
  }

  async listByTenant(tenantId: string): Promise<AuthSessionAuditPersistenceRow[]> {
    this.throwIfFailed();

    return this.rows.filter((row) => row.tenantId === tenantId);
  }

  private throwIfFailed(): void {
    if (this.fail) {
      throw new Error('audit failed with dz23_rt_secret_refresh_token and hash-secret');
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
  persistenceClient: AuthSessionAuditPersistenceClient = new FakeAuthSessionAuditPersistenceClient(),
): AuthSessionAuditRepositoryFactory {
  return new AuthSessionAuditRepositoryFactory(
    ConfigService.fromEnv(validEnv(env)),
    fakeDatabase(status),
    { persistenceClient },
  );
}

async function createRefreshableSession(sessions: SessionsService) {
  const session = await sessions.createSession({
    userId: 'user-1',
    tenantId: 'tenant_1',
    companyIds: ['company-1'],
    role: 'manager',
    metadata: {
      ipHash: hashSessionToken('127.0.0.1'),
      userAgentHash: hashSessionToken('vitest'),
    },
    expiresAt: '2099-08-01T00:00:00.000Z',
  });
  await sessions.markRefreshRotated({
    sessionId: session.id,
    refreshTokenHash: hashSessionToken(refreshToken),
    refreshTokenVersion: 2,
  });

  return session;
}

describe('Auth session audit', () => {
  it('Drizzle repository records and lists events without exposing token material', async () => {
    const client = new FakeAuthSessionAuditPersistenceClient();
    const repository = new DrizzleAuthSessionAuditRepository(client);
    const event = await repository.record({
      userId: '00000000-0000-0000-0000-000000000001',
      tenantId: 'tenant_1',
      sessionId: '00000000-0000-0000-0000-000000000010',
      action: 'refresh_rotated',
      status: 'success',
      ipHash: hashSessionToken('127.0.0.1'),
    });
    const serialized = JSON.stringify(event);

    expect(event).toMatchObject({
      action: 'refresh_rotated',
      status: 'success',
      tenantId: 'tenant_1',
    });
    await expect(repository.listBySession('00000000-0000-0000-0000-000000000010')).resolves.toHaveLength(1);
    await expect(repository.listByUser('00000000-0000-0000-0000-000000000001')).resolves.toHaveLength(1);
    await expect(repository.listByTenant('tenant_1')).resolves.toHaveLength(1);
    expect(serialized).not.toContain(refreshToken);
    expect(serialized).not.toContain(hashSessionToken(refreshToken));
  });

  it('factory uses Drizzle when database is connected and fallback only outside production', async () => {
    await expect(factory('connected').create()).resolves.toMatchObject({
      repository: expect.any(DrizzleAuthSessionAuditRepository),
      health: {
        status: 'connected',
        repository: 'drizzle',
        databaseStatus: 'connected',
      },
    });
    await expect(factory('disconnected', { NODE_ENV: 'test' }).create()).resolves.toMatchObject({
      repository: expect.any(InMemoryAuthSessionAuditRepository),
      health: {
        status: 'fallback',
        repository: 'in-memory',
        databaseStatus: 'disconnected',
      },
    });
    const production = await factory('disconnected', { NODE_ENV: 'production' }).create();

    expect(production.health).toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      error: 'AUTH_SESSION_AUDIT_UNAVAILABLE',
    });
    await expect(production.repository.record({
      action: 'refresh_failed',
      status: 'failed',
    })).rejects.toBeInstanceOf(AuthSessionAuditUnavailableError);
  });

  it('retries audit repository resolution after a transient unavailable result', async () => {
    const connectedRepository = new InMemoryAuthSessionAuditRepository();
    let calls = 0;
    const source = {
      create: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          const unavailable = await factory('disconnected', { NODE_ENV: 'production' }).create();
          return unavailable;
        }
        return {
          repository: connectedRepository,
          health: {
            status: 'connected' as const,
            repository: 'drizzle' as const,
            databaseStatus: 'connected' as const,
            checkedAt: new Date().toISOString(),
          },
        };
      }),
    };
    const service = new AuthSessionAuditService(source);

    await expect(service.record({ action: 'session_created', status: 'success' }))
      .rejects.toBeInstanceOf(AuthSessionAuditUnavailableError);
    await expect(service.record({ action: 'session_created', status: 'success' }))
      .resolves.toMatchObject({ action: 'session_created', status: 'success' });
    expect(source.create).toHaveBeenCalledTimes(2);
  });

  it('SessionsService records session and refresh audit events', async () => {
    const audit = new InMemoryAuthSessionAuditRepository();
    const sessions = new SessionsService(new InMemorySessionRepository(), audit);
    const session = await createRefreshableSession(sessions);

    await sessions.rotateRefreshToken({
      sessionId: session.id,
      refreshToken,
      newRefreshToken: 'dz23_rt_next_refresh_token',
      audit: {
        requestId: 'request-1',
        ipHash: hashSessionToken('127.0.0.1'),
        userAgentHash: hashSessionToken('vitest'),
      },
    });
    const events = await audit.listBySession(session.id);
    const serialized = JSON.stringify(events);

    expect(events.map((event) => event.action)).toEqual(expect.arrayContaining([
      'session_created',
      'refresh_requested',
      'session_validated',
      'refresh_rotated',
    ]));
    expect(events).toContainEqual(expect.objectContaining({
      action: 'refresh_requested',
      requestId: 'request-1',
      ipHash: hashSessionToken('127.0.0.1'),
    }));
    expect(serialized).not.toContain(refreshToken);
    expect(serialized).not.toContain(hashSessionToken(refreshToken));
  });

  it('records refresh reuse, session revocation and session expiration', async () => {
    const audit = new InMemoryAuthSessionAuditRepository();
    const sessions = new SessionsService(new InMemorySessionRepository(), audit);
    const session = await createRefreshableSession(sessions);

    await sessions.rotateRefreshToken({
      sessionId: session.id,
      refreshToken,
      newRefreshToken: 'dz23_rt_next_refresh_token',
    });
    await sessions.rotateRefreshToken({
      sessionId: session.id,
      refreshToken,
      newRefreshToken: 'dz23_rt_reuse_must_not_rotate',
    });
    const expired = await sessions.createSession({
      userId: 'user-1',
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      role: 'manager',
      expiresAt: '2026-07-01T00:00:00.000Z',
    });
    await sessions.validateSession(expired.id, new Date('2026-07-02T00:00:00.000Z'));
    const events = await audit.listBySession(session.id);
    const expiredEvents = await audit.listBySession(expired.id);

    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_revoked', status: 'success' }),
      expect.objectContaining({ action: 'refresh_reused', status: 'denied' }),
    ]));
    expect(expiredEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_expired', reasonCode: 'SESSION_EXPIRED' }),
    ]));
  });

  it('internal refresh endpoint writes request-scoped audit without leaking token or hash', async () => {
    const audit = new InMemoryAuthSessionAuditRepository();
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    }, {
      authSessionAuditRepository: audit,
    });
    const session = await createRefreshableSession(context.sessions);
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/auth/refresh',
      headers: {
        'x-internal-service-token': internalServiceToken,
        'user-agent': 'vitest-agent',
      },
      payload: {
        sessionId: session.id,
        refreshToken,
      },
    });
    const events = await audit.listBySession(session.id);
    const serialized = JSON.stringify(events);

    expect(response.statusCode).toBe(200);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'refresh_requested', requestId: expect.any(String) }),
      expect.objectContaining({ action: 'refresh_rotated', requestId: expect.any(String) }),
    ]));
    expect(serialized).not.toContain(refreshToken);
    expect(serialized).not.toContain(hashSessionToken(refreshToken));
    expect(serialized).not.toContain(internalServiceToken);
    await context.close();
  });

  it('internal readiness includes authSessionAudit', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/internal/ready',
      headers: { 'x-internal-service-token': internalServiceToken },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().data.authSessionAudit).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });
    await context.close();
  });

  it('normalizes persistence failures without leaking token or hash material', async () => {
    const repository = new DrizzleAuthSessionAuditRepository(new FakeAuthSessionAuditPersistenceClient(true));

    await expect(repository.record({
      action: 'refresh_failed',
      status: 'failed',
      reasonCode: 'REFRESH_TOKEN_INVALID',
    })).rejects.toMatchObject({
      code: 'AUTH_SESSION_AUDIT_UNAVAILABLE',
    });
    await expect(repository.record({
      action: 'refresh_failed',
      status: 'failed',
    })).rejects.not.toThrow(/dz23_rt_secret_refresh_token|hash-secret/u);
  });
});
