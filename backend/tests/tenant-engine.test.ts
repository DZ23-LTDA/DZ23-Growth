import { describe, expect, it } from 'vitest';

import {
  InMemoryTenantCache,
  InMemoryTenantEventPublisher,
  TenantGuard,
  TenantResolver,
  tenantEventFromContext,
} from '../api/src/tenant/index.js';

import type { AuthenticatedActor, RequestSecurityContext } from '../api/src/security/index.js';
import type { TenantContext } from '../api/src/tenant/index.js';

function actor(overrides: Partial<AuthenticatedActor> = {}): AuthenticatedActor {
  return {
    id: 'actor-1',
    role: 'manager',
    tenantId: 'tenant_1',
    companyId: 'company-1',
    companyIds: ['company-1'],
    ...overrides,
  };
}

function requestContext(overrides: Partial<RequestSecurityContext> = {}): RequestSecurityContext {
  return {
    requestId: 'req-1',
    actor: {
      authenticated: true,
      actorId: 'actor-1',
      actorRole: 'manager',
    },
    tenant: {
      tenantId: 'tenant_1',
      companyId: 'company-1',
      allowedCompanyIds: ['company-1'],
    },
    client: {
      headers: {},
    },
    routeMethod: 'POST',
    routePath: '/internal/test',
    ...overrides,
  };
}

describe('Tenant Engine', () => {
  it('resolves tenant context from authenticated actor', () => {
    const result = new TenantResolver().resolveFromAuthenticatedActor(actor());

    expect(result).toMatchObject({
      success: true,
      context: {
        source: 'authenticated_actor',
        scope: 'company',
        identity: {
          tenantId: 'tenant_1',
          companyId: 'company-1',
          actorId: 'actor-1',
          actorRole: 'manager',
        },
      },
    });
  });

  it('resolves tenant context from request context', () => {
    const result = new TenantResolver().resolveFromRequestContext(requestContext());

    expect(result).toMatchObject({
      success: true,
      context: {
        source: 'request_context',
        identity: {
          tenantId: 'tenant_1',
          companyId: 'company-1',
          requestId: 'req-1',
        },
      },
    });
  });

  it('resolves tenant context from internal service without swapping tenant', () => {
    const result = new TenantResolver().resolveFromInternalService({
      service: {
        serviceName: 'dz23-internal',
        authenticatedAt: new Date().toISOString(),
      },
      tenantId: 'tenant_1',
      companyId: 'company-1',
      boundTenantId: 'tenant_1',
    });

    expect(result).toMatchObject({
      success: true,
      context: {
        source: 'internal_service',
        identity: {
          tenantId: 'tenant_1',
          companyId: 'company-1',
          serviceName: 'dz23-internal',
        },
      },
    });
  });

  it('resolves explicit system context', () => {
    const result = new TenantResolver().resolveSystemContext({
      tenantId: 'tenant_1',
      explicitSystemOperation: true,
    });

    expect(result).toMatchObject({
      success: true,
      context: {
        source: 'system_operation',
        scope: 'system',
        systemOperation: true,
      },
    });
  });

  it('blocks cross-tenant actor access', () => {
    const result = new TenantResolver().resolveFromAuthenticatedActor(actor({
      tenantId: 'tenant_1',
    }));
    const guardResult = result.context
      ? new TenantGuard().assertTenantAccess(result.context, 'tenant_2')
      : { valid: false };

    expect(result.success).toBe(true);
    expect(guardResult).toMatchObject({
      valid: false,
      code: 'TENANT_CROSS_ACCESS_DENIED',
    });
  });

  it('blocks invalid company for tenant context', () => {
    const result = new TenantResolver().resolveFromAuthenticatedActor(actor(), {
      companyId: 'company-2',
    });

    expect(result).toMatchObject({
      success: false,
      code: 'COMPANY_TENANT_MISMATCH',
    });
  });

  it('rejects missing tenant and actor without tenant', () => {
    expect(new TenantResolver().resolveFromRequestContext(requestContext({
      tenant: {
        allowedCompanyIds: [],
      },
    }))).toMatchObject({
      success: false,
      code: 'TENANT_REQUIRED',
    });

    expect(new TenantResolver().resolveFromAuthenticatedActor(actor({
      tenantId: undefined,
    }))).toMatchObject({
      success: false,
      code: 'ACTOR_TENANT_REQUIRED',
    });
  });

  it('keeps platform_owner isolated unless explicit tenant context is resolved', () => {
    const result = new TenantResolver().resolveFromAuthenticatedActor(actor({
      role: 'platform_owner',
      tenantId: 'tenant_1',
      companyIds: [],
      companyId: undefined,
    }));

    expect(result.success).toBe(true);
    expect(result.context && new TenantGuard().assertTenantAccess(result.context, 'tenant_2')).toMatchObject({
      valid: false,
      code: 'TENANT_CROSS_ACCESS_DENIED',
    });
  });

  it('rejects internal service tenant switching', () => {
    expect(new TenantResolver().resolveFromInternalService({
      service: {
        serviceName: 'dz23-internal',
        authenticatedAt: new Date().toISOString(),
      },
      tenantId: 'tenant_2',
      boundTenantId: 'tenant_1',
    })).toMatchObject({
      success: false,
      code: 'INTERNAL_SERVICE_TENANT_MISMATCH',
    });
  });

  it('requires explicit system operation flag', () => {
    expect(new TenantResolver().resolveSystemContext({
      tenantId: 'tenant_1',
      explicitSystemOperation: false,
    })).toMatchObject({
      success: false,
      code: 'SYSTEM_OPERATION_EXPLICIT_FLAG_REQUIRED',
    });
  });

  it('supports tenant cache get, set and invalidate', async () => {
    const cache = new InMemoryTenantCache<TenantContext>();
    const context = new TenantResolver().resolveFromAuthenticatedActor(actor()).context;
    expect(context).toBeDefined();

    await cache.set('tenant_1', context as TenantContext);
    expect(await cache.get('tenant_1')).toMatchObject({
      identity: { tenantId: 'tenant_1' },
    });

    await cache.invalidate('tenant_1');
    expect(await cache.get('tenant_1')).toBeUndefined();
  });

  it('publishes tenant events without sensitive payloads', async () => {
    const publisher = new InMemoryTenantEventPublisher();
    const context = new TenantResolver().resolveFromAuthenticatedActor(actor(), {
      requestId: 'req-1',
    }).context as TenantContext;

    await publisher.publish(tenantEventFromContext('tenant_resolved', context));
    await publisher.publish({
      name: 'tenant_validation_failed',
      tenantId: 'tenant_1',
      code: 'COMPANY_TENANT_MISMATCH',
      occurredAt: new Date().toISOString(),
    });

    expect(publisher.list()).toEqual([
      expect.objectContaining({
        name: 'tenant_resolved',
        tenantId: 'tenant_1',
        companyId: 'company-1',
        requestId: 'req-1',
      }),
      expect.objectContaining({
        name: 'tenant_validation_failed',
        code: 'COMPANY_TENANT_MISMATCH',
      }),
    ]);
    expect(JSON.stringify(publisher.list())).not.toContain('authorization');
    expect(JSON.stringify(publisher.list())).not.toContain('token');
  });
});
