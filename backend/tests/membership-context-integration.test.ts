import { describe, expect, it } from 'vitest';

import {
  DefaultAuthContextProvider,
  RbacPolicyEvaluator,
  buildAuthenticatedActorFromMembership,
} from '../api/src/security/index.js';
import { TenantResolver, createTenantContext } from '../api/src/tenant/index.js';

import type { AuthClaims, AuthenticatedActor } from '../api/src/security/index.js';
import type { MembershipContext } from '../api/src/membership/index.js';

const now = new Date('2026-07-01T23:00:00.000Z');
const nowSeconds = Math.floor(now.getTime() / 1000);
const businessUnitId = '22222222-2222-4222-8222-222222222222';

function claims(overrides: Partial<AuthClaims> = {}): AuthClaims {
  return {
    userId: 'actor-1',
    tenantId: 'tenant-1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant-1' }],
    issuedAt: nowSeconds - 60,
    expiresAt: nowSeconds + 3600,
    ...overrides,
  };
}

function membership(overrides: Partial<MembershipContext> = {}): MembershipContext {
  return {
    actorId: 'actor-1',
    tenantId: 'tenant-1',
    companyId: 'company-1',
    tenantMembership: {
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      role: 'tenant_admin',
      status: 'active',
    },
    companyMembership: {
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      companyId: 'company-1',
      role: 'manager',
      status: 'active',
    },
    tenantRole: 'tenant_admin',
    companyRole: 'manager',
    status: 'active',
    allowedCompanyIds: ['company-1'],
    allowedBusinessUnitIds: [businessUnitId],
    roles: ['tenant_admin', 'manager'],
    ...overrides,
  };
}

// F0-C4: papel efetivo = papel de dono/admin do inquilino quando houver; senão, o da empresa.
// Para provar que o papel da empresa reduz a autoridade, o vínculo de inquilino aqui é operador.
function companyScopedMembership(overrides: Partial<MembershipContext> = {}): MembershipContext {
  const base = membership();
  return membership({
    tenantMembership: { ...base.tenantMembership, role: 'operator' },
    tenantRole: 'operator',
    roles: ['operator', 'manager'],
    ...overrides,
  });
}

