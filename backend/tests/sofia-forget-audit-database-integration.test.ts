import { describe, expect, it, vi } from 'vitest';

import {
  InMemorySofiaForgetAuditRepository,
  RequestSofiaForgetUseCase,
  SofiaForgetAuditRepositoryFactory,
  SofiaForgetAuditRepositoryUnavailableError,
  SofiaForgetAuditService,
} from '../api/src/ai/sofia/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { authorizedForgetRequest } from './helpers/sofia-forget.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type {
  SofiaForgetAuditPersistenceClient,
  SofiaForgetAuditPersistenceRow,
  SofiaForgetAuditTargetType,
  SofiaForgetStatus,
} from '../api/src/ai/sofia/index.js';
import type { DatabaseHealthStatus, DatabaseService } from '../api/src/database/index.js';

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

function fakePersistenceClient(): SofiaForgetAuditPersistenceClient {
  const rows: SofiaForgetAuditPersistenceRow[] = [];

  return {
    async insert(row) {
      rows.push(row);
    },
    async findByTenant(tenantId) {
      return rows.filter((row) => row.tenantId === tenantId);
    },
    async findByTarget(tenantId: string, targetType: SofiaForgetAuditTargetType, targetId: string) {
      return rows.filter((row) => row.tenantId === tenantId && row.targetType === targetType && row.targetId === targetId);
    },
    async findByStatus(tenantId: string, status: SofiaForgetStatus) {
      return rows.filter((row) => row.tenantId === tenantId && row.status === status);
    },
  };
}

describe('Sofia Forget Audit Database Integration', () => {
  it('factory uses Drizzle repository when database is connected', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const factory = new SofiaForgetAuditRepositoryFactory(config, fakeDatabase('connected'), {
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
    const factory = new SofiaForgetAuditRepositoryFactory(config, fakeDatabase('disconnected'));
    const result = await factory.create();

    expect(result.repository).toBeInstanceOf(InMemorySofiaForgetAuditRepository);
    expect(result.health).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });
  });

  it('factory uses in-memory fallback when database is disconnected in development', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'development' }));
    const factory = new SofiaForgetAuditRepositoryFactory(config, fakeDatabase('disconnected'));
    const result = await factory.create();

    expect(result.repository).toBeInstanceOf(InMemorySofiaForgetAuditRepository);
    expect(result.health.status).toBe('fallback');
  });

  it('factory reports unavailable in production when database is disconnected', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' }));
    const factory = new SofiaForgetAuditRepositoryFactory(config, fakeDatabase('disconnected'));
    const result = await factory.create();

    expect(result.health).toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      databaseStatus: 'disconnected',
      error: 'SOFIA_FORGET_AUDIT_UNAVAILABLE',
    });
    await expect(result.repository.listByTenant('tenant_1')).rejects.toBeInstanceOf(
      SofiaForgetAuditRepositoryUnavailableError,
    );
  });

  it('RequestSofiaForgetUseCase works with repository injected from service', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const service = new SofiaForgetAuditService(
      new SofiaForgetAuditRepositoryFactory(config, fakeDatabase('disconnected')),
    );
    const repository = await service.getRepository();
    const useCase = new RequestSofiaForgetUseCase(repository);
    const result = await useCase.execute(authorizedForgetRequest({
      tenantId: 'tenant_1',
      scope: 'memory_document',
      documentId: 'memory-1',
    }));

    expect(result).toMatchObject({
      success: true,
      status: 'scheduled',
      physicalDeleteExecuted: false,
    });
    const events = await repository.listByTenant('tenant_1');
    expect(events.map((event) => event.status)).toEqual([
      'requested',
      'validated',
      'scheduled',
    ]);
  });

  it('audit unavailable error does not leak secrets', () => {
    const error = new SofiaForgetAuditRepositoryUnavailableError(
      'Sofia forget audit repository is unavailable.',
    );
    const serialized = JSON.stringify(error);

    expect(serialized).not.toContain('placeholder-qdrant-api-key');
    expect(serialized).not.toContain('token');
    expect(error.code).toBe('SOFIA_FORGET_AUDIT_UNAVAILABLE');
  });

  it('readiness includes sofiaForgetAudit and does not fail when database is disconnected', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.database.status).toBe('disconnected');
    expect(body.data.sofiaForgetAudit).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });

    await context.close();
  });

  it('physical_delete_executed remains false through the injected repository', async () => {
    const client = fakePersistenceClient();
    const config = ConfigService.fromEnv(validEnv());
    const service = new SofiaForgetAuditService(
      new SofiaForgetAuditRepositoryFactory(config, fakeDatabase('connected'), {
        persistenceClient: client,
      }),
    );
    const repository = await service.getRepository();
    const useCase = new RequestSofiaForgetUseCase(repository);

    await useCase.execute(authorizedForgetRequest({
      tenantId: 'tenant_1',
      scope: 'memory_document',
      documentId: 'memory-1',
    }));

    const tenantContext = createTenantContext({ identity: { tenantId: 'tenant_1' }, scope: 'tenant', source: 'request_context', policy: { allowedCompanyIds: [] } });
    const scheduled = await repository.listByStatus(tenantContext, 'scheduled');
    expect(scheduled).toHaveLength(1);
    expect(JSON.stringify(scheduled)).toContain('"physicalDeleteExecuted":false');
  });
});
