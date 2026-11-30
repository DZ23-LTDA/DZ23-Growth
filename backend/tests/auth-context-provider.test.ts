import { describe, expect, it } from 'vitest';

import {
  AuthContextValidationError,
  DefaultAuthContextProvider,
  RbacPolicyEvaluator,
} from '../api/src/security/index.js';

import type { AuthClaims } from '../api/src/security/index.js';

const now = new Date('2026-07-01T23:00:00.000Z');
const nowSeconds = Math.floor(now.getTime() / 1000);

function validClaims(overrides: Partial<AuthClaims> = {}): AuthClaims {
  return {
    userId: 'user-1',
    tenantId: 'tenant_1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    issuedAt: nowSeconds - 60,
    expiresAt: nowSeconds + 3600,
    ...overrides,
  };
}

describe('AuthContextProvider', () => {
  const provider = new DefaultAuthContextProvider();

  it('accepts valid claims and creates auth context', () => {
    const context = provider.fromClaims(validClaims(), now);

    expect(context).toMatchObject({
      actorId: 'user-1',
      tenantId: 'tenant_1',
      role: 'manager',
      companyIds: ['company-1'],
      businessUnitIds: [],
      isPlatformActor: false,
      isSystemActor: false,
    });
  });

  it('rejects malformed business unit claims', () => {
    expect(provider.validateClaims(validClaims({ allowedBusinessUnitIds: ['not-a-uuid'] }), now)).toMatchObject({
      valid: false,
      code: 'AUTH_BUSINESS_UNITS_INVALID',
    });
  });

  it('rejects invalid role', () => {
    const validation = provider.validateClaims(validClaims({
      role: 'super_admin' as AuthClaims['role'],
      allowedRoles: ['manager'],
    }), now);

    expect(validation).toMatchObject({
      valid: false,
      code: 'AUTH_ROLE_INVALID',
    });
  });

  it('rejects expired claims', () => {
    expect(provider.validateClaims(validClaims({
      expiresAt: nowSeconds - 1,
    }), now)).toMatchObject({
      valid: false,
      code: 'AUTH_EXPIRED',
    });
  });

  it('rejects issuedAt in the future', () => {
    expect(provider.validateClaims(validClaims({
      issuedAt: nowSeconds + 1,
    }), now)).toMatchObject({
      valid: false,
      code: 'AUTH_ISSUED_AT_INVALID',
    });
  });

  it('rejects empty tenant and empty user', () => {
    expect(provider.validateClaims(validClaims({ tenantId: '  ' }), now)).toMatchObject({
      valid: false,
      code: 'AUTH_TENANT_REQUIRED',
    });
    expect(provider.validateClaims(validClaims({ userId: '  ' }), now)).toMatchObject({
      valid: false,
      code: 'AUTH_USER_REQUIRED',
    });
  });

  it('rejects platform_owner without explicit platform claim', () => {
    expect(provider.validateClaims(validClaims({
      role: 'platform_owner',
      allowedRoles: ['platform_owner'],
      isPlatformActor: false,
    }), now)).toMatchObject({
      valid: false,
      code: 'AUTH_PLATFORM_CLAIM_REQUIRED',
    });
  });

  it('rejects system without explicit system claim', () => {
    expect(provider.validateClaims(validClaims({
      role: 'system',
      allowedRoles: ['system'],
      isSystemActor: false,
    }), now)).toMatchObject({
      valid: false,
      code: 'AUTH_SYSTEM_CLAIM_REQUIRED',
    });
  });

  it('blocks role escalation when role is not allowed', () => {
    expect(provider.validateClaims(validClaims({
      role: 'tenant_owner',
      allowedRoles: ['manager'],
    }), now)).toMatchObject({
      valid: false,
      code: 'AUTH_ROLE_ESCALATION_DENIED',
    });
  });

  it('rejects company claims outside tenant context', () => {
    expect(provider.validateClaims(validClaims({
      allowedCompanyIds: [{ companyId: 'company-2', tenantId: 'tenant_2' }],
    }), now)).toMatchObject({
      valid: false,
      code: 'AUTH_COMPANY_TENANT_MISMATCH',
    });
  });

  it('creates AuthenticatedActor compatible with RBAC evaluator', () => {
    const context = provider.fromClaims(validClaims(), now);
    const actor = provider.toAuthenticatedActor(context);

    expect(actor).toMatchObject({
      id: 'user-1',
      role: 'manager',
      tenantId: 'tenant_1',
      companyId: 'company-1',
      companyIds: ['company-1'],
    });
  });

  it('integrates generated actor with RbacPolicyEvaluator', () => {
    const context = provider.fromClaims(validClaims(), now);
    const actor = provider.toAuthenticatedActor(context);
    const decision = new RbacPolicyEvaluator().evaluate(actor, 'sofia:forget:customer', {
      tenantId: 'tenant_1',
      companyId: 'company-1',
    });

    expect(decision).toMatchObject({
      allowed: true,
      actorRole: 'manager',
      requiredPermission: 'sofia:forget:customer',
    });
  });

  it('does not leak sensitive claims in validation errors', () => {
    const claims = validClaims({
      userId: 'user-1',
      tenantId: '',
    });

    expect(() => provider.fromClaims(claims, now)).toThrow(AuthContextValidationError);

    try {
      provider.fromClaims(claims, now);
    } catch (error) {
      const serialized = JSON.stringify(error);

      expect(serialized).toContain('AUTH_TENANT_REQUIRED');
      expect(serialized).not.toContain('user-1');
      expect(serialized).not.toContain('company-1');
      expect(serialized).not.toContain('tenant_1');
    }
  });
});
