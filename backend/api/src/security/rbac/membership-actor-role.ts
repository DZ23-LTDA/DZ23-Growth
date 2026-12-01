import type { MembershipRole } from '../../membership/context/membership.types.js';
import type { ActorRole } from './rbac.types.js';

/**
 * F1-FIX3 item 1: papel do vínculo (inquilino/empresa) → papel do ator no RBAC grosso. UM mapa só,
 * usado pelo avaliador, pelo contexto de autenticação, pelo login, pela troca de empresa e pelo
 * painel (antes eram cinco cópias, e nenhuma conhecia 'sales' nem 'financial': devolviam o próprio
 * texto, que nenhum ramo do avaliador aceita).
 *
 * O RBAC grosso é só a primeira barreira; o que cada perfil vê de fato é decidido pelo controle de
 * acesso fino (perfis da C1). Por isso vendedor e financeiro valem como operador aqui.
 *
 * Papel desconhecido devolve `undefined`: quem chama NEGA (falha fechada), nunca rebaixa nem eleva.
 */
const MEMBERSHIP_ACTOR_ROLES: Readonly<Record<MembershipRole, ActorRole>> = Object.freeze({
  platform_owner: 'platform_owner',
  system: 'system',
  tenant_owner: 'tenant_owner',
  tenant_admin: 'tenant_admin',
  company_owner: 'manager',
  company_admin: 'manager',
  manager: 'manager',
  operator: 'operator',
  sales: 'operator',
  financial: 'operator',
  accountant: 'operator',
  lawyer: 'operator',
  viewer: 'viewer',
});

export function membershipRoleToActorRole(role: string | null | undefined): ActorRole | undefined {
  if (typeof role !== 'string' || !Object.prototype.hasOwnProperty.call(MEMBERSHIP_ACTOR_ROLES, role)) {
    return undefined;
  }
  return MEMBERSHIP_ACTOR_ROLES[role as MembershipRole];
}