describe('Membership context integration', () => {
  const provider = new DefaultAuthContextProvider();

  it('creates an actor from valid membership context', () => {
    const authContext = provider.fromClaims(claims(), now, { membershipContext: companyScopedMembership() });
    const actor = provider.toAuthenticatedActor(authContext);

    expect(authContext).toMatchObject({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      role: 'manager',
      membershipRole: 'manager',
      companyIds: ['company-1'],
    });
    expect(actor).toMatchObject({
      id: 'actor-1',
      role: 'manager',
      tenantId: 'tenant-1',
      companyId: 'company-1',
      companyIds: ['company-1'],
      membershipRole: 'manager',
    });
  });

  it('reduces JWT role when membership is lower authority', () => {
    const authContext = provider.fromClaims(claims({
      role: 'tenant_owner',
      allowedRoles: ['tenant_owner'],
    }), now, { membershipContext: companyScopedMembership({ companyRole: 'manager' }) });

    expect(authContext.role).toBe('manager');
    expect(provider.toAuthenticatedActor(authContext).role).toBe('manager');
  });

  it('F0-C4: tenant_admin keeps tenant authority inside a company but never becomes tenant_owner', () => {
    const authContext = provider.fromClaims(claims({
      role: 'tenant_owner',
      allowedRoles: ['tenant_owner'],
    }), now, { membershipContext: membership({ companyRole: 'manager' }) });
    const actor = provider.toAuthenticatedActor(authContext);

    expect(authContext.role).toBe('tenant_admin');
    expect(new RbacPolicyEvaluator().evaluate(actor, 'sofia:forget:tenant', {
      tenantId: 'tenant-1',
      explicitAllowTenantWide: true,
    })).toMatchObject({ allowed: false, actorRole: 'tenant_admin', reasonCode: 'RBAC_TENANT_WIDE_DENIED' });
  });

  it('denies company outside membership', () => {
    const validation = provider.validateClaims(claims({
      allowedCompanyIds: [{ companyId: 'company-2', tenantId: 'tenant-1' }],
    }), now, { membershipContext: membership() });

    expect(validation).toMatchObject({
      valid: false,
      code: 'AUTH_MEMBERSHIP_COMPANY_DENIED',
    });
  });

  it('uses the session claim and live membership intersection for business units', () => {
    const authContext = provider.fromClaims(claims({ allowedBusinessUnitIds: [businessUnitId] }), now, {
      membershipContext: membership(),
    });

    expect(authContext.businessUnitIds).toEqual([businessUnitId]);
    expect(provider.toAuthenticatedActor(authContext).businessUnitIds).toEqual([businessUnitId]);
  });

  it('denies a business unit claim absent from the live membership', () => {
    expect(provider.validateClaims(claims({
      allowedBusinessUnitIds: ['33333333-3333-4333-8333-333333333333'],
    }), now, { membershipContext: membership() })).toMatchObject({
      valid: false,
      code: 'AUTH_BUSINESS_UNIT_MEMBERSHIP_DENIED',
    });
  });

  it('RBAC denies a business unit outside membership without widening company access', () => {
    const authContext = provider.fromClaims(claims({ allowedBusinessUnitIds: [businessUnitId] }), now, {
      membershipContext: membership(),
    });
    const actor = provider.toAuthenticatedActor(authContext);

    expect(new RbacPolicyEvaluator().evaluate(actor, 'workspace:data:read', {
      tenantId: 'tenant-1', companyId: 'company-1', businessUnitId,
    })).toMatchObject({ allowed: true });
    expect(new RbacPolicyEvaluator().evaluate(actor, 'workspace:data:read', {
      tenantId: 'tenant-1', companyId: 'company-1', businessUnitId: '33333333-3333-4333-8333-333333333333',
    })).toMatchObject({ allowed: false, reasonCode: 'RBAC_MEMBERSHIP_BUSINESS_UNIT_DENIED' });
  });

  it('denies tenant divergence between claims and membership', () => {
    const validation = provider.validateClaims(claims({ tenantId: 'tenant-2' }), now, {
      membershipContext: membership(),
    });

    expect(validation).toMatchObject({
      valid: false,
      code: 'AUTH_COMPANY_TENANT_MISMATCH',
    });
  });

  it('RBAC uses membership role instead of escalated JWT role', () => {
    const authContext = provider.fromClaims(claims({
      role: 'tenant_owner',
      allowedRoles: ['tenant_owner'],
    }), now, { membershipContext: companyScopedMembership({ companyRole: 'manager' }) });
    const actor = provider.toAuthenticatedActor(authContext);
    const decision = new RbacPolicyEvaluator().evaluate(actor, 'sofia:forget:tenant', {
      tenantId: 'tenant-1',
      explicitAllowTenantWide: true,
    });

    expect(decision).toMatchObject({
      allowed: false,
      actorRole: 'manager',
      reasonCode: 'RBAC_TENANT_WIDE_DENIED',
    });
  });

  it('TenantResolver uses membership companies when provided', () => {
    const actor: AuthenticatedActor = {
      id: 'actor-1',
      role: 'manager',
      tenantId: 'tenant-1',
      companyIds: ['company-1'],
    };
    const result = new TenantResolver().resolveFromAuthenticatedActor(actor, {
      companyId: 'company-2',
      membershipContext: membership({
        companyId: 'company-2',
        allowedCompanyIds: ['company-1', 'company-2'],
        companyMembership: {
          actorId: 'actor-1',
          tenantId: 'tenant-1',
          companyId: 'company-2',
          role: 'manager',
          status: 'active',
        },
      }),
    });

    expect(result).toMatchObject({
      success: true,
      context: {
        identity: {
          tenantId: 'tenant-1',
          companyId: 'company-2',
        },
        policy: {
          allowedCompanyIds: ['company-1', 'company-2'],
        },
      },
    });
  });

  it('denies actor without membership when membership is required', () => {
    expect(provider.validateClaims(claims(), now, { requireMembership: true })).toMatchObject({
      valid: false,
      code: 'AUTH_MEMBERSHIP_REQUIRED',
    });
  });

  it('platform_owner without special membership does not gain cross-tenant access', () => {
    const authContext = provider.fromClaims(claims({
      role: 'platform_owner',
      allowedRoles: ['platform_owner'],
      isPlatformActor: true,
    }), now, { membershipContext: membership({ tenantRole: 'tenant_admin', companyRole: undefined }) });
    const actor = provider.toAuthenticatedActor(authContext);
    const decision = new RbacPolicyEvaluator().evaluate(actor, 'sofia:forget:company', {
      tenantId: 'tenant-2',
      companyId: 'company-1',
    });

    expect(actor.role).toBe('tenant_admin');
    expect(decision).toMatchObject({
      allowed: false,
      reasonCode: 'RBAC_MEMBERSHIP_TENANT_MISMATCH',
    });
  });

  it('buildAuthenticatedActorFromMembership validates actor and tenant consistency', () => {
    const authContext = provider.fromClaims(claims(), now, { membershipContext: membership() });

    expect(() => buildAuthenticatedActorFromMembership(authContext, membership({ actorId: 'other-actor' })))
      .toThrow(/Membership actor/u);
    expect(() => buildAuthenticatedActorFromMembership(authContext, membership({ tenantId: 'tenant-2' })))
      .toThrow(/Membership tenant/u);
  });

  it('TenantContext can still be created from membership-derived actor', () => {
    const authContext = provider.fromClaims(claims(), now, { membershipContext: membership() });
    const actor = provider.toAuthenticatedActor(authContext);
    const tenantContext = createTenantContext({
      identity: {
        tenantId: actor.tenantId!,
        actorId: actor.id,
        actorRole: actor.role,
        companyId: actor.companyId,
      },
      scope: 'company',
      source: 'authenticated_actor',
      actor,
      policy: {
        allowedCompanyIds: actor.companyIds ?? [],
      },
    });

    expect(tenantContext.identity).toMatchObject({
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      companyId: 'company-1',
      actorRole: 'manager',
    });
  });
});
