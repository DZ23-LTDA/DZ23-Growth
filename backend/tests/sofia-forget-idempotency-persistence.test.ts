import { describe, expect, it, vi } from 'vitest';

import {
  DrizzleSofiaForgetIdempotencyRepository,
  InMemorySofiaForgetAuditRepository,
  InMemorySofiaForgetIdempotencyRepository,
  RequestSofiaForgetUseCase,
  SofiaForgetIdempotencyRepositoryFactory,
  SofiaForgetIdempotencyRepositoryUnavailableError,
  SofiaForgetIdempotencyService,
  SofiaForgetIdempotencyUnavailableError,
  createSofiaForgetIdempotencyScope,
  hashSofiaForgetIdempotencyKey,
  hashSofiaForgetRequest,
  sanitizeSofiaForgetIdempotencyResult,
} from '../api/src/ai/sofia/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { authorizedForgetRequest } from './helpers/sofia-forget.js';

import type {
  SofiaForgetIdempotencyPersistenceClient,
  SofiaForgetIdempotencyPersistenceRow,
  SofiaForgetIdempotencyScope,
  SofiaForgetResult,
} from '../api/src/ai/sofia/index.js';
import type { DatabaseHealthStatus, DatabaseService } from '../api/src/database/index.js';

class FakeSofiaForgetIdempotencyPersistenceClient implements SofiaForgetIdempotencyPersistenceClient {
  readonly rows: SofiaForgetIdempotencyPersistenceRow[] = [];

  constructor(private readonly fail = false) {}

  async upsert(row: SofiaForgetIdempotencyPersistenceRow): Promise<void> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    const existingIndex = this.rows.findIndex(
      (existing) => scopeKeyFromRow(existing) === scopeKeyFromRow(row),
    );
    if (existingIndex >= 0) {
      this.rows[existingIndex] = row;
      return;
    }

    this.rows.push(row);
  }

  async findByScope(
    scope: SofiaForgetIdempotencyScope,
  ): Promise<SofiaForgetIdempotencyPersistenceRow | undefined> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    return this.rows.find((row) => scopeKeyFromRow(row) === scopeKeyFromScope(scope));
  }

  async exists(scope: SofiaForgetIdempotencyScope): Promise<boolean> {
    return Boolean(await this.findByScope(scope));
  }

  async deleteExpired(tenantId: string, now: Date): Promise<number> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    const active = this.rows.filter(
      (row) =>
        row.tenantId !== tenantId || !row.expiresAt || row.expiresAt.getTime() > now.getTime(),
    );
    const removed = this.rows.length - active.length;
    this.rows.splice(0, this.rows.length, ...active);

    return removed;
  }
}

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

function result(): SofiaForgetResult {
  return {
    success: true,
    status: 'scheduled',
    scope: 'memory_document',
    tenantId: 'tenant_1',
    documentId: 'memory-1',
    retentionDays: 365,
    physicalDeleteExecuted: false,
  };
}

function row(
  overrides: Partial<SofiaForgetIdempotencyPersistenceRow> = {},
): SofiaForgetIdempotencyPersistenceRow {
  return {
    id: '123e4567-e89b-12d3-a456-426614174200',
    tenantId: 'tenant_1',
    userId: 'user-1',
    scope: 'memory_document',
    targetType: 'memory_document',
    targetId: 'memory-1',
    idempotencyKeyHash: hashSofiaForgetIdempotencyKey('raw-idempotency-secret'),
    requestHash: hashSofiaForgetRequest(
      authorizedForgetRequest({ idempotencyKey: 'raw-idempotency-secret' }),
    ),
    resultStatus: 'scheduled',
    resultPayload: result(),
    createdAt: new Date('2026-07-01T22:00:00.000Z'),
    updatedAt: new Date('2026-07-01T22:00:00.000Z'),
    expiresAt: null,
    ...overrides,
  };
}

