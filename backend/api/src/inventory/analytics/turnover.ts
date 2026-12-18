/**
 * F5-B7 (REQ-F5-028): giro e cobertura, contas puras e inteiras.
 *
 * - Estoque médio = (abertura + fechamento) / 2 (NBR 5891 no inteiro exibido).
 * - Giro = saída do período ÷ estoque médio = 2 × saída ÷ (abertura + fechamento), texto com 2 casas (NBR 5891). Estoque médio
 *   zero → giro NULO (nunca divide por zero). Saída ≤ 0 (sem saída, ou devoluções maiores que as saídas) → "0.00".
 * - Cobertura em dias = fechamento × dias ÷ saída do período, texto com 2 casas; sem saída (≤ 0) → nula.
 * - `turnover` recebe valores (CMV em centavos — o "custo das saídas"); `turnoverByQuantity`, milésimos (quem não vê custo e
 *   o recorte por depósito, onde não existe valor: o custo é da empresa, ADR-0007 §2.3). A conta é a mesma.
 */
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { InventoryAnalyticsError } from './analytics.types.js';

function checkedInteger(value: number, field: string, options: { allowNegative?: boolean; min?: number } = {}): bigint {
  const min = options.min ?? (options.allowNegative ? Number.MIN_SAFE_INTEGER : 0);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_INVALID', `Indicador de giro com ${field} fora do formato: use um número inteiro${options.allowNegative ? '' : ` maior ou igual a ${min}`}.`);
  }
  return BigInt(value);
}

/** Centésimos (BigInt ≥ 0) → "3.00". */
export function formatHundredths(hundredths: bigint): string {
  const sign = hundredths < 0n ? '-' : '';
  const absolute = hundredths < 0n ? -hundredths : hundredths;
  return `${sign}${(absolute / 100n).toString()}.${(absolute % 100n).toString().padStart(2, '0')}`;
}

function ratio(outflow: bigint, opening: bigint, closing: bigint, days: bigint): { turns: string | null; coverageDays: string | null; average: number } {
  const sum = opening + closing;
  const turns = sum === 0n ? null : outflow <= 0n ? '0.00' : formatHundredths(divideRoundHalfEven(2n * outflow * 100n, sum));
  const coverageDays = outflow <= 0n ? null : formatHundredths(divideRoundHalfEven(closing * days * 100n, outflow));
  return { turns, coverageDays, average: Number(divideRoundHalfEven(sum, 2n)) };
}

export function turnover(input: { cogsCents: number; openingValueCents: number; closingValueCents: number; days: number }): { turns: string | null; coverageDays: string | null; averageCents: number } {
  const result = ratio(checkedInteger(input.cogsCents, 'o custo das saídas', { allowNegative: true }), checkedInteger(input.openingValueCents, 'o valor de abertura'),
    checkedInteger(input.closingValueCents, 'o valor de fechamento'), checkedInteger(input.days, 'os dias do período', { min: 1 }));
  return { turns: result.turns, coverageDays: result.coverageDays, averageCents: result.average };
}

export function turnoverByQuantity(input: { consumedQtyMilli: number; openingQtyMilli: number; closingQtyMilli: number; days: number }): { turns: string | null; coverageDays: string | null; averageQtyMilli: number } {
  const result = ratio(checkedInteger(input.consumedQtyMilli, 'a quantidade que saiu', { allowNegative: true }), checkedInteger(input.openingQtyMilli, 'a quantidade de abertura'),
    checkedInteger(input.closingQtyMilli, 'a quantidade de fechamento'), checkedInteger(input.days, 'os dias do período', { min: 1 }));
  return { turns: result.turns, coverageDays: result.coverageDays, averageQtyMilli: result.average };
}
