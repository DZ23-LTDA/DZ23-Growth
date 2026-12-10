import { decideAccess } from '../../access-control/access-policy.js';

import type { AccessAction, AccessResource, EffectiveAccess } from '../../access-control/access.types.js';
import type { FinanceDirection } from '../../../../shared/src/finance.js';
import type { DocumentAggregate, SettlementRow, TitleList, TitleRow, TitleVisibility } from './ledger.types.js';

/**
 * F3-B5: o que um perfil enxerga dos títulos (contas a receber e a pagar). Usado pela API de títulos
 * (B5) e por quem soma títulos e razão para uma pessoa (fluxo B6, DRE B7, cobranças E1). Falha fechada:
 *
 * - recurso pela direção: receber → `finance_receivables`, pagar → `finance_payables`;
 * - "só os seus": quando TODA concessão da ação no recurso é "só os seus", só as parcelas cujo dono é o
 *   ator (`ownerId`); uma concessão livre basta para ver tudo;
 * - escopo de centro de custo: o documento só aparece se TODO o rateio estiver em centros visíveis; rateio
 *   sem centro conta como FORA de um escopo restrito;
 * - escopo de conta: some a parcela cuja conta esperada está fora — na lista E no detalhe (F3-FIX3: antes o
 *   detalhe mostrava a parcela com a conta trocada por `null`); baixas em conta fora do escopo somem; a ação
 *   nelas dá 403 (`FINANCE_SCOPE_DENIED`); documento com TODA parcela em conta fora → 404, como na lista;
 * - "só os seus" no detalhe (F3-FIX3): só as parcelas do ator e as baixas delas (depois da troca de dono, a
 *   parcela paga que ficou com o dono antigo não aparece para o novo, nem o contrário);
 * - dono da empresa (`isOwner`) vê tudo. Perfil sem a ação no recurso → `null` (não vê nada).
 * - escopo malformado (nem `'all'` nem lista) vira lista vazia: não vê nada restrito.
 */

export type TitleResource = Extract<AccessResource, 'finance_receivables' | 'finance_payables'>;

export const TITLE_RESOURCES: Readonly<Record<FinanceDirection, TitleResource>> = Object.freeze({
  receber: 'finance_receivables',
  pagar: 'finance_payables',
});

export function titleResourceOf(direction: FinanceDirection): TitleResource {
  return TITLE_RESOURCES[direction];
}

/** Lista do escopo: `'all'` libera; lista (minúsculas, sem vazios); qualquer outra coisa → lista vazia. */
function scopeList(value: unknown): readonly string[] | 'all' {
  if (value === 'all') return 'all';
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.toLowerCase()))];
}

function grantsOf(access: EffectiveAccess, resource: AccessResource, action: AccessAction) {
  return Array.isArray(access?.grants)
    ? access.grants.filter((grant) => grant && grant.resource === resource && Array.isArray(grant.actions) && grant.actions.includes(action))
    : [];
}

/**
 * Visibilidade de um perfil para a ação (`view` por padrão) nos títulos de uma direção. `null` = o perfil
 * não tem a ação nesse recurso.
 */
export function titleVisibilityFor(actorId: string, access: EffectiveAccess, direction: FinanceDirection, action: AccessAction = 'view'): TitleVisibility | null {
  if (access && access.isOwner === true) return { costCenterIds: 'all', bankAccountIds: 'all' };
  const grants = grantsOf(access, titleResourceOf(direction), action);
  if (grants.length === 0) return null;
  const ownOnly = grants.every((grant) => grant.ownOnly === true);
  return {
    ...(ownOnly ? { ownerId: actorId } : {}),
    costCenterIds: scopeList(access.scopes?.costCenterIds),
    bankAccountIds: scopeList(access.scopes?.bankAccountIds),
  };
}

/** Visibilidade das duas direções (para listas sem direção e somas de fluxo/DRE). */
export function titleVisibilities(actorId: string, access: EffectiveAccess, action: AccessAction = 'view'): Record<FinanceDirection, TitleVisibility | null> {
  return { receber: titleVisibilityFor(actorId, access, 'receber', action), pagar: titleVisibilityFor(actorId, access, 'pagar', action) };
}

