import type { MembershipRole } from './membership.types.js';

/**
 * Papel efetivo de um vínculo (F0-C4): a mesma regra para o login, o GET /api/auth/me e o
 * avaliador RBAC. Dono e administrador do inquilino valem em toda empresa do inquilino; papel de
 * plataforma e de sistema não muda; nos demais casos vale o papel da empresa (ou o do inquilino,
 * quando não há empresa no contexto).
 */
export function effectiveMembershipRole<T extends string = MembershipRole>(tenantRole: T, companyRole?: T): T {
  if (tenantRole === 'platform_owner' || tenantRole === 'system') return tenantRole;
  if (tenantRole === 'tenant_owner' || tenantRole === 'tenant_admin') return tenantRole;
  return companyRole ?? tenantRole;
}
