import { describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import {
  DrizzleUserRepository,
  InMemoryUserRepository,
  UserRepositoryFactory,
  UsersService,
  UsersUnavailableError,
} from '../api/src/users/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type { DatabaseHealthStatus, DatabaseService } from '../api/src/database/index.js';
import type { UserPersistenceClient, UserPersistenceRow } from '../api/src/users/index.js';

const date = new Date('2026-07-02T00:00:00.000Z');

const rows: UserPersistenceRow[] = [
  {
    id: 'user-1',
    email: 'user@dz23.com.br',
    name: 'DZ23 User',
    status: 'active',
    avatarUrl: null,
    createdAt: date,
    updatedAt: date,
  },
  {
    id: 'user-suspended',
    email: 'suspended@dz23.com.br',
    name: 'Suspended User',
    status: 'suspended',
    avatarUrl: 'https://assets.example/avatar.png',
    createdAt: date,
    updatedAt: date,
  },
];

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

function fakePersistenceClient(): UserPersistenceClient {
  return {
    async findUserById(userId) {
      return rows.find((row) => row.id === userId);
    },
    async findUserByEmail(email) {
      return rows.find((row) => row.email === email);
    },
  };
}

function service(): UsersService {
  return new UsersService(new UserRepositoryFactory(
    ConfigService.fromEnv(validEnv()),
    fakeDatabase('connected'),
    { persistenceClient: fakePersistenceClient() },
  ));
}

describe('Users service, factory and persistence', () => {
  it('factory uses Drizzle repository when database is connected', async () => {
    const factory = new UserRepositoryFactory(
      ConfigService.fromEnv(validEnv()),
      fakeDatabase('connected'),
      { persistenceClient: fakePersistenceClient() },
    );
    const result = await factory.create();

    expect(result.repository).toBeInstanceOf(DrizzleUserRepository);
    expect(result.health).toMatchObject({
      status: 'connected',
      repository: 'drizzle',
      databaseStatus: 'connected',
    });
  });

  it('factory uses in-memory fallback when database is disconnected in development/test', async () => {
    const testFactory = new UserRepositoryFactory(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'test' })),
      fakeDatabase('disconnected'),
    );
    const devFactory = new UserRepositoryFactory(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'development' })),
      fakeDatabase('disconnected'),
    );

    await expect(testFactory.create()).resolves.toMatchObject({
      repository: expect.any(InMemoryUserRepository),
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
    const factory = new UserRepositoryFactory(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' })),
      fakeDatabase('disconnected'),
    );
    const result = await factory.create();

    expect(result.health).toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      databaseStatus: 'disconnected',
      error: 'USERS_UNAVAILABLE',
    });
    await expect(result.repository.getUserById({ userId: 'user-1' }))
      .rejects.toBeInstanceOf(UsersUnavailableError);
  });

  it('Drizzle repository reads user by id and normalized email through persistence client', async () => {
    const users = service();

    await expect(users.getUserById('user-1')).resolves.toMatchObject({
      id: 'user-1',
      email: 'user@dz23.com.br',
      profile: {
        displayName: 'DZ23 User',
      },
    });
    await expect(users.getUserByEmail('  USER@DZ23.COM.BR  ')).resolves.toMatchObject({
      id: 'user-1',
      email: 'user@dz23.com.br',
    });
  });

  it('validates active users through factory-backed service', async () => {
    await expect(service().validateUserActive({
      userId: 'user-1',
      tokenUserId: 'user-1',
    })).resolves.toMatchObject({
      valid: true,
      context: {
        userId: 'user-1',
      },
    });
  });

  it('builds user context through factory-backed service', async () => {
    await expect(service().buildUserContext({
      email: 'user@dz23.com.br',
      tokenUserId: 'user-1',
    })).resolves.toMatchObject({
      valid: true,
      context: {
        email: 'user@dz23.com.br',
      },
    });
  });

  it('schema-backed mapping blocks suspended user authentication', async () => {
    await expect(service().validateUserActive({
      userId: 'user-suspended',
      tokenUserId: 'user-suspended',
    })).resolves.toMatchObject({
      valid: false,
      code: 'USER_SUSPENDED',
    });
  });

  it('unavailable error does not leak sensitive data', () => {
    const error = new UsersUnavailableError('Users repository is unavailable.');
    const serialized = JSON.stringify(error);

    expect(error.code).toBe('USERS_UNAVAILABLE');
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('token');
    expect(serialized).not.toContain('user@dz23.com.br');
  });

  it('readiness includes users with disconnected-safe fallback', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.users).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });

    await context.close();
  });
});