describe('Sofia Forget Idempotency Persistence', () => {
  it('hashes idempotency keys and never returns the raw key', () => {
    const hash = hashSofiaForgetIdempotencyKey('raw-idempotency-secret');

    expect(hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(hash).not.toContain('raw-idempotency-secret');
  });

  it('saves and gets records through the persistent repository', async () => {
    const client = new FakeSofiaForgetIdempotencyPersistenceClient();
    const repository = new DrizzleSofiaForgetIdempotencyRepository(client);
    const request = authorizedForgetRequest({ idempotencyKey: 'raw-idempotency-secret' });
    const scope = createSofiaForgetIdempotencyScope(request);

    await repository.save({
      id: row().id,
      tenantId: scope.tenantId,
      userId: scope.userId,
      scope: scope.scope,
      targetType: scope.targetType,
      targetId: scope.targetId,
      idempotencyKeyHash: scope.idempotencyKeyHash,
      requestHash: hashSofiaForgetRequest(request),
      result: result(),
      createdAt: row().createdAt.toISOString(),
      updatedAt: row().updatedAt.toISOString(),
      expiresAt: null,
    });

    await expect(repository.exists(scope)).resolves.toBe(true);
    await expect(repository.get(scope)).resolves.toMatchObject({
      tenantId: 'tenant_1',
      userId: 'user-1',
      idempotencyKeyHash: scope.idempotencyKeyHash,
      result: { status: 'scheduled' },
    });
  });

  it('keeps unique scope behavior for repeated saves', async () => {
    const client = new FakeSofiaForgetIdempotencyPersistenceClient();
    const repository = new DrizzleSofiaForgetIdempotencyRepository(client);
    const base = row();

    await repository.save({
      ...base,
      result: base.resultPayload,
      createdAt: base.createdAt.toISOString(),
      updatedAt: base.updatedAt.toISOString(),
    });
    await repository.save({
      ...base,
      result: { ...base.resultPayload, code: 'REPLAYED' },
      createdAt: base.createdAt.toISOString(),
      updatedAt: new Date('2026-07-01T22:01:00.000Z').toISOString(),
    });

    expect(client.rows).toHaveLength(1);
    expect(client.rows[0]?.resultPayload.code).toBe('REPLAYED');
  });

  it('returns the same result for the same key in RequestSofiaForgetUseCase', async () => {
    const client = new FakeSofiaForgetIdempotencyPersistenceClient();
    const repository = new DrizzleSofiaForgetIdempotencyRepository(client);
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit, undefined, repository);
    const request = authorizedForgetRequest({ idempotencyKey: 'same-key' });

    const first = await useCase.execute(request);
    const second = await useCase.execute(request);

    expect(second).toEqual(first);
    expect(client.rows).toHaveLength(1);
    expect(JSON.stringify(client.rows)).not.toContain('same-key');
  });

  it('does not conflict when the same raw key targets a different document', async () => {
    const client = new FakeSofiaForgetIdempotencyPersistenceClient();
    const repository = new DrizzleSofiaForgetIdempotencyRepository(client);
    const useCase = new RequestSofiaForgetUseCase(
      new InMemorySofiaForgetAuditRepository(),
      undefined,
      repository,
    );

    await useCase.execute(
      authorizedForgetRequest({ idempotencyKey: 'shared-key', documentId: 'memory-1' }),
    );
    await useCase.execute(
      authorizedForgetRequest({ idempotencyKey: 'shared-key', documentId: 'memory-2' }),
    );

    expect(client.rows).toHaveLength(2);
    expect(client.rows.map((saved) => saved.targetId)).toEqual(['memory-1', 'memory-2']);
  });

  it('deletes expired records', async () => {
    const client = new FakeSofiaForgetIdempotencyPersistenceClient();
    const repository = new DrizzleSofiaForgetIdempotencyRepository(client);

    await client.upsert(row({ expiresAt: new Date('2026-07-01T21:00:00.000Z') }));
    await client.upsert(
      row({
        id: '223e4567-e89b-12d3-a456-426614174200',
        targetId: 'memory-2',
        expiresAt: new Date('2026-07-02T21:00:00.000Z'),
      }),
    );

    await expect(repository.deleteExpired(new Date('2026-07-01T22:00:00.000Z'))).resolves.toBe(1);
    expect(client.rows.map((saved) => saved.targetId)).toEqual(['memory-2']);
  });

  it('does not delete expired records from another tenant', async () => {
    const client = new FakeSofiaForgetIdempotencyPersistenceClient();
    const repository = new DrizzleSofiaForgetIdempotencyRepository(client);

    await client.upsert(row({ expiresAt: new Date('2026-07-01T21:00:00.000Z') }));
    await client.upsert(
      row({
        id: '323e4567-e89b-12d3-a456-426614174200',
        tenantId: 'tenant_2',
        targetId: 'memory-tenant-2',
        expiresAt: new Date('2026-07-01T21:00:00.000Z'),
      }),
    );

    await expect(repository.deleteExpired(new Date('2026-07-01T22:00:00.000Z'))).resolves.toBe(1);
    expect(client.rows).toHaveLength(1);
    expect(client.rows[0]).toMatchObject({
      tenantId: 'tenant_2',
      targetId: 'memory-tenant-2',
    });
  });

  it('factory uses Drizzle repository when database is connected', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const factory = new SofiaForgetIdempotencyRepositoryFactory(config, fakeDatabase('connected'), {
      persistenceClient: new FakeSofiaForgetIdempotencyPersistenceClient(),
    });

    const created = await factory.create();

    expect(created.repository).toBeInstanceOf(DrizzleSofiaForgetIdempotencyRepository);
    expect(created.health).toMatchObject({
      status: 'connected',
      repository: 'drizzle',
      databaseStatus: 'connected',
    });
  });

  it('service exposes repository and health from the factory', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'test' }));
    const service = new SofiaForgetIdempotencyService(
      new SofiaForgetIdempotencyRepositoryFactory(config, fakeDatabase('disconnected')),
    );

    await expect(service.getRepository()).resolves.toBeInstanceOf(
      InMemorySofiaForgetIdempotencyRepository,
    );
    await expect(service.health()).resolves.toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
    });
    await expect(service.shutdown()).resolves.toBeUndefined();
  });

  it('factory uses in-memory fallback when database is disconnected in dev/test', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'test' }));
    const factory = new SofiaForgetIdempotencyRepositoryFactory(
      config,
      fakeDatabase('disconnected'),
    );

    const created = await factory.create();

    expect(created.repository).toBeInstanceOf(InMemorySofiaForgetIdempotencyRepository);
    expect(created.health).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });
  });

  it('factory does not use silent in-memory fallback in production', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' }));
    const factory = new SofiaForgetIdempotencyRepositoryFactory(
      config,
      fakeDatabase('disconnected'),
    );
    const created = await factory.create();

    expect(created.health).toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      error: 'SOFIA_FORGET_IDEMPOTENCY_UNAVAILABLE',
    });
    await expect(
      created.repository.exists(createSofiaForgetIdempotencyScope(authorizedForgetRequest())),
    ).rejects.toBeInstanceOf(SofiaForgetIdempotencyRepositoryUnavailableError);
  });

  it('readiness includes sofiaForgetIdempotency', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/internal/ready',
      headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' },
    });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.sofiaForgetIdempotency).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });

    await context.close();
  });

  it('normalizes persistence errors', async () => {
    const repository = new DrizzleSofiaForgetIdempotencyRepository(
      new FakeSofiaForgetIdempotencyPersistenceClient(true),
    );

    await expect(
      repository.get(createSofiaForgetIdempotencyScope(authorizedForgetRequest())),
    ).rejects.toBeInstanceOf(SofiaForgetIdempotencyUnavailableError);
    await expect(
      repository.exists(createSofiaForgetIdempotencyScope(authorizedForgetRequest())),
    ).rejects.toBeInstanceOf(SofiaForgetIdempotencyUnavailableError);
    await expect(
      repository.deleteExpired(new Date('2026-07-29T10:00:00.000Z')),
    ).rejects.toBeInstanceOf(SofiaForgetIdempotencyUnavailableError);
  });

  it('sanitizes result payload and does not persist secrets', () => {
    const sanitized = sanitizeSofiaForgetIdempotencyResult({
      ...result(),
      dryRun: {
        valid: true,
        affectedScope: 'memory_document',
        estimatedRecords: 1,
        requiresApproval: false,
        physicalDeleteAllowed: false,
        warnings: ['token=secret-value email pessoa@example.com'],
        auditPreview: {
          tenantId: 'tenant_1',
          scope: 'memory_document',
          retentionDays: 365,
          physicalDeleteExecuted: false,
          metadataKeys: ['source'],
          reason: 'password=secret-value',
        },
      },
    });
    const serialized = JSON.stringify(sanitized);

    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('pessoa@example.com');
    expect(serialized).not.toContain('raw-idempotency-secret');
  });
});

function scopeKeyFromRow(row: SofiaForgetIdempotencyPersistenceRow): string {
  return [
    row.tenantId,
    row.userId,
    row.scope,
    row.targetType,
    row.targetId ?? 'null',
    row.idempotencyKeyHash,
  ].join(':');
}

function scopeKeyFromScope(scope: SofiaForgetIdempotencyScope): string {
  return [
    scope.tenantId,
    scope.userId,
    scope.scope,
    scope.targetType,
    scope.targetId ?? 'null',
    scope.idempotencyKeyHash,
  ].join(':');
}
