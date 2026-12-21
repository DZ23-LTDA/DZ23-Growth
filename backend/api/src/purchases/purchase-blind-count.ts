import { decideAccess } from '../access-control/access-policy.js';
import { HIDE_ALL_BLIND_SCOPE, NO_BLIND_SCOPE, blindScopeOf } from '../plugins/inventory-blind-count.js';

import type { BlindCount, BlindScope } from '../plugins/inventory-blind-count.js';
import type { PurchaseReadContext, PurchaseScope } from './purchases.types.js';

/**
 * FIX-O14A (R3-M-01, R3-M-02 da revisão independente 3 da F5-J3): a contagem cega (REQ-F5-025) também vale nas leituras de
 * COMPRAS que derivam do saldo — prévia da devolução de compra (disponível do depósito × lote), custo médio ESTIMADO das prévias
 * do recebimento e da entrada por XML, a posição da empresa no 201 do confirm e o custo médio da rota de custos. Mesmo recorte
 * do estoque (`plugins/inventory-blind-count.ts`): enquanto houver contagem cega ativa, quem NÃO aprova inventário (o dono e
 * quem aprova veem tudo) não recebe o número; a contagem em QUALQUER depósito da empresa esconde a quantidade da empresa.
 *
 * Aqui o recorte vem do contexto do serviço (perfil efetivo já resolvido pelo plugin), não do `request`: a regra é a mesma de
 * `seesBlindCounts` (dono ou `inventory.approve`).
 */
export type { BlindCount, BlindScope };
export { NO_BLIND_SCOPE };

/** Porta das contagens cegas ativas de TODOS os depósitos da empresa (Postgres: `postgresCompanyBlindCounts`). */
export type PurchaseBlindCountsReader<Tx> = (tx: Tx, scope: PurchaseScope) => Promise<BlindCount[]>;

/** Quem vê a quantidade mesmo com contagem cega: o dono e quem aprova inventário. */
export function seesPurchaseBlindCounts(ctx: Pick<PurchaseReadContext, 'actorId' | 'access'>): boolean {
  return ctx.access.isOwner === true || decideAccess(ctx.actorId, ctx.access, { resource: 'inventory', action: 'approve' }).allowed;
}

/**
 * O recorte de quem pede, na transação de quem chama (só leitura, RLS do dz23_app). Falha FECHADA (FIX-O12B): sem a porta
 * (`undefined`/`null`), quem não aprova recebe tudo oculto (`HIDE_ALL_BLIND_SCOPE`), nunca o número.
 */
export async function purchaseBlindScope<Tx>(tx: Tx, ctx: Pick<PurchaseReadContext, 'actorId' | 'access' | 'scope'>,
  reader: PurchaseBlindCountsReader<Tx> | null | undefined): Promise<BlindScope> {
  if (seesPurchaseBlindCounts(ctx)) return NO_BLIND_SCOPE;
  if (typeof reader !== 'function') return HIDE_ALL_BLIND_SCOPE;
  return blindScopeOf(await reader(tx, { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId }));
}

/** Tira os campos listados do objeto e marca `blindCount: true` quando `hide` (o resto segue igual). */
export function hideBlindFields<T extends object, K extends keyof T & string>(item: T, hide: boolean, fields: readonly K[]):
  T | (Omit<T, K> & Partial<Pick<T, K>> & { blindCount: true }) {
  if (!hide) return item;
  const hidden = new Set<string>(fields);
  return { ...Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([field]) => !hidden.has(field))) as Omit<T, K> & Partial<Pick<T, K>>, blindCount: true };
}
