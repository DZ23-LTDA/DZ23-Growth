import { decideAccess } from '../access-control/access-policy.js';

import type { AccessDecision, AccessDenialCode, AccessTarget } from '../access-control/access-policy.js';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { SalesRecordAction } from './sales.service.js';

/**
 * F2-C4: quem vê e mexe em cada documento de venda. Função pura sobre o avaliador da F1
 * (`decideAccess`): tudo no recurso `sales`; o dono do documento (`ownerId` = usuário do vendedor,
 * senão quem criou) vai como registro, então concessão "só os seus" vale só para os próprios.
 * Escopo de conta bancária e centro de custo não se aplica a `sales` (só ao título no financeiro).
 */
export function salesRecordTarget(ownerId: string, action: SalesRecordAction | 'approve'): AccessTarget {
  return { resource: 'sales', action, record: { ownerId } };
}

export function decideSalesRecord(actorId: string, access: EffectiveAccess, ownerId: string, action: SalesRecordAction): AccessDecision {
  return decideAccess(actorId, access, salesRecordTarget(ownerId, action));
}

/** `sales.approve` em qualquer documento: desconto acima da alçada e liberar limite de crédito. */
export function canApproveSales(actorId: string, access: EffectiveAccess): boolean {
  return decideAccess(actorId, access, { resource: 'sales', action: 'approve' }).allowed;
}

/** SEG-13: `sales.approve` da empresa inteira (não só do que é da pessoa): decide sobre a venda de outra pessoa. */
export function canApproveCompanySales(actorId: string, access: EffectiveAccess): boolean {
  return decideAccess(actorId, access, { resource: 'sales', action: 'approve', record: {} }).allowed;
}

export type SalesListScope =
  | { mode: 'all' }
  | { mode: 'own'; ownerId: string }
  | { mode: 'denied'; code: AccessDenialCode; target: AccessTarget };

/**
 * Lista: `all` (dono do perfil, ou `view` sem "só os seus"), `own` (só concessões "só os seus": a
 * lista E o total saem filtrados pelo dono no repositório, nunca filtrados depois da página) ou
 * `denied` (403, nunca lista vazia).
 */
export function salesListScope(actorId: string, access: EffectiveAccess): SalesListScope {
  if (!decideAccess(actorId, access, { resource: 'sales', action: 'view' }).allowed) {
    return { mode: 'denied', code: 'ACCESS_ACTION_DENIED', target: { resource: 'sales', action: 'view' } };
  }
  if (access.isOwner === true) return { mode: 'all' };
  const grants = access.grants.filter((grant) => grant.resource === 'sales' && grant.actions.includes('view'));
  return grants.some((grant) => grant.ownOnly !== true) ? { mode: 'all' } : { mode: 'own', ownerId: actorId };
}

/**
 * F2-FIX3 (achado 6): escopo de conta bancária e centro de custo do perfil para a venda — o mesmo
 * critério do Financeiro da F1 (`decideAccess`, `withinScope`): dono vê tudo; o perfil, as listas
 * dele (`"all"` = sem limite); escopo ausente ou malformado nega tudo (falha fechada).
 */
export function salesFinanceScopes(access: EffectiveAccess): { bankAccountIds: 'all' | string[]; costCenterIds: 'all' | string[] } {
  if (access?.isOwner === true) return { bankAccountIds: 'all', costCenterIds: 'all' };
  const scopes = access?.scopes as unknown;
  const pick = (value: unknown): 'all' | string[] => {
    if (value === 'all') return 'all';
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id !== '') : [];
  };
  if (!scopes || typeof scopes !== 'object') return { bankAccountIds: [], costCenterIds: [] };
  const record = scopes as { bankAccountIds?: unknown; costCenterIds?: unknown };
  return { bankAccountIds: pick(record.bankAccountIds), costCenterIds: pick(record.costCenterIds) };
}
