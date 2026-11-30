import { describe, expect, it } from 'vitest';

import { RbacPolicyEvaluator } from '../api/src/security/index.js';

import type {
  ActorRole,
  AuthenticatedActor,
  Permission,
  RbacPolicyContext,
} from '../api/src/security/index.js';

const evaluator = new RbacPolicyEvaluator();
const platformPermissions = ['platform:read', 'platform:admin'] as const satisfies readonly Permission[];

function actor(role: ActorRole): AuthenticatedActor {
  return {
    id: `${role}-actor`,
    role,
    tenantId: 'tenant-1',
    companyId: 'company-1',
    companyIds: ['company-1'],
  };
}

function systemContext(overrides: Partial<RbacPolicyContext> = {}): RbacPolicyContext {
  return {
    tenantId: 'tenant-1',
    scope: 'system',
    systemOperation: true,
    ...overrides,
  };
}

describe('RBAC platform control-plane boundary', () => {
  it.each(['tenant_owner', 'tenant_admin', 'manager', 'operator', 'viewer'] as const)(
    'denies every platform permission to %s',
    (role) => {
      for (const permission of platformPermissions) {
        expect(evaluator.evaluate(actor(role), permission, systemContext())).toMatchObject({
          allowed: false,
          reasonCode: 'RBAC_PLATFORM_ROLE_REQUIRED',
          requiredPermission: permission,
          permissionScope: 'system',
        });
      }
    },
  );

  it('allows platform permissions to a platform owner', () => {
    for (const permission of platformPermissions) {
      expect(evaluator.evaluate(actor('platform_owner'), permission, systemContext())).toMatchObject({
        allowed: true,
        actorRole: 'platform_owner',
        requiredPermission: permission,
        permissionScope: 'system',
      });
    }
  });

  it('allows an explicitly marked internal system operation', () => {
    for (const permission of platformPermissions) {
      expect(evaluator.evaluate(actor('system'), permission, systemContext())).toMatchObject({
        allowed: true,
        actorRole: 'system',
        requiredPermission: permission,
        permissionScope: 'system',
      });
    }
  });

  it('denies a system principal without explicit internal-operation authorization', () => {
    for (const permission of platformPermissions) {
      expect(evaluator.evaluate(actor('system'), permission, systemContext({ systemOperation: false }))).toMatchObject({
        allowed: false,
        reasonCode: 'RBAC_SYSTEM_OPERATION_REQUIRED',
        requiredPermission: permission,
        permissionScope: 'system',
      });
    }
  });

  it('does not widen tenant roles when the caller supplies a system scope', () => {
    expect(evaluator.evaluate(actor('tenant_owner'), 'workspace:data:write', systemContext())).toMatchObject({
      allowed: true,
      actorRole: 'tenant_owner',
    });
    expect(evaluator.evaluate(actor('tenant_admin'), 'billing:read', {
      tenantId: 'tenant-1',
      companyId: 'company-1',
      scope: 'company',
    })).toMatchObject({
      allowed: true,
      actorRole: 'tenant_admin',
      permissionScope: 'company',
    });
  });
});
