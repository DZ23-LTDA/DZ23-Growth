import { effectiveMembershipRole } from '../context/effective-role.js';

import type { MembershipRole, MembershipStatus } from '../context/index.js';

/**
 * DEC-64 (F0-G, achado A1 da revisão focada): quem pode convidar, trocar papel e
 * suspender/revogar membros de uma empresa.
 *
 * - Só dono ou administrador gerencia membros: tenant_owner, tenant_admin,
 *   company_owner, company_admin (e o platform_owner do suporte). Gerente, operador,
 *   leitor, advogado e contador NÃO (antes bastava `workspace:data:write`, que o
 *   operador tem: ele se promovia a administrador).
 * - Ninguém atribui papel acima do próprio. Administrador pode convidar outro
 *   administrador (papel igual, não acima).
 * - Ninguém altera (troca de papel, suspensão, revogação) quem tem papel igual ou
 *   acima do próprio. Exceção: o dono, que pode alterar quem tem papel igual ao dele
 *   — na prática nunca outro dono, porque dono é papel protegido nesta rota.
 * - A empresa nunca fica sem dono ou administrador ativo (último admin não sai).
 *
 * O papel considerado é o efetivo (effectiveMembershipRole, DEC-50): dono e
 * administrador do inquilino valem em toda empresa do inquilino.
 */

const ROLE_RANK: Readonly<Record<MembershipRole, number>> = {
  viewer: 10,
  accountant: 20,
  lawyer: 20,
  operator: 30,
  sales: 30,
  financial: 30,
  manager: 40,
  company_admin: 60,
  tenant_admin: 70,
  company_owner: 80,
  tenant_owner: 90,
  system: 100,
  platform_owner: 100,
};

const MEMBER_MANAGER_ROLES = new Set<MembershipRole>([
  'tenant_owner',
  'tenant_admin',
  'company_owner',
  'company_admin',
  'platform_owner',
]);

const OWNER_ROLES = new Set<MembershipRole>(['tenant_owner', 'company_owner', 'platform_owner']);

/** Papéis que mantêm a empresa administrável (contam para "último admin"). */
export const COMPANY_ADMIN_ROLES: ReadonlySet<MembershipRole> = new Set<MembershipRole>([
  'tenant_owner',
  'tenant_admin',
  'company_owner',
  'company_admin',
]);

export type MemberManagementDenial = {
  allowed: false;
  code: 'USER_MANAGEMENT_FORBIDDEN' | 'USER_PLATFORM_ROLE_NOT_ASSIGNABLE' | 'USER_ROLE_ABOVE_ACTOR' | 'USER_MEMBER_RANK_PROTECTED' | 'USER_LAST_ADMIN_REQUIRED';
  statusCode: 403 | 409;
  message: string;
};
export type MemberManagementDecision = { allowed: true } | MemberManagementDenial;

const ALLOWED: MemberManagementDecision = { allowed: true };

export function membershipRoleRank(role: MembershipRole): number {
  return ROLE_RANK[role] ?? 0;
}

/** O ator (papel efetivo) pode gerenciar membros da empresa? */
export function canManageMembers(actorRole: MembershipRole): MemberManagementDecision {
  return MEMBER_MANAGER_ROLES.has(actorRole)
    ? ALLOWED
    : deny('USER_MANAGEMENT_FORBIDDEN', 403, 'Only owners and administrators can manage company members.');
}

/**
 * ADM-SEP: papéis da plataforma DZ23. Nunca nascem de convite nem de troca de papel de inquilino,
 * nem quando quem pede é o próprio dono da plataforma: o dono só é criado pelo fluxo próprio
 * (platform/initial-owner). Defesa em profundidade além do esquema das rotas.
 */
export const PLATFORM_MEMBERSHIP_ROLES: ReadonlySet<MembershipRole> = new Set<MembershipRole>(['platform_owner', 'system']);

/** O ator pode dar este papel (convite ou troca)? Nunca papel de plataforma; nunca acima do próprio. */
export function canAssignRole(actorRole: MembershipRole, role: MembershipRole): MemberManagementDecision {
  if (PLATFORM_MEMBERSHIP_ROLES.has(role)) {
    return deny('USER_PLATFORM_ROLE_NOT_ASSIGNABLE', 403, 'Platform roles cannot be assigned from a company.');
  }
  const managing = canManageMembers(actorRole);
  if (!managing.allowed) return managing;
  return membershipRoleRank(role) <= membershipRoleRank(actorRole)
    ? ALLOWED
    : deny('USER_ROLE_ABOVE_ACTOR', 403, 'You cannot assign a role above your own.');
}

