import { describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import {
  InMemoryStorageAuditRepository,
  InternalUploadUseCase,
  StorageAuditRepositoryFactory,
  StorageAuditService,
  StorageAuditUnavailableError,
} from '../api/src/storage/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

const VALID_PDF = Buffer.from('%PDF-1.7\ndocument\n%%EOF');

import type { DatabaseHealthStatus, DatabaseService } from '../api/src/database/index.js';
import type {
  StorageAuditPersistenceClient,
  StorageAuditPersistenceRow,
  StorageService,
} from '../api/src/storage/index.js';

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

function fakePersistenceClient(): StorageAuditPersistenceClient {
  const rows: StorageAuditPersistenceRow[] = [];

  return {
    async insert(row) {
      rows.push(row);
    },
    async findByObjectKey(tenantId, companyId, objectKey) {
      return rows.filter((row) => row.tenantId === tenantId && row.companyId === companyId && row.objectKey === objectKey);
    },
    async findByTenant(tenantId) {
      return rows.filter((row) => row.tenantId === tenantId);
    },
  };
}

function createStorageMock(): StorageService {
  return {
    putObject: vi.fn(async () => undefined),
    getConfig: vi.fn(() => ({
      provider: 'minio',
      internalUrl: 'http://minio-dz23:9000',
      endpoint: 'http://minio-dz23:9000',
      bucket: 'dz23-storage',
      accessKey: 'placeholder-minio-access-key',
      secretKey: 'placeholder-minio-secret-key',
      region: 'us-east-1',
      useSsl: false,
      signedUrlTtlSeconds: 900,
    })),
  } as unknown as StorageService;
}

describe('Storage Audit Database Integration', () => {
  it('factory uses Drizzle repository when database is connected', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const factory = new StorageAuditRepositoryFactory(config, fakeDatabase('connected'), {
      persistenceClient: fakePersistenceClient(),
    });
    const result = await factory.create();

    expect(result.health).toMatchObject({
      status: 'connected',
      repository: 'drizzle',
      databaseStatus: 'connected',
    });
  });

  it('factory uses in-memory fallback when database is disconnected in test', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'test' }));
    const factory = new StorageAuditRepositoryFactory(config, fakeDatabase('disconnected'));
    const result = await factory.create();

    expect(result.repository).toBeInstanceOf(InMemoryStorageAuditRepository);
    expect(result.health).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });
  });

  it('factory uses in-memory fallback when database is disconnected in development', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'development' }));
    const factory = new StorageAuditRepositoryFactory(config, fakeDatabase('disconnected'));
    const result = await factory.create();

    expect(result.repository).toBeInstanceOf(InMemoryStorageAuditRepository);
    expect(result.health.status).toBe('fallback');
  });

  it('factory reports unavailable in production when database is disconnected', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' }));
    const factory = new StorageAuditRepositoryFactory(config, fakeDatabase('disconnected'));
    const result = await factory.create();

    expect(result.health).toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      databaseStatus: 'disconnected',
      error: 'STORAGE_AUDIT_UNAVAILABLE',
    });
    await expect(result.repository.listByTenant('tenant_1')).rejects.toBeInstanceOf(StorageAuditUnavailableError);
  });

  it('upload use case works with repository injected from factory', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const service = new StorageAuditService(new StorageAuditRepositoryFactory(config, fakeDatabase('disconnected')));
    const repository = await service.getRepository();
    const useCase = new InternalUploadUseCase(createStorageMock(), undefined, repository);
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: VALID_PDF.byteLength,
      buffer: VALID_PDF,
    });

    expect(result.success).toBe(true);
    const events = await repository.listByTenant('tenant_1');
    expect(events.map((event) => event.action)).toEqual([
      'upload_requested',
      'upload_validated',
      'upload_stored',
    ]);
  });

  it('audit unavailable error does not leak secrets', async () => {
    const error = new StorageAuditUnavailableError('Storage audit repository is unavailable.');
    const serialized = JSON.stringify(error);

    expect(serialized).not.toContain('placeholder-minio-secret-key');
    expect(serialized).not.toContain('token');
    expect(error.code).toBe('STORAGE_AUDIT_UNAVAILABLE');
  });

  it('readiness includes storageAudit and does not fail when database is disconnected', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.database.status).toBe('disconnected');
    expect(body.data.storageAudit).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });

    await context.close();
  });
});
