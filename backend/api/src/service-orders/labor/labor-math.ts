/**
 * F5-E3: conta da mão de obra em inteiros (sem float). Minutos = milissegundos ÷ 60 000 e total = minutos × valor hora ÷ 60,
 * os dois pela NBR 5891 (`divideRoundHalfEven`, empate → par). O banco confere o total com o mesmo arredondamento
 * (CHECK `service_order_labor_entries_total_check`).
 */
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';

export const MAX_LABOR_MINUTES = 1440;
export const MAX_HOURLY_RATE_CENTS = 100_000_000;

/** Minutos de um período (milissegundos, NBR 5891). */
export function laborMinutes(startedAtMs: number, endedAtMs: number): number {
  if (!Number.isSafeInteger(startedAtMs) || !Number.isSafeInteger(endedAtMs) || endedAtMs <= startedAtMs) throw new RangeError('LABOR_PERIOD_INVALID');
  return Number(divideRoundHalfEven(BigInt(endedAtMs - startedAtMs), 60_000n));
}

/** Total em centavos: minutos × valor hora ÷ 60, NBR 5891. 95 min a R$ 120,00/h = 19 000. */
export function laborTotalCents(minutes: number, hourlyRateCents: number): number {
  if (!Number.isSafeInteger(minutes) || minutes < 0 || !Number.isSafeInteger(hourlyRateCents) || hourlyRateCents < 0 || hourlyRateCents > MAX_HOURLY_RATE_CENTS) {
    throw new RangeError('LABOR_VALUE_INVALID');
  }
  return Number(divideRoundHalfEven(BigInt(minutes) * BigInt(hourlyRateCents), 60n));
}
