import { describe, expect, it } from 'vitest';

import {
  AuthorizeSofiaForgetUseCase,
  InMemorySofiaForgetAuditRepository,
  RequestSofiaForgetUseCase,
} from '../api/src/ai/sofia/index.js';
import { RbacPolicyEvaluator } from '../api/src/security/index.js';
import { authorizedForgetRequest } from './helpers/sofia-forget.js';

import type { ActorRole, AuthenticatedActor, Permission, RbacPolicyContext } from '../api/src/security/index.js';

const evaluator = new RbacPolicyEvaluator();

function actor(role: ActorRole, overrides: Partial<AuthenticatedActor> = {}): AuthenticatedActor {
  return {
    id: `${role}-1`,
    role,
    tenantId: 'tenant_1',
    companyId: 'company-1',
    companyIds: ['company-1'],
    ...overrides,
  };
}

function evaluate(
  role: ActorRole,
  permission: Permission,
  context: RbacPolicyContext = { tenantId: 'tenant_1' },
  overrides: Partial<AuthenticatedActor> = {},
) {
  return evaluator.evaluate(actor(role, overrides), permission, context);
}

describe('Sofia Forget RBAC', () => {
  it('allows platform_owner for logical forget', () => {
    expect(evaluate('platform_owner', 'sofia:forget:company', {
      tenantId: 'tenant_1',
      companyId: 'company-1',
    })).toMatchObject({
      allowed: true,
      actorRole: 'platform_owner',
      requiredPermission: 'sofia:forget:company',
    });
  });

  it('denies platform_owner physical delete by safety gate', () => {
    expect(evaluate('platform_owner', 'sofia:forget:physical_delete', {
      tenantId: 'tenant_1',
      physicalDeleteRequested: true,
    })).toMatchObject({
      allowed: false,
      reasonCode: 'RBAC_PHYSICAL_DELETE_BLOCKED',
    });
  });

  it('allows tenant_owner inside tenant', () => {
    expect(evaluate('tenant_owner', 'sofia:forget:customer', {
      tenantId: 'tenant_1',
      companyId: 'company-1',
    })).toMatchObject({
      allowed: true,
      actorRole: 'tenant_owner',
    });
  });

  it('denies tenant_owner outside authorized tenant', () => {
    expect(evaluate('tenant_owner', 'sofia:forget:customer', {
      tenantId: 'tenant_2',
      companyId: 'company-1',
    })).toMatchObject({
      allowed: false,
      reasonCode: 'RBAC_TENANT_MISMATCH',
    });
  });

  it('denies tenant_admin tenant-wide forget', () => {
    expect(evaluate('tenant_admin', 'sofia:forget:tenant', {
      tenantId: 'tenant_1',
      explicitAllowTenantWide: true,
    })).toMatchObject({
      allowed: false,
      reasonCode: 'RBAC_TENANT_WIDE_DENIED',
    });
  });

  it.each(['tenant_owner', 'tenant_admin'] as const)('denies %s platform control-plane permissions', (role) => {
    for (const permission of ['platform:read', 'platform:admin'] as const) {
      expect(evaluate(role, permission, {
        tenantId: 'tenant_1', scope: 'system', systemOperation: true,
      })).toMatchObject({
        allowed: false,
        reasonCode: 'RBAC_PLATFORM_ROLE_REQUIRED',
        permissionScope: 'system',
      });
    }
  });

  it('allows manager when company is compatible', () => {
    expect(evaluate('manager', 'sofia:forget:conversation', {
      tenantId: 'tenant_1',
      companyId: 'company-1',
    })).toMatchObject({
      allowed: true,
      actorRole: 'manager',
      permissionScope: 'company',
    });
  });

  it('denies manager when company is different', () => {
    expect(evaluate('manager', 'sofia:forget:customer', {
      tenantId: 'tenant_1',
      companyId: 'company-2',
    })).toMatchObject({
      allowed: false,
      reasonCode: 'RBAC_COMPANY_MISMATCH',
    });
  });

  it('denies operator and viewer forget permissions', () => {
    expect(evaluate('operator', 'sofia:forget:customer', {
      tenantId: 'tenant_1',
      companyId: 'company-1',
    })).toMatchObject({
      allowed: false,
      reasonCode: 'RBAC_PERMISSION_DENIED',
    });
    expect(evaluate('viewer', 'sofia:forget:customer', {
      tenantId: 'tenant_1',
      companyId: 'company-1',
    })).toMatchObject({
      allowed: false,
      reasonCode: 'RBAC_PERMISSION_DENIED',
    });
  });

  it('denies system actor without systemOperation', () => {
    expect(evaluate('system', 'sofia:forget:module', {
      tenantId: 'tenant_1',
    })).toMatchObject({
      allowed: false,
      reasonCode: 'RBAC_SYSTEM_OPERATION_REQUIRED',
    });
  });

  it('allows system actor for structural safe operation', () => {
    expect(evaluate('system', 'sofia:forget:module', {
      tenantId: 'tenant_1',
      systemOperation: true,
    })).toMatchObject({
      allowed: true,
      actorRole: 'system',
      permissionScope: 'system',
    });
  });

  it('RequestSofiaForgetUseCase uses RBAC decision', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit, new AuthorizeSofiaForgetUseCase(evaluator));
    const result = await useCase.execute(authorizedForgetRequest({
      scope: 'customer',
      companyId: 'company-1',
      customerId: 'customer-1',
      authorization: {
        userId: 'manager-1',
        tenantId: 'tenant_1',
        companyId: 'company-1',
        role: 'manager',
        permissions: ['sofia:forget:customer'],
      },
    }));

    expect(result).toMatchObject({
      success: true,
      status: 'scheduled',
      customerId: 'customer-1',
    });

    const events = await audit.listByTenant('tenant_1');
    expect(events[0]?.payload).toMatchObject({
      requestedBy: 'manager-1',
      actorRole: 'manager',
      permission: 'sofia:forget:customer',
    });
  });

  it('RequestSofiaForgetUseCase denies RBAC mismatch and audit does not leak secrets', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit, new AuthorizeSofiaForgetUseCase(evaluator));
    const result = await useCase.execute(authorizedForgetRequest({
      scope: 'customer',
      companyId: 'company-2',
      customerId: 'customer-1',
      metadataKeys: ['token', 'source'],
      reason: 'token=secret-value email pessoa@example.com',
      authorization: {
        userId: 'manager-1',
        tenantId: 'tenant_1',
        companyId: 'company-1',
        role: 'manager',
        permissions: ['sofia:forget:customer'],
      },
    }));

    expect(result).toMatchObject({
      success: false,
      code: 'RBAC_COMPANY_MISMATCH',
    });

    const serialized = JSON.stringify(await audit.listByTenant('tenant_1'));
    expect(serialized).toContain('RBAC_COMPANY_MISMATCH');
    expect(serialized).toContain('manager');
    expect(serialized).toContain('sofia:forget:customer');
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('pessoa@example.com');
  });
});
