/**
 * F5-B2 — R-F5-08 (ADR-0007 §2.3 "Quem vê custo"): custo médio, valor do estoque, valor de movimento e último custo de
 * compra aparecem SÓ para quem tem `inventory.edit`, `purchases.view` ou leitura do financeiro (`finance_payables.view`,
 * `finance_receivables.view` ou `bank_accounts.view`). Quem tem só `inventory.view` (vendedor, técnico, operador de caixa)
 * vê quantidade (saldo, disponível, reservado, lote, validade), nunca custo: o SERVIDOR omite os campos de valor (não é a
 * tela que esconde) e a prévia mostra "custo: sem permissão".
 *
 * Toda leitura que devolve estoque usa `canViewInventoryCost` para decidir e `withoutCostFields` para cortar. F2 (telas),
 * B5/B6 (prévias), C2/C3 (estimativas) e o kardex consomem estas duas funções.
 */
import type { EffectiveAccess } from '../../access-control/access.types.js';

const COST_GRANTS: ReadonlyArray<readonly [string, string]> = [
  ['inventory', 'edit'],
  ['purchases', 'view'],
  ['finance_payables', 'view'],
  ['finance_receivables', 'view'],
  ['bank_accounts', 'view'],
];

/** Texto da prévia/tela no lugar do custo para quem não pode ver. */
export const COST_HIDDEN_LABEL = 'custo: sem permissão';

/** Campos de custo que o servidor omite para quem não pode ver. */
export const INVENTORY_COST_FIELDS = [
  'valueCents', 'stockValueCents', 'averageUnitCost', 'costDifferenceCents', 'lastPurchaseCostCents', 'companyValueCents',
  'estimatedValueCents', 'resultingValueCents', 'previousValueCents', 'costUnknown',
] as const;

/** Pode ver custo? Dono sempre; senão, alguma das concessões da R-F5-08 ("só os seus" também conta: o custo não é do registro). */
export function canViewInventoryCost(access: Pick<EffectiveAccess, 'isOwner' | 'grants'> | null | undefined): boolean {
  if (!access) return false;
  if (access.isOwner === true) return true;
  return access.grants.some((grant) => COST_GRANTS.some(([resource, action]) => grant.resource === resource && grant.actions.some((granted) => granted === action)));
}

/** Tira os campos de custo de um objeto (raso) quando a pessoa não pode ver custo. */
export function withoutCostFields<T extends Record<string, unknown>>(value: T, canViewCost: boolean): T {
  if (canViewCost) return value;
  const copy: Record<string, unknown> = { ...value };
  for (const field of INVENTORY_COST_FIELDS) delete copy[field];
  return copy as T;
}