/** O ator pode alterar (papel ou status) este membro? Só quem está abaixo; o dono também iguais. */
export function canChangeMember(actorRole: MembershipRole, targetRole: MembershipRole): MemberManagementDecision {
  const managing = canManageMembers(actorRole);
  if (!managing.allowed) return managing;
  const actorRank = membershipRoleRank(actorRole);
  const targetRank = membershipRoleRank(targetRole);
  const allowed = OWNER_ROLES.has(actorRole) ? targetRank <= actorRank : targetRank < actorRank;
  return allowed
    ? ALLOWED
    : deny('USER_MEMBER_RANK_PROTECTED', 403, 'You cannot change a member whose role is equal to or above your own.');
}

/**
 * A empresa continua com pelo menos um dono/administrador ativo depois da mudança?
 * `remainingAdmins` = quantos OUTROS membros ativos têm papel efetivo de dono/admin.
 */
export function keepsCompanyAdministrable(input: {
  targetEffectiveRoleBefore: MembershipRole;
  targetEffectiveRoleAfter: MembershipRole;
  statusBefore: MembershipStatus;
  statusAfter: MembershipStatus;
  remainingAdmins: number;
}): MemberManagementDecision {
  const wasAdmin = input.statusBefore === 'active' && COMPANY_ADMIN_ROLES.has(input.targetEffectiveRoleBefore);
  const staysAdmin = input.statusAfter === 'active' && COMPANY_ADMIN_ROLES.has(input.targetEffectiveRoleAfter);
  if (!wasAdmin || staysAdmin || input.remainingAdmins > 0) return ALLOWED;
  return deny('USER_LAST_ADMIN_REQUIRED', 409, 'The company must keep at least one active owner or administrator.');
}

/**
 * F0-G2 item 4: outros membros que mantêm a empresa administrável. Conta só quem tem vínculo
 * ATIVO na empresa E no inquilino (sem vínculo de inquilino ativo a pessoa nem entra) e papel
 * efetivo de dono/admin. O alvo da mudança fica de fora. O repositório do Postgres faz a mesma
 * conta numa única consulta (membership.database-client.ts), dentro da trava da mudança.
 */
export function countOtherActiveAdmins(input: {
  targetActorId: string;
  members: ReadonlyArray<{ actorId: string; role: string; status: string }>;
  tenantMemberships: ReadonlyArray<{ actorId: string; role: string; status: string }>;
}): number {
  const activeTenantRole = new Map(input.tenantMemberships
    .filter((membership) => membership.status === 'active')
    .map((membership) => [membership.actorId, membership.role]));
  return input.members.filter((member) => {
    if (member.actorId === input.targetActorId || member.status !== 'active') return false;
    const tenantRole = activeTenantRole.get(member.actorId);
    if (!tenantRole) return false;
    return COMPANY_ADMIN_ROLES.has(effectiveMembershipRole(tenantRole, member.role) as MembershipRole);
  }).length;
}

/** Papéis de inquilino que tornam a pessoa dona/admin em TODA empresa do inquilino (DEC-50). */
export const TENANT_ADMIN_ROLES: ReadonlySet<MembershipRole> = new Set<MembershipRole>(['tenant_owner', 'tenant_admin']);

/**
 * F0-G3 item 3: recusa de mudança no vínculo de INQUILINO que deixaria alguma empresa sem
 * dono/admin ativo. Mesmo código e status da recusa na empresa (409 USER_LAST_ADMIN_REQUIRED).
 */
export class LastAdminRequiredError extends Error {
  readonly code = 'USER_LAST_ADMIN_REQUIRED';
  readonly statusCode = 409;

  constructor() {
    super('The company must keep at least one active owner or administrator.');
    this.name = 'LastAdminRequiredError';
  }
}

/** A mudança no vínculo de inquilino PODE tirar o papel de dono/admin? (só então pega a trava) */
export function tenantChangeMayDropAdmin(patch: { role?: string; status?: string }): boolean {
  return (patch.status !== undefined && patch.status !== 'active')
    || (patch.role !== undefined && !TENANT_ADMIN_ROLES.has(patch.role as MembershipRole));
}

function deny(code: MemberManagementDenial['code'], statusCode: MemberManagementDenial['statusCode'], message: string): MemberManagementDenial {
  return { allowed: false, code, statusCode, message };
}