/** `true` quando a visão é restrita (dono, centro ou conta): somas de relatório devolvem `partial: true`. */
export function isRestrictedVisibility(visibility: TitleVisibility | null): boolean {
  return visibility === null || visibility.ownerId !== undefined || visibility.costCenterIds !== 'all' || visibility.bankAccountIds !== 'all';
}

/** As duas visões são iguais (dá para listar as duas direções numa consulta só). */
export function sameVisibility(left: TitleVisibility, right: TitleVisibility): boolean {
  const list = (value: readonly string[] | 'all') => (value === 'all' ? 'all' : [...value].sort().join('\u0000'));
  return left.ownerId === right.ownerId && list(left.costCenterIds) === list(right.costCenterIds) && list(left.bankAccountIds) === list(right.bankAccountIds);
}

export function isCostCenterVisible(costCenterId: string | null | undefined, visibility: TitleVisibility): boolean {
  if (visibility.costCenterIds === 'all') return true;
  return typeof costCenterId === 'string' && costCenterId !== '' && visibility.costCenterIds.includes(costCenterId.toLowerCase());
}

export function isAccountVisible(bankAccountId: string | null | undefined, visibility: TitleVisibility): boolean {
  if (visibility.bankAccountIds === 'all') return true;
  return typeof bankAccountId === 'string' && bankAccountId !== '' && visibility.bankAccountIds.includes(bankAccountId.toLowerCase());
}

/** Rateio todo em centros visíveis (rateio sem centro = fora de um escopo restrito). */
export function allocationsVisible(allocations: ReadonlyArray<{ costCenterId: string | null }>, visibility: TitleVisibility): boolean {
  if (visibility.costCenterIds === 'all') return true;
  return allocations.length > 0 && allocations.every((allocation) => isCostCenterVisible(allocation.costCenterId, visibility));
}

/** Parcela visível: dono (em "só os seus"), centro do rateio e conta esperada (sem conta esperada passa). */
export function installmentVisible(installment: { ownerId: string; expectedBankAccountId: string | null }, allocations: ReadonlyArray<{ costCenterId: string | null }>,
  visibility: TitleVisibility): boolean {
  if (visibility.ownerId !== undefined && installment.ownerId !== visibility.ownerId) return false;
  if (!allocationsVisible(allocations, visibility)) return false;
  return installment.expectedBankAccountId === null || isAccountVisible(installment.expectedBankAccountId, visibility);
}

/** Linha da lista visível (a mesma regra do repositório; serve de segunda conferência e para a memória). */
export function titleRowVisible(row: Pick<TitleRow, 'ownerId' | 'expectedBankAccountId' | 'costCenterIds'> & { hasAllocationWithoutCenter?: boolean },
  visibility: TitleVisibility): boolean {
  if (visibility.ownerId !== undefined && row.ownerId !== visibility.ownerId) return false;
  if (visibility.costCenterIds !== 'all') {
    if (row.hasAllocationWithoutCenter === true || row.costCenterIds.length === 0) return false;
    if (!row.costCenterIds.every((id) => isCostCenterVisible(id, visibility))) return false;
  }
  return row.expectedBankAccountId === null || isAccountVisible(row.expectedBankAccountId, visibility);
}

/** A conta esperada da parcela não a esconde (sem conta esperada passa). */
function expectedAccountVisible(installment: { expectedBankAccountId: string | null }, visibility: TitleVisibility): boolean {
  return installment.expectedBankAccountId === null || isAccountVisible(installment.expectedBankAccountId, visibility);
}

/**
 * O documento aparece para o perfil? Rateio todo no escopo de centro; em "só os seus", o ator é dono do
 * documento ou de alguma parcela dele; com escopo de conta, ao menos uma parcela tem a conta esperada visível
 * (ou nenhuma) — F3-FIX3: documento com todas as parcelas em conta fora do escopo é 404, como na lista.
 */
export function documentVisible(aggregate: Pick<DocumentAggregate, 'document' | 'allocations' | 'installments'>, visibility: TitleVisibility): boolean {
  if (!allocationsVisible(aggregate.allocations, visibility)) return false;
  if (visibility.bankAccountIds !== 'all' && aggregate.installments.length > 0
    && !aggregate.installments.some((row) => expectedAccountVisible(row, visibility))) return false;
  if (visibility.ownerId === undefined) return true;
  return aggregate.document.ownerId === visibility.ownerId || aggregate.installments.some((row) => row.ownerId === visibility.ownerId);
}

