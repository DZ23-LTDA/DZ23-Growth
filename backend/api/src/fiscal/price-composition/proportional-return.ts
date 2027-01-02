/**
 * R27-A2 (plano, seção 4.5; LC 214/2025, art. 12, § 7º, e art. 17): devolução parcial pelos valores da operação original.
 *
 * Cada componente devolve pelo ACUMULADO: NBR 5891(valor × devolvido até agora ÷ vendido) menos o que já voltou. A última
 * devolução fecha o centavo, em qualquer ordem. Nada é recalculado com alíquota nova.
 */

import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { PriceCompositionError } from './composition.types.js';

/** Valores gravados da linha original, em centavos. */
export interface ReturnComponents {
  netCents: number;
  cbsCents: number;
  ibsUfCents: number;
  ibsMunCents: number;
  /** IPI e ICMS-ST cobrados, quando a venda os somou. */
  otherOnTopCents?: number;
  icmsCents?: number;
  baseCents?: number;
}

/**
 * Parte devolvida. `payableCents` (o abatimento do cliente) é a soma das partes que ele pagou, nunca um rateio à parte.
 * As três quantidades na MESMA unidade inteira (milésimos; com 4 casas, décimos de milésimo): só a proporção importa.
 */
export function returnedShare<T extends ReturnComponents>(original: T, soldMilli: number, returnedBeforeMilli: number,
  returningMilli: number): { [K in keyof T]: number } & { payableCents: number } {
  if (![soldMilli, returnedBeforeMilli, returningMilli].every(Number.isSafeInteger) || soldMilli <= 0 || returnedBeforeMilli < 0 || returningMilli <= 0) {
    throw new PriceCompositionError('PRICE_RETURN_QUANTITY_INVALID');
  }
  const sold = BigInt(soldMilli);
  const before = BigInt(returnedBeforeMilli);
  const after = before + BigInt(returningMilli);
  if (after > sold) throw new PriceCompositionError('PRICE_RETURN_OVER_SOLD');

  const share = (value: number): bigint => {
    if (!Number.isSafeInteger(value) || value < 0) throw new PriceCompositionError('PRICE_COMPOSITION_AMOUNT_INVALID');
    return divideRoundHalfEven(BigInt(value) * after, sold) - divideRoundHalfEven(BigInt(value) * before, sold);
  };
  const names = Object.keys(original) as Array<keyof T>;
  const parts = Object.fromEntries(names.map((name) => [name, Number(share(original[name] as number))])) as { [K in keyof T]: number };
  const payable = share(original.netCents) + share(original.cbsCents) + share(original.ibsUfCents) + share(original.ibsMunCents)
    + share(original.otherOnTopCents ?? 0);
  if (payable > BigInt(Number.MAX_SAFE_INTEGER)) throw new PriceCompositionError('PRICE_COMPOSITION_AMOUNT_INVALID');
  return { ...parts, payableCents: Number(payable) };
}
