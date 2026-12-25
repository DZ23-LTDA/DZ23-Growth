import { adjustByBp } from '../../../shared/src/money.js';

import { assertDate, isWithinValidity } from './pricing-validation.js';
import { PricingError } from './pricing.types.js';

import type { PriceListRule, PricingCatalogItem } from './pricing.types.js';

export type UnitPriceSource = 'lista_item' | 'lista_percentual' | 'variacao' | 'item';

/**
 * F2-C1: preço unitário de um item (regra pura, sem banco).
 *
 * Precedência:
 *   1. item da lista com a variação pedida;
 *   2. item da lista sem variação;
 *   3. percentual da lista (só na lista percentual) sobre o preço da variação, ou do item quando a
 *      variação não tem preço próprio — NBR 5891 sobre o preço final (empate → par), por `adjustByBp` (money.ts; o mesmo
 *      do reajuste em lote do catálogo: F3-FIX9, L-11);
 *   4. preço da variação;
 *   5. preço do item.
 * A lista inteira é ignorada quando está inativa, fora da validade (inclusiva) em `on`, ou não
 * vale para o tipo do item (`produtos` = produto e kit; `servicos` = serviço).
 * Variação que não é do item → `PRICING_VARIANT_NOT_FOUND`; `on` fora de AAAA-MM-DD → `PRICING_DATE_INVALID`.
 */
export function resolveUnitPrice(input: {
  item: PricingCatalogItem;
  variantId?: string;
  priceList?: PriceListRule | null;
  on: string;
}): { unitPriceCents: number; source: UnitPriceSource } {
  const { item, variantId, priceList, on } = input;
  assertDate(on);
  const variant = variantId === undefined ? undefined : item.variants.find((candidate) => candidate.id === variantId);
  if (variantId !== undefined && !variant) throw new PricingError('PRICING_VARIANT_NOT_FOUND');

  const list = priceList && listApplies(priceList, item, on) ? priceList : null;
  if (list) {
    if (variantId !== undefined) {
      const forVariant = list.items.find((entry) => entry.itemId === item.id && entry.variantId === variantId);
      if (forVariant) return { unitPriceCents: forVariant.priceCents, source: 'lista_item' };
    }
    const forItem = list.items.find((entry) => entry.itemId === item.id && entry.variantId === undefined);
    if (forItem) return { unitPriceCents: forItem.priceCents, source: 'lista_item' };
    if (list.kind === 'percentual' && list.adjustmentBp !== undefined) {
      const base = variant?.salePriceCents ?? item.salePriceCents;
      return { unitPriceCents: adjustByBp(base, list.adjustmentBp), source: 'lista_percentual' };
    }
  }
  if (variant?.salePriceCents !== undefined) return { unitPriceCents: variant.salePriceCents, source: 'variacao' };
  return { unitPriceCents: item.salePriceCents, source: 'item' };
}

function listApplies(list: PriceListRule, item: PricingCatalogItem, on: string): boolean {
  if (!list.active || !isWithinValidity(on, list.validFrom, list.validTo)) return false;
  if (list.appliesTo === 'todos') return true;
  return list.appliesTo === 'servicos' ? item.type === 'servico' : item.type !== 'servico';
}
