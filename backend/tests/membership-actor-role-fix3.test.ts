import { describe, expect, it } from 'vitest';

import { MembershipPolicy, membershipRoles } from '../api/src/membership/index.js';
import { permissionsForRole } from '../api/src/routes/auth/public-auth.handlers.js';
import { buildAuthenticatedActorFromMembership } from '../api/src/security/auth-context/default-auth-context.provider.js';
import { COMPANY_ROLE_PERMISSIONS, RbacPolicyEvaluator, membershipRoleToActorRole } from '../api/src/security/rbac/index.js';
import { COMPANY_ROLE_PRESETS } from '../api/src/access-control/presets.js';
import { dashboardAccessForMembership } from '../api/src/plugins/public-dashboard.js';

import type { MembershipContext } from '../api/src/membership/index.js';
import type { AuthenticatedActor } from '../api/src/security/index.js';

/*
 * F1-FIX3 item 1 (ALTO, funcional): os papéis de empresa 'sales' (vendedor) e 'financial'
 * (financeiro) existem no mapa de perfis prontos da C1 (COMPANY_ROLE_PRESETS), mas o RBAC grosso
 * não os conhecia: o vínculo era "papel inválido" e membershipRoleToActorRole devolvia o próprio
 * texto, que nenhum ramo do avaliador aceita — negados em tudo. Agora há UM mapa só (papel de
 * vínculo → papel do ator), usado pelo avaliador, pelo contexto de autenticação, pelo login, pela
 * troca de empresa e pelo painel. Papel desconhecido continua negado (falha fechada).
 */

function membership(companyRole: string, tenantRole = 'operator'): MembershipContext {
  return {
    actorId: 'user-1',
    tenantId: 'tenant-1',
    companyId: 'company-1',
    tenantMembership: { tenantId: 'tenant-1', actorId: 'user-1', role: tenantRole, status: 'active' },
    companyMembership: { tenantId: 'tenant-1', companyId: 'company-1', actorId: 'user-1', role: companyRole, status: 'active' },
    tenantRole,
    companyRole,
    status: 'active',
    allowedCompanyIds: ['company-1'],
    allowedBusinessUnitIds: [],
    roles: [tenantRole, companyRole],
  } as unknown as MembershipContext;
}

const actor: AuthenticatedActor = { id: 'user-1', role: 'operator', tenantId: 'tenant-1', companyId: 'company-1', companyIds: ['company-1'] };

function decide(companyRole: string, permission: 'workspace:data:read' | 'workspace:data:write' | 'billing:manage') {
  return new RbacPolicyEvaluator().evaluate(actor, permission, {
    tenantId: 'tenant-1',
    companyId: 'company-1',
    scope: 'company',
    membershipContext: membership(companyRole),
  });
}

describe('F1-FIX3 item 1: papéis de empresa vendedor (sales) e financeiro (financial) no RBAC grosso', () => {
  it('todo papel de vínculo conhecido (inclusive sales e financial) tem papel de ator; nenhum devolve texto cru', () => {
    expect(membershipRoles).toEqual(expect.arrayContaining(['sales', 'financial']));
    for (const role of membershipRoles) {
      const mapped = membershipRoleToActorRole(role);
      expect(mapped, role).toBeDefined();
      expect(['platform_owner', 'tenant_owner', 'tenant_admin', 'manager', 'operator', 'viewer', 'system']).toContain(mapped);
    }
    // Todo papel de empresa que ganha perfil pronto na C1 é um papel de vínculo válido.
    for (const role of Object.keys(COMPANY_ROLE_PRESETS)) {
      expect(membershipRoles, role).toContain(role);
    }
  });

  it('sales e financial viram operador: a primeira barreira deixa ler e gravar na própria empresa (o perfil fino decide o resto)', () => {
    expect(membershipRoleToActorRole('sales')).toBe('operator');
    expect(membershipRoleToActorRole('financial')).toBe('operator');
    for (const role of ['sales', 'financial']) {
      expect(decide(role, 'workspace:data:read'), role).toMatchObject({ allowed: true, actorRole: 'operator' });
      expect(decide(role, 'workspace:data:write'), role).toMatchObject({ allowed: true, actorRole: 'operator' });
      // Nada além do que o operador já tinha.
      expect(decide(role, 'billing:manage'), role).toMatchObject({ allowed: false });
      expect([...permissionsForRole(role)].sort(), role).toEqual([...COMPANY_ROLE_PERMISSIONS.operator].sort());
    }
  });

  it('o vínculo com sales ou financial é válido (antes: MEMBERSHIP_ROLE_INVALID) e o contexto monta o ator operador', () => {
    const policy = new MembershipPolicy();
    for (const role of ['sales', 'financial']) {
      expect(policy.validateContext(membership(role)), role).toEqual({ valid: true });
      const built = buildAuthenticatedActorFromMembership(
        { actorId: 'user-1', tenantId: 'tenant-1', role: 'operator', companyIds: ['company-1'], businessUnitIds: [] } as never,
        membership(role),
      );
      expect(built.role, role).toBe('operator');
    }
    expect([...dashboardAccessForMembership(membership('sales'))].sort()).toEqual([...dashboardAccessForMembership(membership('operator'))].sort());
  });

  it('papel desconhecido continua negado: sem papel de ator, vínculo inválido, sem permissão e sem painel', () => {
    for (const role of ['cobrador', 'SALES', 'admin', '', 'super_admin_fake']) {
      expect(membershipRoleToActorRole(role), role).toBeUndefined();
      expect(decide(role, 'workspace:data:read'), role).toMatchObject({ allowed: false });
      expect(new MembershipPolicy().validateContext(membership(role)), role).toMatchObject({ valid: false, code: 'MEMBERSHIP_ROLE_INVALID' });
      expect(permissionsForRole(role), role).toEqual([]);
      expect(dashboardAccessForMembership(membership(role)).size, role).toBe(0);
    }
  });
});
