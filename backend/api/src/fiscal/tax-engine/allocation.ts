/**
 * F4-C3 (ADR-0004 §2.5): valor do item e rateio do cabeçalho.
 *
 * - Valor do item = `multiplyQuantity(unitCents, quantity)` (NBR 5891).
 * - Frete, seguro, outras despesas e desconto do cabeçalho rateados nos itens por `allocateProportionally` (maior
 *   resto; empate → menor índice), peso = valor do item depois do desconto do próprio item. O rateio não arredonda:
 *   a soma das partes é sempre exatamente o valor do cabeçalho.
 */

import { allocateProportionally, multiplyQuantity } from '../../../../shared/src/money.js';

export interface HeaderAmounts {
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  discountCents: number;
}

export interface ItemAmounts {
  grossCents: number;
  /** Desconto incondicional do próprio item. */
  discountCents: number;
}

export interface AllocatedItem {
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  discountCents: number;
}

/** Valor bruto do item (preço × quantidade, NBR 5891). */
export function itemGrossCents(unitCents: number, quantity: string): number {
  return multiplyQuantity(unitCents, quantity);
}

/** Rateia o cabeçalho nos itens. Soma das partes = cabeçalho, em cada componente. */
export function allocateHeader(items: readonly ItemAmounts[], header: HeaderAmounts): AllocatedItem[] {
  const weights = items.map((item) => item.grossCents - item.discountCents);
  const share = (total: number) => (total === 0 ? items.map(() => 0) : allocateProportionally(total, weights));
  const freight = share(header.freightCents);
  const insurance = share(header.insuranceCents);
  const other = share(header.otherCents);
  const discount = share(header.discountCents);
  return items.map((_, index) => ({
    freightCents: freight[index]!,
    insuranceCents: insurance[index]!,
    otherCents: other[index]!,
    discountCents: discount[index]!,
  }));
}
