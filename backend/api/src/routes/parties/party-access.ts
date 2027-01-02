import { decideAccess } from '../../access-control/access-policy.js';
import { assertRecordDecision } from '../../access-control/record-access.js';

import type { AccessDenialCode, AccessTarget } from '../../access-control/access-policy.js';
import type { AccessAction, AccessResource, EffectiveAccess } from '../../access-control/access.types.js';
import type { PartyDocument, PartyDocumentSearchPolicy, PartyEditReach, PartyRole } from '../../parties/index.js';

/**
 * F2-B3: quem vê, cria, edita e exclui cada pessoa. Função pura (não lê banco nem requisição) sobre
 * o avaliador da F1 (`decideAccess`), que já trata dono, "só os seus" e acesso malformado (nega).
 *
 * Papel → recurso de acesso: cliente → `customers`; fornecedor e transportadora → `suppliers`.
 *   - ver     = `view` em ALGUM recurso dos papéis da pessoa;
 *   - criar   = `create` em TODOS os recursos dos papéis pedidos;
 *   - editar  = `edit` em TODOS os recursos dos papéis que ela tem e dos que ganha;
 *   - excluir = `delete` em TODOS os recursos dos papéis.
 * O dono do cadastro (`ownerId`) vai como registro: concessão "só os seus" vale só para o próprio.
 * Pessoa sem papel nenhum (estado que o banco recusa) não é vista nem alterada (falha fechada).
 */
export const PARTY_ROLE_RESOURCES: Readonly<Record<PartyRole, AccessResource>> = Object.freeze({
  customer: 'customers',
  supplier: 'suppliers',
  carrier: 'suppliers',
});

/** Ordem estável: customers antes de suppliers. */
const RESOURCE_ORDER: readonly AccessResource[] = ['customers', 'suppliers'];

export type PartyAccessSubject = {
  readonly roles: readonly PartyRole[];
  readonly ownerId: string;
};

export type PartyAccessDecision =
  | { allowed: true }
  | { allowed: false; code: AccessDenialCode; target: AccessTarget };

export function accessResourcesForRoles(roles: readonly PartyRole[]): AccessResource[] {
  const wanted = new Set(roles.map((role) => PARTY_ROLE_RESOURCES[role]).filter((resource) => resource !== undefined));
  return RESOURCE_ORDER.filter((resource) => wanted.has(resource));
}

function target(resource: AccessResource, action: AccessAction, ownerId: string): AccessTarget {
  return { resource, action, record: { ownerId } };
}

function denied(code: AccessDenialCode, resource: AccessResource, action: AccessAction): PartyAccessDecision {
  return { allowed: false, code, target: { resource, action } };
}

/** Todos os recursos precisam permitir a ação; nega pelo primeiro que recusar. */
function requireAll(actorId: string, access: EffectiveAccess, resources: readonly AccessResource[], action: AccessAction, ownerId: string): PartyAccessDecision {
  if (resources.length === 0) return ownerOrDeny(access, action);
  for (const resource of resources) {
    const decision = decideAccess(actorId, access, target(resource, action, ownerId));
    if (!decision.allowed) return denied(decision.code, resource, action);
  }
  return { allowed: true };
}

/** Pessoa sem papel: só o dono do perfil passa (como no avaliador da F1). */
function ownerOrDeny(access: EffectiveAccess, action: AccessAction): PartyAccessDecision {
  if (typeof access === 'object' && access !== null && access.isOwner === true) return { allowed: true };
  return denied('ACCESS_ACTION_DENIED', 'customers', action);
}

export function decidePartyView(actorId: string, access: EffectiveAccess, party: PartyAccessSubject): PartyAccessDecision {
  const resources = accessResourcesForRoles(party.roles);
  if (resources.length === 0) return ownerOrDeny(access, 'view');
  let first: PartyAccessDecision | null = null;
  for (const resource of resources) {
    const decision = decideAccess(actorId, access, target(resource, 'view', party.ownerId));
    if (decision.allowed) return { allowed: true };
    first ??= denied(decision.code, resource, 'view');
  }
  return first!;
}

