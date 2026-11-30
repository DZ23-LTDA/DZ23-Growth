import { describe, expect, it, vi } from 'vitest';

import {
  CompaniesService,
  CompaniesUnavailableError,
  CompanyPolicy,
  CompanyRepositoryFactory,
  DrizzleCompanyRepository,
  InMemoryCompanyRepository,
} from '../api/src/companies/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type { CompanyPersistenceClient, CompanyPersistenceRow } from '../api/src/companies/index.js';
import type { DatabaseHealthStatus, DatabaseService } from '../api/src/database/index.js';
import type { MembershipContext } from '../api/src/membership/index.js';

const date = new Date('2026-07-02T00:00:00.000Z');

const rows: CompanyPersistenceRow[] = [
  {
    id: 'company-1',
    tenantId: 'tenant-1',
    slug: 'matriz',
    name: 'DZ23 Matriz',
    status: 'active',
    createdAt: date,
    updatedAt: date,
  },
  {
    id: 'company-2',
    tenantId: 'tenant-1',
    slug: 'filial',
    name: 'DZ23 Filial',
    status: 'active',
    type: 'commerce',
    createdAt: date,
    updatedAt: date,
  },
  {
    id: 'company-other',
    tenantId: 'tenant-2',
    slug: 'other',
    name: 'Other Tenant',
    status: 'active',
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

function fakePersistenceClient(): CompanyPersistenceClient {
  return {
    async findCompanyById(tenantId, companyId) {
      return rows.find((row) => row.tenantId === tenantId && row.id === companyId);
    },
    async findCompanyBySlug(tenantId, slug) {
      return rows.find((row) => row.tenantId === tenantId && row.slug === slug);
    },
    async findCompaniesByTenant(tenantId) {
      return rows.filter((row) => row.tenantId === tenantId);
    },
  };
}

function tenantContext() {
  return createTenantContext({
    identity: { tenantId: 'tenant-1', companyId: 'company-1' },
    scope: 'company',
    source: 'request_context',
    policy: { allowedCompanyIds: ['company-1', 'company-2'] },
  });
}

function membershipContext(): MembershipContext {
  return {
    actorId: 'actor-1',
    tenantId: 'tenant-1',
    companyId: 'company-1',
    tenantMembership: {
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      role: 'manager',
      status: 'active',
    },
    companyMembership: {
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      companyId: 'company-1',
      role: 'manager',
      status: 'active',
    },
    tenantRole: 'manager',
    companyRole: 'manager',
    status: 'active',
    allowedCompanyIds: ['company-1'],
    roles: ['manager'],
  };
}

describe('Companies service, factory and database integration', () => {
  it('factory uses Drizzle repository when database is connected', async () => {
    const factory = new CompanyRepositoryFactory(
      ConfigService.fromEnv(validEnv()),
      fakeDatabase('connected'),
      { persistenceClient: fakePersistenceClient() },
    );
    const result = await factory.create();

    expect(result.repository).toBeInstanceOf(DrizzleCompanyRepository);
    expect(result.health).toMatchObject({
      status: 'connected',
      repository: 'drizzle',
      databaseStatus: 'connected',
    });
  });

  it('factory uses in-memory fallback when database is disconnected in development/test', async () => {
    const testFactory = new CompanyRepositoryFactory(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'test' })),
      fakeDatabase('disconnected'),
    );
    const devFactory = new CompanyRepositoryFactory(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'development' })),
      fakeDatabase('disconnected'),
    );

    await expect(testFactory.create()).resolves.toMatchObject({
      repository: expect.any(InMemoryCompanyRepository),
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
    const factory = new CompanyRepositoryFactory(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' })),
      fakeDatabase('disconnected'),
    );
    const result = await factory.create();

    expect(result.health).toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      databaseStatus: 'disconnected',
      error: 'COMPANIES_UNAVAILABLE',
    });
    await expect(result.repository.getCompanyById(tenantContext(), { companyId: 'company-1' }))
      .rejects.toBeInstanceOf(CompaniesUnavailableError);
  });

  it('Drizzle repository reads company by id, slug and tenant list through persistence client', async () => {
    const service = new CompaniesService(new CompanyRepositoryFactory(
      ConfigService.fromEnv(validEnv()),
      fakeDatabase('connected'),
      { persistenceClient: fakePersistenceClient() },
    ));

    await expect(service.getCompanyById(tenantContext(), 'company-1')).resolves.toMatchObject({
      id: 'company-1',
      type: 'services_and_commerce',
    });
    await expect(service.getCompanyBySlug(tenantContext(), 'filial')).resolves.toMatchObject({
      id: 'company-2',
      type: 'commerce',
    });
    await expect(service.listCompaniesForTenant(tenantContext())).resolves.toHaveLength(2);
  });

  it('validateCompanyAccess works through factory-backed service', async () => {
    const service = new CompaniesService(
      new CompanyRepositoryFactory(
        ConfigService.fromEnv(validEnv()),
        fakeDatabase('connected'),
        { persistenceClient: fakePersistenceClient() },
      ),
      new CompanyPolicy(),
    );
    const result = await service.validateCompanyAccess(tenantContext(), {
      companyId: 'company-1',
      membershipContext: membershipContext(),
    });

    expect(result).toMatchObject({
      valid: true,
      context: {
        companyId: 'company-1',
        tenantId: 'tenant-1',
      },
    });
  });

  it('hides a company outside the tenant scope', async () => {
    const service = new CompaniesService(new CompanyRepositoryFactory(
      ConfigService.fromEnv(validEnv()),
      fakeDatabase('connected'),
      { persistenceClient: fakePersistenceClient() },
    ));

    await expect(service.getCompanyById(tenantContext(), 'company-other')).resolves.toBeUndefined();
  });

  it('unavailable error does not leak database details', () => {
    const error = new CompaniesUnavailableError('Companies repository is unavailable.');
    const serialized = JSON.stringify(error);

    expect(error.code).toBe('COMPANIES_UNAVAILABLE');
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('tenant-1');
    expect(serialized).not.toContain('company-1');
  });

  it('readiness includes companies with disconnected-safe fallback', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.companies).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });

    await context.close();
  });
});
