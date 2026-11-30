import { describe, expect, it, vi } from 'vitest';

import {
  DrizzleMembershipRepository,
  InMemoryMembershipRepository,
  MembershipRepositoryFactory,
  MembershipService,
  MembershipUnavailableError,
} from '../api/src/membership/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type { DatabaseHealthStatus, DatabaseService } from '../api/src/database/index.js';
import type {
  CompanyMembership,
  MembershipPersistenceClient,
  TenantMembership,
} from '../api/src/membership/index.js';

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

function tenantContext() {
  return createTenantContext({
    identity: { tenantId: 'tenant-1', companyId: 'company-1' },
    scope: 'company',
    source: 'request_context',
    policy: { allowedCompanyIds: ['company-1', 'company-2'] },
  });
}

const tenantMembership: TenantMembership = {
  actorId: 'actor-1',
  tenantId: 'tenant-1',
  role: 'tenant_admin',
  status: 'active',
};

const companyMemberships: CompanyMembership[] = [
  {
    actorId: 'actor-1',
    tenantId: 'tenant-1',
    companyId: 'company-1',
    role: 'manager',
    status: 'active',
  },
  {
    actorId: 'actor-1',
    tenantId: 'tenant-1',
    companyId: 'company-2',
    role: 'viewer',
    status: 'active',
  },
];

function fakePersistenceClient(): MembershipPersistenceClient {
  return {
    async findTenant(tenantId) {
      return tenantId === 'tenant-1'
        ? { id: 'tenant-1', slug: 'tenant-one', name: 'Tenant One', status: 'active', createdAt: new Date(), updatedAt: new Date() }
        : undefined;
    },
    async findCompany(tenantId, companyId) {
      return tenantId === 'tenant-1' && ['company-1', 'company-2'].includes(companyId)
        ? { id: companyId, tenantId, slug: companyId, name: companyId, status: 'active', createdAt: new Date(), updatedAt: new Date() }
        : undefined;
    },
    async findTenantMembership(tenantId, userId) {
      return tenantId === 'tenant-1' && userId === 'actor-1'
        ? { id: 'tm-1', tenantId, userId, role: 'tenant_admin', status: 'active', createdAt: new Date(), updatedAt: new Date() }
        : undefined;
    },
    async findCompanyMembership(tenantId, companyId, userId) {
      const match = companyMemberships.find((membership) => (
        membership.tenantId === tenantId && membership.companyId === companyId && membership.actorId === userId
      ));

      return match
        ? { id: `cm-${match.companyId}`, tenantId, companyId, userId, role: match.role, status: match.status, createdAt: new Date(), updatedAt: new Date() }
        : undefined;
    },
    async findCompanyMemberships(tenantId, userId) {
      return companyMemberships
        .filter((membership) => membership.tenantId === tenantId && membership.actorId === userId)
        .map((membership) => ({
          id: `cm-${membership.companyId}`,
          tenantId,
          companyId: membership.companyId,
          userId,
          role: membership.role,
          status: membership.status,
          createdAt: new Date(),
          updatedAt: new Date(),
        }));
    },
    async findTenantRoles() {
      return ['tenant_admin', 'manager', 'viewer'];
    },
  };
}

describe('Membership service and factory', () => {
  it('factory uses Drizzle repository when database is connected', async () => {
    const factory = new MembershipRepositoryFactory(
      ConfigService.fromEnv(validEnv()),
      fakeDatabase('connected'),
      { persistenceClient: fakePersistenceClient() },
    );
    const result = await factory.create(tenantContext());

    expect(result.repository).toBeInstanceOf(DrizzleMembershipRepository);
    expect(result.health).toMatchObject({
      status: 'connected',
      repository: 'drizzle',
      databaseStatus: 'connected',
    });
  });

  it('deduplicates concurrent database health checks during an auth burst', async () => {
    let releaseHealth: (() => void) | undefined;
    const health = vi.fn(() => new Promise<DatabaseHealthStatus>((resolve) => {
      releaseHealth = () => resolve({
        status: 'connected',
        uptime: 1,
        latencyMs: 1,
        checkedAt: new Date().toISOString(),
        pool: {
          configuredMin: 0,
          configuredMax: 1,
          poolSize: 0,
          activeConnections: 0,
          idleConnections: 0,
          waitingConnections: 0,
        },
      });
    }));
    const factory = new MembershipRepositoryFactory(
      ConfigService.fromEnv(validEnv()),
      { health } as unknown as DatabaseService,
      { persistenceClient: fakePersistenceClient() },
    );

    const first = factory.create(tenantContext());
    const second = factory.create(tenantContext());
    expect(health).toHaveBeenCalledTimes(1);
    releaseHealth?.();

    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(health).toHaveBeenCalledTimes(1);
  });

  it('factory uses in-memory fallback when database is disconnected in test/development', async () => {
    const testFactory = new MembershipRepositoryFactory(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'test' })),
      fakeDatabase('disconnected'),
    );
    const devFactory = new MembershipRepositoryFactory(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'development' })),
      fakeDatabase('disconnected'),
    );

    await expect(testFactory.create(tenantContext())).resolves.toMatchObject({
      repository: expect.any(InMemoryMembershipRepository),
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
    const factory = new MembershipRepositoryFactory(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' })),
      fakeDatabase('disconnected'),
    );
    const result = await factory.create(tenantContext());

    expect(result.health).toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      databaseStatus: 'disconnected',
      error: 'MEMBERSHIP_UNAVAILABLE',
    });
    await expect(result.repository.getTenantMembership({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
    })).rejects.toBeInstanceOf(MembershipUnavailableError);
  });

  it('MembershipService reads tenant and company memberships', async () => {
    const service = new MembershipService(new MembershipRepositoryFactory(
      ConfigService.fromEnv(validEnv()),
      fakeDatabase('disconnected'),
      { fallbackData: { tenantMemberships: [tenantMembership], companyMemberships } },
    ));

    await expect(service.getTenantMembership(tenantContext(), {
      actorId: 'actor-1',
      tenantId: 'tenant-1',
    })).resolves.toMatchObject({ role: 'tenant_admin' });
    await expect(service.getCompanyMembership(tenantContext(), {
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      companyId: 'company-1',
    })).resolves.toMatchObject({ role: 'manager' });
  });

  it('MembershipService lists companies and roles', async () => {
    const service = new MembershipService(new MembershipRepositoryFactory(
      ConfigService.fromEnv(validEnv()),
      fakeDatabase('disconnected'),
      { fallbackData: { tenantMemberships: [tenantMembership], companyMemberships } },
    ));

    await expect(service.listCompanies(tenantContext(), {
      actorId: 'actor-1',
      tenantId: 'tenant-1',
    })).resolves.toHaveLength(1);
    await expect(service.listRoles(tenantContext(), {
      actorId: 'actor-1',
      tenantId: 'tenant-1',
    })).resolves.toEqual(['manager', 'tenant_admin', 'viewer']);
  });

  it('readiness includes membership with disconnected-safe fallback', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.membership).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });

    await context.close();
  });

  it('unavailable error does not leak database details', () => {
    const error = new MembershipUnavailableError('Membership repository is unavailable.');
    const serialized = JSON.stringify(error);

    expect(error.code).toBe('MEMBERSHIP_UNAVAILABLE');
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('actor-1');
    expect(serialized).not.toContain('tenant-1');
  });
});