/** Aplica a decisão sobre uma pessoa já lida pela regra única dos registros: quem não a vê recebe o 404 da rota. */
export function assertPartyDecision(actorId: string, access: EffectiveAccess, party: PartyAccessSubject, decision: PartyAccessDecision, notFound: () => Error): void {
  if (decision.allowed) return;
  assertRecordDecision({ decision, target: decision.target, visible: () => decidePartyView(actorId, access, party).allowed, notFound });
}

export function decidePartyCreate(actorId: string, access: EffectiveAccess, roles: readonly PartyRole[]): PartyAccessDecision {
  return requireAll(actorId, access, accessResourcesForRoles(roles), 'create', actorId);
}

export function decidePartyEdit(actorId: string, access: EffectiveAccess, party: PartyAccessSubject, gainedRoles: readonly PartyRole[] = []): PartyAccessDecision {
  if (party.roles.length === 0) return ownerOrDeny(access, 'edit');
  return requireAll(actorId, access, accessResourcesForRoles([...party.roles, ...gainedRoles]), 'edit', party.ownerId);
}

export function decidePartyDelete(actorId: string, access: EffectiveAccess, party: PartyAccessSubject): PartyAccessDecision {
  return requireAll(actorId, access, accessResourcesForRoles(party.roles), 'delete', party.ownerId);
}

export type PartyListScope =
  | { mode: 'all' }
  | { mode: 'own'; ownerId: string }
  | { mode: 'denied'; code: AccessDenialCode; target: AccessTarget };

/**
 * Lista de um papel: `all` (dono do perfil, ou `view` sem "só os seus" no recurso do papel), `own`
 * (só concessões "só os seus": a lista e o total saem filtrados pelo dono no repositório) ou
 * `denied` (403, nunca lista vazia).
 */
export function partyListScope(actorId: string, access: EffectiveAccess, role: PartyRole): PartyListScope {
  const resource = PARTY_ROLE_RESOURCES[role];
  if (!decideAccess(actorId, access, { resource, action: 'view' }).allowed) {
    return { mode: 'denied', code: 'ACCESS_ACTION_DENIED', target: { resource, action: 'view' } };
  }
  if (access.isOwner === true) return { mode: 'all' };
  const viewGrants = access.grants.filter((grant) => grant.resource === resource && grant.actions.includes('view'));
  return viewGrants.some((grant) => grant.ownOnly !== true) ? { mode: 'all' } : { mode: 'own', ownerId: actorId };
}

/**
 * F2-FIX2 (LGPD): onde o CPF pode casar na busca — o alcance de `edit` em cada recurso de pessoas,
 * perguntado ao próprio avaliador da F1 (registro de outro dono → `all`; só o do próprio → `own`).
 * Mesmo critério da máscara (`shouldMaskPartyDocument`): quem vê o CPF mascarado não o acha pela busca.
 */
export function partyDocumentSearchPolicy(actorId: string, access: EffectiveAccess): PartyDocumentSearchPolicy {
  const reach = (resource: AccessResource): PartyEditReach => {
    const foreign = decideAccess(actorId, access, target(resource, 'edit', `${actorId}\u0000outro-dono`));
    if (foreign.allowed) return 'all';
    return decideAccess(actorId, access, target(resource, 'edit', actorId)).allowed ? 'own' : 'none';
  };
  return { actorId, customers: reach('customers'), suppliers: reach('suppliers') };
}

/** `***.456.789-**`: só os 6 dígitos do meio (11 dígitos já normalizados). */
export function maskPartyCpf(value: string): string {
  const digits = value.replace(/\D/gu, '');
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}

/** CPF de pessoa que quem vê não pode editar sai mascarado (LGPD: mínimo necessário). CNPJ não é dado pessoal. */
export function shouldMaskPartyDocument(
  actorId: string,
  access: EffectiveAccess,
  party: PartyAccessSubject & { readonly document?: PartyDocument | undefined },
): boolean {
  if (party.document?.kind !== 'cpf') return false;
  return !decidePartyEdit(actorId, access, party).allowed;
}
