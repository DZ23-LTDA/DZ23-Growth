/**
 * F5-E1: totais da OS no servidor (nunca no navegador).
 *   item = divideRoundHalfEven(qtdMilésimos × preçoCentavos, 1000) − desconto (NBR 5891; empate → par)
 *   OS   = Σ itens
 * Tudo em BigInt por dentro; o resultado é inteiro seguro de centavos. O banco confere a mesma conta no CHECK
 * `service_order_items_total_check` e a soma no gatilho adiado `trg_service_orders_total_matches_items`.
 */
import { assertSafeCents, sumCents } from '../../../../shared/src/money.js';
import { MAX_QTY_MILLI } from '../../../../shared/src/quantity.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { ServiceOrderError } from '../service-order.errors.js';

/** Maior preço/desconto unitário aceito (bigint do banco cabe muito mais; isto evita total fora do inteiro seguro). */
const MAX_UNIT_CENTS = 99_999_999_999;

function isNonNegativeInteger(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

export function itemTotalCents(input: { qtyMilli: number; unitPriceCents: number; discountCents: number }): number {
  if (!isNonNegativeInteger(input.qtyMilli, MAX_QTY_MILLI) || input.qtyMilli === 0
    || !isNonNegativeInteger(input.unitPriceCents, MAX_UNIT_CENTS) || !isNonNegativeInteger(input.discountCents, MAX_UNIT_CENTS)) {
    throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field: 'quantidade, preço ou desconto' });
  }
  const gross = divideRoundHalfEven(BigInt(input.qtyMilli) * BigInt(input.unitPriceCents), 1000n);
  const total = gross - BigInt(input.discountCents);
  if (total < 0n) throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field: 'desconto', grossCents: Number(gross) });
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new ServiceOrderError('SERVICE_ORDER_TOTAL_INVALID');
  return assertSafeCents(Number(total));
}

export function orderTotalCents(items: ReadonlyArray<{ totalCents: number }>): number {
  try {
    return sumCents(items.map((item) => item.totalCents));
  } catch {
    throw new ServiceOrderError('SERVICE_ORDER_TOTAL_INVALID');
  }
}
