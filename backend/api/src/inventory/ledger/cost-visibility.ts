/**
 * F5-B2 — R-F5-08 (ADR-0007 §2.3 "Quem vê custo"): custo médio, valor do estoque, valor de movimento e último custo de
 * compra aparecem SÓ para quem tem `inventory.edit`, `purchases.view` ou leitura do financeiro (`finance_payables.view`,
 * `finance_receivables.view` ou `bank_accounts.view`, só sem "só os seus" — R-F5-20). Quem tem só `inventory.view` (vendedor,
 * técnico, operador de caixa; o `finance_receivables.view` "só os seus" do vendedor não conta)
 * vê quantidade (saldo, disponível, reservado, lote, validade), nunca custo: o SERVIDOR omite os campos de valor (não é a
 * tela que esconde) e a prévia mostra "custo: sem permissão".
 *
 * Toda leitura que devolve estoque usa `canViewInventoryCost` para decidir e `withoutCostFields` para cortar. F2 (telas),
 * B5/B6 (prévias), C2/C3 (estimativas) e o kardex consomem estas duas funções.
 */
import type { EffectiveAccess } from '../../access-control/access.types.js';

/**
 * Concessões da R-F5-08. `companyWideOnly`: F5-J2E (Ruling R-F5-20) — a leitura do financeiro só dá custo quando a concessão
 * NÃO é "só os seus" (o vendedor pronto tem `finance_receivables.view` "só os seus" e por isso não vê custo). As outras
 * concessões continuam valendo também "só os seus" (o custo não é do registro).
 */
const COST_GRANTS: ReadonlyArray<{ readonly resource: string; readonly action: string; readonly companyWideOnly: boolean }> = [
  { resource: 'inventory', action: 'edit', companyWideOnly: false },
  { resource: 'purchases', action: 'view', companyWideOnly: false },
  { resource: 'finance_payables', action: 'view', companyWideOnly: true },
  { resource: 'finance_receivables', action: 'view', companyWideOnly: true },
  { resource: 'bank_accounts', action: 'view', companyWideOnly: true },
];

/** Texto da prévia/tela no lugar do custo para quem não pode ver. */
export const COST_HIDDEN_LABEL = 'custo: sem permissão';

/** Campos de custo que o servidor omite para quem não pode ver. */
export const INVENTORY_COST_FIELDS = [
  'valueCents', 'stockValueCents', 'averageUnitCost', 'costDifferenceCents', 'lastPurchaseCostCents', 'companyValueCents',
  'estimatedValueCents', 'resultingValueCents', 'previousValueCents', 'costUnknown',
] as const;

/**
 * Pode ver custo? Dono sempre; senão, alguma das concessões da R-F5-08. `inventory.edit` e `purchases.view` contam também
 * "só os seus"; a leitura do financeiro só conta sem "só os seus" (R-F5-20).
 */
export function canViewInventoryCost(access: Pick<EffectiveAccess, 'isOwner' | 'grants'> | null | undefined): boolean {
  if (!access) return false;
  if (access.isOwner === true) return true;
  return access.grants.some((grant) => COST_GRANTS.some(({ resource, action, companyWideOnly }) =>
    grant.resource === resource && grant.actions.some((granted) => granted === action) && !(companyWideOnly && grant.ownOnly === true)));
}

/**
 * F5-J2D (triagem I2): o custo CADASTRADO do catálogo (`costPriceCents` do item e das variantes) segue a mesma R-F5-08, e
 * quem edita produtos (`products.edit`, também "só os seus") também vê — precisa ler o custo que edita. Quem só vê produtos
 * (vendedor, operador de caixa, técnico) não recebe o custo: o servidor omite a chave.
 */
export function canViewCatalogCost(access: Pick<EffectiveAccess, 'isOwner' | 'grants'> | null | undefined): boolean {
  if (canViewInventoryCost(access)) return true;
  return access?.grants.some((grant) => grant.resource === 'products' && grant.actions.some((granted) => granted === 'edit')) ?? false;
}

type WithCatalogCost = { costPriceCents?: number | null; variants?: ReadonlyArray<{ costPriceCents?: number | null }> };

/** Tira `costPriceCents` do item e de cada variante (cópia; o original não muda) quando a pessoa não pode ver o custo. */
export function withoutCatalogCost<T extends WithCatalogCost>(item: T, canViewCost: boolean): T {
  if (canViewCost) return item;
  const { costPriceCents: _cost, ...rest } = item;
  const copy: Record<string, unknown> = { ...rest };
  if (Array.isArray(item.variants)) {
    copy.variants = item.variants.map((variant) => {
      const { costPriceCents: _variantCost, ...variantRest } = variant;
      return variantRest;
    });
  }
  return copy as T;
}

/** Tira os campos de custo de um objeto (raso) quando a pessoa não pode ver custo. */
export function withoutCostFields<T extends Record<string, unknown>>(value: T, canViewCost: boolean): T {
  if (canViewCost) return value;
  const copy: Record<string, unknown> = { ...value };
  for (const field of INVENTORY_COST_FIELDS) delete copy[field];
  return copy as T;
}
