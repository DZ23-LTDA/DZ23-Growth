/**
 * F6-A3 (REQ-F6-023; ADR-0001; plano da F6, decisões 7 e 9): comparação de períodos e razões dos relatórios.
 *
 * - Dinheiro em centavos inteiros; percentual em PONTOS-BASE inteiros (1 % = 100 bp), por
 *   `divideRoundHalfEven(numerador × 10000, |base|)` (NBR 5891, `rounding.ts`): nenhum float entra no resultado.
 * - Base 0 → `null` ("sem base"), nunca 0 nem infinito.
 * - Base negativa: a variação é calculada sobre o valor ABSOLUTO da base, com o sinal do numerador (−500 contra −1000 é
 *   +500 = +50,00 %: melhorou).
 * - Entrada que não é inteiro seguro falha com `MoneyError` (`MONEY_NOT_SAFE_INTEGER`, `ALLOCATION_INVALID_WEIGHT`,
 *   `DAYS_INVALID`): nada é arredondado em silêncio.
 */

import { MoneyError } from './money.js';
import { divideRoundHalfEven } from './rounding.js';

export type ComparisonMode = 'nenhuma' | 'periodo_anterior' | 'ano_anterior';
export const COMPARISON_MODES: readonly ComparisonMode[] = Object.freeze(['nenhuma', 'periodo_anterior', 'ano_anterior'] as const);

export interface Comparison {
  currentCents: number;
  previousCents: number;
  deltaCents: number;
  /** Variação em pontos-base sobre |anterior|; `null` = sem base (anterior = 0). */
  percentBp: number | null;
}

const BP_SCALE = 10_000n;

function safeInteger(value: number, field: string): bigint {
  if (!Number.isSafeInteger(value)) throw new MoneyError('MONEY_NOT_SAFE_INTEGER', field);
  return BigInt(value);
}

function toSafeNumber(value: bigint, field: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new MoneyError('MONEY_NOT_SAFE_INTEGER', field);
  }
  // `Number(-0n)` já é 0; o `|| 0` garante que nenhum −0 escape.
  return Number(value) || 0;
}

/**
 * `numerador ÷ |denominador|` em pontos-base, arredondado pela NBR 5891, com o sinal do numerador.
 * Denominador 0 → `null` ("sem base").
 */
export function ratioBp(numerator: number, denominator: number): number | null {
  const n = safeInteger(numerator, 'numerator');
  const d = safeInteger(denominator, 'denominator');
  if (d === 0n) return null;
  return toSafeNumber(divideRoundHalfEven(n * BP_SCALE, d < 0n ? -d : d), 'percentBp');
}

/** Atual × anterior: diferença em centavos e variação em pontos-base sobre |anterior| (`null` se anterior = 0). */
export function compareCents(current: number, previous: number): Comparison {
  const currentBig = safeInteger(current, 'currentCents');
  const previousBig = safeInteger(previous, 'previousCents');
  const deltaCents = toSafeNumber(currentBig - previousBig, 'deltaCents');
  return {
    currentCents: toSafeNumber(currentBig, 'currentCents'),
    previousCents: toSafeNumber(previousBig, 'previousCents'),
    deltaCents,
    percentBp: ratioBp(deltaCents, previous),
  };
}

/**
 * Média de dias ponderada pelo valor (PMR/PMP: Σ(valor × dias) ÷ Σ valor), em dias inteiros pela NBR 5891.
 * Lista vazia ou peso total 0 → `null`. Peso negativo é recusado (estorno abate o valor antes de chegar aqui); dias
 * negativos ou não inteiros → `DAYS_INVALID`.
 */
export function weightedAverageDays(items: ReadonlyArray<{ valueCents: number; days: number }>): number | null {
  let weighted = 0n;
  let total = 0n;
  for (const [index, item] of items.entries()) {
    const value = safeInteger(item.valueCents, `items[${index}].valueCents`);
    if (value < 0n) throw new MoneyError('ALLOCATION_INVALID_WEIGHT', `items[${index}].valueCents`);
    // FIX-F6-W1: dias decorridos (emissão → baixa) nunca são negativos; 0 = baixa no dia.
    if (!Number.isSafeInteger(item.days) || item.days < 0) throw new MoneyError('DAYS_INVALID', `items[${index}].days`);
    weighted += value * BigInt(item.days);
    total += value;
  }
  if (total === 0n) return null;
  return toSafeNumber(divideRoundHalfEven(weighted, total), 'days');
}

/**
 * A mesma média com estornos: um valor negativo desfaz uma baixa de antes do período, com os dias dela. Quando os estornos passam das baixas
 * (peso total ou soma ponderada que não é de um prazo), não há média que faça sentido → `null`.
 */
export function netWeightedAverageDays(items: ReadonlyArray<{ valueCents: number; days: number }>): number | null {
  let weighted = 0n;
  let total = 0n;
  for (const [index, item] of items.entries()) {
    const value = safeInteger(item.valueCents, `items[${index}].valueCents`);
    if (!Number.isSafeInteger(item.days) || item.days < 0) throw new MoneyError('DAYS_INVALID', `items[${index}].days`);
    weighted += value * BigInt(item.days);
    total += value;
  }
  if (total <= 0n || weighted < 0n) return null;
  return toSafeNumber(divideRoundHalfEven(weighted, total), 'days');
}
