import { supportsOwnOnly } from './access.types.js';

import type { AccessAction, AccessGrant, AccessResource, EffectiveAccess } from './access.types.js';

/**
 * Avaliador de acesso fino (F1-C2). Função pura: não lê banco nem requisição.
 *
 * Ordem da decisão:
 * 1. `isOwner === true` libera tudo (inclusive escopo e registros de outros).
 * 2. Ação ausente no recurso → `ACCESS_ACTION_DENIED`.
 *    Área da empresa inteira (sem dono por registro, `COMPANY_WIDE_RESOURCES`) só com concessão "só os seus" → `ACCESS_OWN_ONLY`,
 *    com ou sem registro: não há o que separar, e a marca nunca vira acesso à empresa toda.
 * 3. Com registro: concessão só `ownOnly` e `record.ownerId` diferente do ator → `ACCESS_OWN_ONLY`.
 * 4. Com registro, nos recursos financeiros: escopo diferente de `"all"` e o registro sem o campo
 *    (nulo, ausente, vazio ou não texto) ou fora da lista → `ACCESS_SCOPE_DENIED`.
 *
 * Tudo falha FECHADO e nada lança: um `EffectiveAccess` malformado nega em vez de virar erro 500
 * (risco 3 do plano: lançamento antigo sem conta ou centro de custo diante de perfil com escopo).
 * Sem `record`, decide só pela ação; quem lista registros filtra cada um depois (F1-C3).
 */
export interface AccessTarget {
  resource: AccessResource;
  action: AccessAction;
  record?: { ownerId?: string; bankAccountId?: string | null; costCenterId?: string | null };
}

export type AccessDenialCode = 'ACCESS_ACTION_DENIED' | 'ACCESS_OWN_ONLY' | 'ACCESS_SCOPE_DENIED';

export type AccessDecision = { allowed: true } | { allowed: false; code: AccessDenialCode };

/**
 * Recursos em que o escopo vale e quais escopos cada um usa. Conta bancária não tem centro de
 * custo, então só o escopo de conta a restringe (senão um perfil limitado por centro de custo
 * perderia todas as contas).
 */
const SCOPED_RESOURCES: Readonly<Partial<Record<AccessResource, { bankAccount: boolean; costCenter: boolean }>>> = Object.freeze({
  finance_receivables: Object.freeze({ bankAccount: true, costCenter: true }),
  finance_payables: Object.freeze({ bankAccount: true, costCenter: true }),
  bank_accounts: Object.freeze({ bankAccount: true, costCenter: false }),
});

export function decideAccess(actorId: string, access: EffectiveAccess, target: AccessTarget): AccessDecision {
  if (isRecord(access) && access.isOwner === true) return { allowed: true };

  const grants = grantsWithAction(access, target.resource, target.action);
  if (grants.length === 0) return deny('ACCESS_ACTION_DENIED');

  const ownOnly = grants.every((grant) => grant.ownOnly === true);
  if (ownOnly && !supportsOwnOnly(target.resource)) return deny('ACCESS_OWN_ONLY');

  const record = target.record;
  if (record === undefined) return { allowed: true };
  // Registro presente, mas não é objeto: nada a conferir com segurança.
  if (!isRecord(record)) return deny(ownOnly ? 'ACCESS_OWN_ONLY' : 'ACCESS_SCOPE_DENIED');

  // Basta uma concessão sem ownOnly para a ação valer em qualquer registro.
  if (ownOnly && !isOwnRecord(actorId, record.ownerId)) {
    return deny('ACCESS_OWN_ONLY');
  }

  const scoped = SCOPED_RESOURCES[target.resource];
  if (scoped) {
    const scopes = isRecord(access.scopes) ? access.scopes : undefined;
    if (scoped.bankAccount && !withinScope(scopes?.bankAccountIds, record.bankAccountId)) return deny('ACCESS_SCOPE_DENIED');
    if (scoped.costCenter && !withinScope(scopes?.costCenterIds, record.costCenterId)) return deny('ACCESS_SCOPE_DENIED');
  }

  return { allowed: true };
}

function grantsWithAction(access: unknown, resource: AccessResource, action: AccessAction): AccessGrant[] {
  if (!isRecord(access) || !Array.isArray(access.grants)) return [];
  return (access.grants as unknown[]).filter((grant): grant is AccessGrant => isRecord(grant)
    && grant.resource === resource
    && Array.isArray(grant.actions)
    && (grant.actions as unknown[]).includes(action));
}

function isOwnRecord(actorId: unknown, ownerId: unknown): boolean {
  return typeof actorId === 'string' && actorId !== '' && typeof ownerId === 'string' && ownerId === actorId;
}

/** `"all"` libera; lista libera só o id presente nela; qualquer outra coisa (ausente, malformado) nega. */
function withinScope(allowed: unknown, value: unknown): boolean {
  if (allowed === 'all') return true;
  if (!Array.isArray(allowed)) return false;
  if (typeof value !== 'string' || value === '') return false;
  return allowed.includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function deny(code: AccessDenialCode): AccessDecision {
  return { allowed: false, code };
}