/** Baixa visível: a conta dela está no escopo; o estorno segue a baixa original (mesma conta). */
export function settlementVisible(settlement: Pick<SettlementRow, 'bankAccountId'>, visibility: TitleVisibility): boolean {
  return isAccountVisible(settlement.bankAccountId, visibility);
}

/**
 * Detalhe para o perfil (F3-FIX3, a mesma regra da lista): só as parcelas visíveis — do ator em "só os seus"
 * e com a conta esperada no escopo — e só as baixas dessas parcelas em conta do escopo. Não muda o resto
 * (valores da parcela continuam os do banco).
 */
export function redactDocument<T extends Pick<DocumentAggregate, 'installments' | 'settlements'>>(aggregate: T, visibility: TitleVisibility): T {
  if (visibility.bankAccountIds === 'all' && visibility.ownerId === undefined) return aggregate;
  const installments = aggregate.installments.filter((row) => (visibility.ownerId === undefined || row.ownerId === visibility.ownerId)
    && expectedAccountVisible(row, visibility));
  const shown = new Set(installments.map((row) => row.id));
  return {
    ...aggregate,
    installments,
    settlements: aggregate.settlements.filter((row) => shown.has(row.installmentId) && settlementVisible(row, visibility)),
  };
}

/**
 * Junta listas de direções diferentes (cada uma com a visão do perfil para a sua direção). Cada lista
 * traz as PRIMEIRAS linhas dela (pelo menos `page × pageSize`, na ordem do repositório: vencimento,
 * depois lançamento); a junção é estável por vencimento (empate: a ordem das listas). Totais e
 * quantidade somam as listas inteiras.
 */
export function mergeTitleLists(lists: readonly TitleList[], window: { page: number; pageSize: number }): TitleList {
  const merged: TitleRow[] = [];
  const cursors = lists.map(() => 0);
  const wanted = window.page * window.pageSize;
  while (merged.length < wanted) {
    let pick = -1;
    for (let index = 0; index < lists.length; index += 1) {
      const candidate = lists[index]!.items[cursors[index]!];
      if (!candidate) continue;
      if (pick < 0 || candidate.dueDate < lists[pick]!.items[cursors[pick]!]!.dueDate) pick = index;
    }
    if (pick < 0) break;
    merged.push(lists[pick]!.items[cursors[pick]!]!);
    cursors[pick]! += 1;
  }
  const sum = (field: keyof TitleList['sums']) => lists.reduce((total, list) => total + list.sums[field], 0);
  return {
    items: merged.slice((window.page - 1) * window.pageSize, wanted),
    total: lists.reduce((total, list) => total + list.total, 0),
    sums: { amountCents: sum('amountCents'), paidCents: sum('paidCents'), openCents: sum('openCents'), overdueCents: sum('overdueCents') },
  };
}

export type TitleActionDecision = { allowed: true } | { allowed: false; code: 'ACCESS_ACTION_DENIED' | 'ACCESS_OWN_ONLY' };

/**
 * Decide a ação do ator sobre um título da direção: sem a ação no recurso → `ACCESS_ACTION_DENIED`; só
 * concessões "só os seus" e o dono é outro → `ACCESS_OWN_ONLY`. Centro e conta NÃO entram aqui: o rateio
 * tem vários centros (que `decideAccess` não cobre) e são conferidos pela visibilidade (404) e pelo
 * serviço (`FINANCE_SCOPE_DENIED`). Sem `record`, só a ação.
 */
export function decideTitleAction(actorId: string, access: EffectiveAccess, direction: FinanceDirection, action: AccessAction,
  record?: { ownerId: string }): TitleActionDecision {
  const general = decideAccess(actorId, access, { resource: titleResourceOf(direction), action });
  if (!general.allowed) return { allowed: false, code: 'ACCESS_ACTION_DENIED' };
  if (access?.isOwner === true || record === undefined) return { allowed: true };
  const grants = grantsOf(access, titleResourceOf(direction), action);
  if (grants.every((grant) => grant.ownOnly === true) && !(actorId !== '' && record.ownerId === actorId)) return { allowed: false, code: 'ACCESS_OWN_ONLY' };
  return { allowed: true };
}
