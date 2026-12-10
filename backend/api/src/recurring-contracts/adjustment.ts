import { applyPercentDecimal } from '../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../shared/src/rounding.js';

/**
 * F2-D1: reajuste do contrato pelo acumulado do índice (IPCA, IGP-M, INPC) ou por percentual fixo.
 *
 * `accumulate`: Π(1 + pᵢ/100) − 1, em percentual com 6 casas. A conta é feita com frações exatas
 * em BigInt (numerador e denominador inteiros), então nenhum float entra no resultado; só o valor
 * final é arredondado na 6ª casa, pela NBR 5891 (F3-FIX9, L-11: empate → par). O mês sem índice NUNCA é
 * tratado como zero: quem chama (D2/D4) só passa meses publicados e adia quando falta algum.
 *
 * `applyAccumulatedPercent`: valor × (1 + acumulado/100) pelo `applyPercentDecimal` de money.ts
 * (arredondamento de documento só por lá).
 */

/** Teto de meses num acumulado (100 anos de série mensal). */
export const MAX_ACCUMULATE_MONTHS = 1200;

export type AdjustmentErrorCode = 'ADJUSTMENT_PERCENT_INVALID';

export class AdjustmentError extends Error {
  constructor(readonly code: AdjustmentErrorCode) {
    super('Percentual do índice inválido: use número com até 6 casas, acima de −100 %. Confira a série do índice.');
    this.name = 'AdjustmentError';
  }
}

const PERCENT_PATTERN = /^(-?)(\d{1,6})(?:[.,](\d{1,6}))?$/u;
const SCALE = 1_000_000n;
const HUNDRED = 100n * SCALE;

/** "0.42" → 420 000 (percentual × 10⁶), aceitando vírgula decimal. */
function parsePercent(value: unknown): bigint {
  const match = typeof value === 'string' ? PERCENT_PATTERN.exec(value.trim()) : null;
  if (!match) throw new AdjustmentError('ADJUSTMENT_PERCENT_INVALID');
  const scaled = BigInt(match[2]!) * SCALE + BigInt((match[3] ?? '').padEnd(6, '0'));
  const signed = match[1] === '-' ? -scaled : scaled;
  if (HUNDRED + signed <= 0n) throw new AdjustmentError('ADJUSTMENT_PERCENT_INVALID');
  return signed;
}

/** Acumulado de vários meses: Π(1 + p) − 1, com 6 casas ("6.167781"). */
export function accumulate(monthlyPercents: string[]): string {
  if (!Array.isArray(monthlyPercents) || monthlyPercents.length > MAX_ACCUMULATE_MONTHS) {
    throw new AdjustmentError('ADJUSTMENT_PERCENT_INVALID');
  }
  let numerator = 1n;
  let denominator = 1n;
  for (const percent of monthlyPercents) {
    numerator *= HUNDRED + parsePercent(percent);
    denominator *= HUNDRED;
  }
  // (num/den − 1) × 100 em unidades de 10⁻⁶ %: (num − den) × 10⁸ / den.
  const raw = (numerator - denominator) * HUNDRED;
  const negative = raw < 0n;
  const rounded = divideRoundHalfEven(negative ? -raw : raw, denominator);
  const integer = rounded / SCALE;
  const fraction = (rounded % SCALE).toString().padStart(6, '0');
  return `${negative && rounded !== 0n ? '-' : ''}${integer}.${fraction}`;
}

/** Valor reajustado pelo acumulado ("4.832100"): R$ 1.000,00 → R$ 1.048,32. */
export function applyAccumulatedPercent(amountCents: number, accumulatedPercent: string): number {
  return applyPercentDecimal(amountCents, accumulatedPercent);
}
