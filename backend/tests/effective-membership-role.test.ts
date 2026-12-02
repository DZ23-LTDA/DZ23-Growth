import { describe, expect, it } from 'vitest';

import { effectiveMembershipRole } from '../api/src/membership/index.js';
import { permissionsForRole, profileOnboardingRole } from '../api/src/routes/auth/public-auth.handlers.js';
import { RbacPolicyEvaluator, requirePermission } from '../api/src/security/index.js';
import { dashboardAccessForMembership } from '../api/src/plugins/public-dashboard.js';

import type { MembershipContext, MembershipRole } from '../api/src/membership/index.js';
import type { AuthenticatedActor } from '../api/src/security/index.js';
import type { FastifyRequest } from 'fastify';

/*
 * F0-C4 (achado da C3): o login devolvia effectiveRole=tenant_owner com billing:manage, mas
 * GET /api/auth/me devolvia company_owner sem billing:manage para o MESMO dono, e o avaliador
 * RBAC rebaixava o dono do inquilino a manager assim que havia empresa no contexto — o dono não
 * conseguia gerenciar a própria assinatura (billing:manage exige escopo de empresa).
 * Regra única: papel de inquilino de dono/admin vale em toda empresa do inquilino; senão, o papel
 * da empresa (ou o do inquilino, sem empresa).
 */
function membership(tenantRole: MembershipRole, companyRole?: MembershipRole): MembershipContext {
  return {
    actorId: 'owner-1',
    tenantId: 'tenant-1',
    companyId: 'company-1',
    tenantMembership: { id: 'tm-1', tenantId: 'tenant-1', userId: 'owner-1', role: tenantRole, status: 'active' },
    tenantRole,
    ...(companyRole ? { companyRole } : {}),
    status: 'active',
    allowedCompanyIds: ['company-1'],
    roles: companyRole ? [tenantRole, companyRole] : [tenantRole],
  } as MembershipContext;
}

const owner: AuthenticatedActor = { id: 'owner-1', role: 'tenant_owner', tenantId: 'tenant-1', companyId: 'company-1', companyIds: ['company-1'] };

describe('papel efetivo coerente entre login, /api/auth/me e RBAC (F0-C4)', () => {
  it.each([
    ['tenant_owner', 'company_owner', 'tenant_owner'],
    ['tenant_admin', 'manager', 'tenant_admin'],
    ['tenant_owner', undefined, 'tenant_owner'],
    ['operator', 'company_owner', 'company_owner'],
    ['viewer', 'operator', 'operator'],
    ['operator', undefined, 'operator'],
    ['platform_owner', 'company_owner', 'platform_owner'],
  ] as const)('%s + %s => %s', (tenantRole, companyRole, expected) => {
    expect(effectiveMembershipRole(tenantRole, companyRole)).toBe(expected);
  });

  it('o mesmo dono recebe billing:manage no login e no /me (mesma regra de papel)', () => {
    const role = effectiveMembershipRole('tenant_owner', 'company_owner');
    expect(permissionsForRole(role)).toContain('billing:manage');
    expect(profileOnboardingRole('tenant_owner', 'company_owner')).toBe(role);
  });

  it('o dono do inquilino gerencia a assinatura da empresa com a empresa no contexto', () => {
    const decision = new RbacPolicyEvaluator().evaluate(owner, 'billing:manage', {
      tenantId: 'tenant-1',
      companyId: 'company-1',
      scope: 'company',
      membershipContext: membership('tenant_owner', 'company_owner'),
    });
    expect(decision).toMatchObject({ allowed: true, actorRole: 'tenant_owner' });
  });

  it('não eleva quem é só operador no inquilino, mesmo com papel de dono declarado no token', () => {
    const decision = new RbacPolicyEvaluator().evaluate(owner, 'billing:manage', {
      tenantId: 'tenant-1',
      companyId: 'company-1',
      scope: 'company',
      membershipContext: membership('operator', 'operator'),
    });
    expect(decision).toMatchObject({ allowed: false });
  });

  // F0-C4b item 16: admin do inquilino com papel MENOR na empresa (viewer) passa pelo guarda HTTP
  // (requirePermission, que injeta o membershipContext da requisição) e vê o painel inteiro.
  it('tenant_admin com papel viewer na empresa passa por requirePermission e vê o painel inteiro', () => {
    const admin: AuthenticatedActor = { id: 'owner-1', role: 'tenant_admin', tenantId: 'tenant-1', companyId: 'company-1', companyIds: ['company-1'] };
    const request = { authenticated: true, actor: admin, membershipContext: membership('tenant_admin', 'viewer') } as unknown as FastifyRequest;
    for (const permission of ['billing:manage', 'billing:read'] as const) {
      expect(() => requirePermission(request, permission, { tenantId: 'tenant-1', companyId: 'company-1', scope: 'company' }), permission).not.toThrow();
    }
    expect([...dashboardAccessForMembership(membership('tenant_admin', 'viewer'), 'tenant_admin')]).toEqual([
      'customers', 'opportunities', 'sales', 'finance', 'tasks', 'automations', 'whatsapp', 'modules',
    ]);
    expect([...dashboardAccessForMembership(membership('tenant_admin', 'viewer'))]).toContain('finance');
  });

  it('viewer de inquilino com papel viewer na empresa continua recusado no guarda HTTP', () => {
    const viewer: AuthenticatedActor = { id: 'owner-1', role: 'viewer', tenantId: 'tenant-1', companyId: 'company-1', companyIds: ['company-1'] };
    const request = { authenticated: true, actor: viewer, membershipContext: membership('viewer', 'viewer') } as unknown as FastifyRequest;
    expect(() => requirePermission(request, 'billing:manage', { tenantId: 'tenant-1', companyId: 'company-1', scope: 'company' })).toThrow();
    expect([...dashboardAccessForMembership(membership('viewer', 'viewer'), 'viewer')]).not.toContain('finance');
  });
});
