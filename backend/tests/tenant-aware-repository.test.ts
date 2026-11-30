import { describe, expect, it } from 'vitest';

import {
  TenantAwareBaseRepository,
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
} from '../api/src/database/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type { DatabaseClient } from '../api/src/database/connection/client.js';
import type {
  TenantContext,
  TenantScopedMutation,
  TenantScopedQuery,
} from '../api/src/database/index.js';

const fakeDb = {} as DatabaseClient;

function tenantContext(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    ...createTenantContext({
      identity: {
        tenantId: 'tenant_1',
        companyId: 'company-1',
        actorId: 'actor-1',
        actorRole: 'manager',
      },
      scope: 'company',
      source: 'request_context',
      policy: {
        allowedCompanyIds: ['company-1'],
      },
    }),
    ...overrides,
  };
}

function platformOwnerContext(): TenantContext {
  return createTenantContext({
    identity: {
      tenantId: 'tenant_1',
      actorId: 'platform-1',
      actorRole: 'platform_owner',
    },
    scope: 'tenant',
    source: 'authenticated_actor',
    policy: {
      allowedCompanyIds: [],
    },
  });
}

function systemContext(): TenantContext {
  return createTenantContext({
    identity: {
      tenantId: 'tenant_1',
    },
    scope: 'system',
    source: 'system_operation',
    systemOperation: true,
    policy: {
      allowSystemOperation: true,
    },
  });
}

class FakeTenantAwareRepository extends TenantAwareBaseRepository {
  constructor(context: TenantContext) {
    super(fakeDb, context);
  }

  query(input: TenantScopedQuery): string {
    this.assertTenantScopedQuery(input);
    return this.tenantId();
  }

  mutate(input: TenantScopedMutation): string | undefined {
    this.assertTenantScopedMutation(input);
    return this.companyId();
  }
}

describe('Tenant-aware repository contracts', () => {
  it('blocks query without TenantContext', () => {
    expect(() => assertTenantScopedQuery(undefined, { tenantId: 'tenant_1' }))
      .toThrow(TenantRepositoryGuardError);
  });

  it('blocks mutation without TenantContext', () => {
    expect(() => assertTenantScopedMutation(undefined, { tenantId: 'tenant_1' }))
      .toThrow(/TenantContext/u);
  });

  it('blocks query without tenant scope', () => {
    expect(() => assertTenantScopedQuery(tenantContext(), {} as TenantScopedQuery))
      .toThrow(/tenantId/u);
  });

  it('blocks company outside tenant context', () => {
    expect(() => assertTenantScopedMutation(tenantContext(), {
      tenantId: 'tenant_1',
      companyId: 'company-2',
      companyScoped: true,
    })).toThrow(/company/u);
  });

  it('blocks system operation without explicit query flag', () => {
    expect(() => assertTenantScopedQuery(systemContext(), { tenantId: 'tenant_1' }))
      .toThrow(/System repository operation/u);
  });

  it('blocks platform_owner cross-tenant access automatically', () => {
    expect(() => assertTenantScopedQuery(platformOwnerContext(), { tenantId: 'tenant_2' }))
      .toThrow(/cross-tenant/u);
  });

  it('allows tenant-scoped query', () => {
    expect(() => assertTenantScopedQuery(tenantContext(), {
      tenantId: 'tenant_1',
      companyId: 'company-1',
    })).not.toThrow();
  });

  it('allows tenant-scoped mutation', () => {
    expect(() => assertTenantScopedMutation(tenantContext(), {
      tenantId: 'tenant_1',
      companyId: 'company-1',
      companyScoped: true,
    })).not.toThrow();
  });

  it('supports a fake repository extending TenantAwareBaseRepository', () => {
    const repository = new FakeTenantAwareRepository(tenantContext());

    expect(repository.query({ tenantId: 'tenant_1' })).toBe('tenant_1');
    expect(repository.mutate({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      companyScoped: true,
    })).toBe('company-1');
  });

  it('allows explicit system operation only with context policy and operation flag', () => {
    expect(() => assertTenantScopedMutation(systemContext(), {
      tenantId: 'tenant_1',
      allowSystemOperation: true,
    })).not.toThrow();
  });
});

