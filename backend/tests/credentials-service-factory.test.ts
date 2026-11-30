import { describe, expect, it, vi } from 'vitest';

import {
  Argon2PasswordVerifier,
  CredentialRepositoryFactory,
  CredentialsService,
  CredentialsUnavailableError,
  DrizzleCredentialRepository,
  InMemoryCredentialRepository,
} from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type {
  CredentialPersistenceClient,
  CredentialPersistenceRow,
  PasswordHash,
} from '../api/src/auth/index.js';
import type { DatabaseHealthStatus, DatabaseService } from '../api/src/database/index.js';

const date = new Date('2026-07-02T00:00:00.000Z');
const rawPassword = 'Correct-Horse-2026!';

function fakeDatabase(status: DatabaseHealthStatus['status']): DatabaseService {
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
  } as unknown as DatabaseService;
}

class FakeCredentialPersistenceClient implements CredentialPersistenceClient {
  private readonly rows = new Map<string, CredentialPersistenceRow>();

  constructor(private readonly fail = false) {}

  async findByUserId(userId: string): Promise<CredentialPersistenceRow | undefined> {
    this.throwIfFailed();

    return this.rows.get(userId);
  }

  async upsertPasswordHash(input: Parameters<CredentialPersistenceClient['upsertPasswordHash']>[0]): Promise<CredentialPersistenceRow> {
    this.throwIfFailed();

    const existing = this.rows.get(input.userId);
    const row: CredentialPersistenceRow = {
      id: existing?.id ?? `credential-${input.userId}`,
      userId: input.userId,
      passwordHash: input.passwordHash,
      passwordAlgorithm: input.passwordAlgorithm,
      passwordVersion: input.passwordVersion,
      status: input.status ?? 'active',
      createdAt: existing?.createdAt ?? date,
      updatedAt: date,
      rotatedAt: existing?.rotatedAt,
      lastVerifiedAt: existing?.lastVerifiedAt,
    };
    this.rows.set(input.userId, row);

    return row;
  }

  async markVerified(input: Parameters<CredentialPersistenceClient['markVerified']>[0]): Promise<CredentialPersistenceRow | undefined> {
    this.throwIfFailed();

    const existing = this.rows.get(input.userId);
    if (!existing) {
      return undefined;
    }

    const row: CredentialPersistenceRow = {
      ...existing,
      lastVerifiedAt: input.verifiedAt ?? date,
      updatedAt: date,
    };
    this.rows.set(input.userId, row);

    return row;
  }

  async rotatePasswordHash(input: Parameters<CredentialPersistenceClient['rotatePasswordHash']>[0]): Promise<CredentialPersistenceRow> {
    this.throwIfFailed();

    const existing = this.rows.get(input.userId);
    const row: CredentialPersistenceRow = {
      id: existing?.id ?? `credential-${input.userId}`,
      userId: input.userId,
      passwordHash: input.passwordHash,
      passwordAlgorithm: input.passwordAlgorithm,
      passwordVersion: input.passwordVersion,
      status: 'active',
      createdAt: existing?.createdAt ?? date,
      updatedAt: date,
      rotatedAt: input.rotatedAt ?? date,
      lastVerifiedAt: null,
    };
    this.rows.set(input.userId, row);

    return row;
  }

  private throwIfFailed(): void {
    if (this.fail) {
      throw new Error('database unavailable with password_hash secret');
    }
  }
}

function verifier(): Argon2PasswordVerifier {
  return new Argon2PasswordVerifier({
    memoryCost: 4096,
    timeCost: 1,
    parallelism: 1,
  });
}

function factory(
  status: DatabaseHealthStatus['status'],
  env: NodeJS.ProcessEnv = {},
  persistenceClient: CredentialPersistenceClient = new FakeCredentialPersistenceClient(),
): CredentialRepositoryFactory {
  return new CredentialRepositoryFactory(
    ConfigService.fromEnv(validEnv(env)),
    fakeDatabase(status),
    { persistenceClient },
  );
}

describe('Credentials service, factory and readiness', () => {
  it('factory uses Drizzle repository when database is connected', async () => {
    const result = await factory('connected').create();

    expect(result.repository).toBeInstanceOf(DrizzleCredentialRepository);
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
      repository: expect.any(InMemoryCredentialRepository),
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
      error: 'CREDENTIALS_UNAVAILABLE',
    });
    await expect(result.repository.getByUserId('user-1')).rejects.toBeInstanceOf(CredentialsUnavailableError);
  });

  it('service supports get, save, mark verified and rotate through factory-backed fallback', async () => {
    const passwordVerifier = verifier();
    const firstHash = await passwordVerifier.hashPassword(rawPassword);
    const secondHash = await passwordVerifier.hashPassword('Another-Horse-2026!');
    const credentials = new CredentialsService(factory('disconnected', { NODE_ENV: 'test' }));

    await credentials.savePasswordHash({
      userId: 'user-1',
      passwordHash: firstHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
    });
    await expect(credentials.getByUserId('user-1')).resolves.toMatchObject({
      userId: 'user-1',
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
    });

    await credentials.markVerified({
      userId: 'user-1',
      verifiedAt: new Date('2026-07-02T01:00:00.000Z'),
    });
    await expect(credentials.getByUserId('user-1')).resolves.toMatchObject({
      lastVerifiedAt: '2026-07-02T01:00:00.000Z',
    });

    await credentials.rotatePasswordHash({
      userId: 'user-1',
      passwordHash: secondHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 2,
      rotatedAt: new Date('2026-07-02T02:00:00.000Z'),
    });
    await expect(credentials.getByUserId('user-1')).resolves.toMatchObject({
      passwordVersion: 2,
      rotatedAt: '2026-07-02T02:00:00.000Z',
    });
  });

  it('service health and shutdown are lifecycle-safe', async () => {
    const credentials = new CredentialsService(factory('disconnected', { NODE_ENV: 'test' }));

    await expect(credentials.health()).resolves.toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });
    await expect(credentials.shutdown()).resolves.toBeUndefined();
  });

  it('readiness includes credentials with disconnected-safe fallback', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.credentials).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });

    await context.close();
  });

  it('unavailable errors do not leak hashes or passwords', async () => {
    const secretHash = '$argon2id$password_hash_secret' as PasswordHash;
    const credentials = new CredentialsService(factory(
      'connected',
      { NODE_ENV: 'test' },
      new FakeCredentialPersistenceClient(true),
    ));

    await expect(credentials.savePasswordHash({
      userId: 'user-1',
      passwordHash: secretHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
    })).rejects.toMatchObject({
      code: 'CREDENTIALS_UNAVAILABLE',
    });

    const result = await credentials.verifyPassword({
      userId: 'user-1',
      password: 'do-not-leak-this-password',
      passwordVerifier: verifier(),
    });
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain(secretHash);
    expect(serialized).not.toContain('do-not-leak-this-password');
    expect(serialized).not.toContain('password_hash_secret');
  });
});
