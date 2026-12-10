/**
 * F4-A6 (ADR-0004 §2.2 e §2.5): escala de alíquota e conta do imposto.
 *
 * - Alíquota, percentual de redução de base: partes por milhão (`*Ppm`), inteiro 0..1.000.000 (1 % = 10.000 ppm;
 *   4 casas do percentual). MVA: ppm inteiro 0..10.000.000 (até 1.000 %).
 * - Base e imposto: centavos inteiros (`*Cents`, `assertSafeCents`).
 * - Toda conta em BigInt; arredondamento pela ABNT NBR 5891 (`divideRoundHalfEven`, `rounding.ts`), por imposto e
 *   por item. Total do documento = soma dos itens (quem soma é o motor, C1/C3).
 * - Decimal só na fronteira do provedor (`ppmToPercentString`, `centsToDecimalString`); na volta, `percentToPpm` e
 *   `decimalStringToCents` RECUSAM casas a mais — nunca arredondam calados.
 *
 * Nenhuma alíquota legal mora aqui: o valor vem da regra (com ato oficial) ou da configuração da empresa.
 */

import { assertSafeCents, MAX_MONEY_CENTS, MoneyError } from './money.js';
import { divideRoundHalfEven } from './rounding.js';

/** Um milhão de partes: 100 %. */
export const PPM = 1_000_000;
/** Teto do MVA (1.000 %) e de qualquer percentual lido do provedor. */
export const MAX_MVA_PPM = 10_000_000;

export type FiscalMathErrorCode =
  | 'FISCAL_RATE_INVALID'
  | 'FISCAL_PERCENT_INVALID'
  | 'FISCAL_PERCENT_PRECISION'
  | 'FISCAL_DECIMAL_INVALID'
  | 'FISCAL_DECIMAL_PRECISION';

const MESSAGES: Readonly<Record<FiscalMathErrorCode, string>> = {
  FISCAL_RATE_INVALID: 'Alíquota fora da escala: use partes por milhão, inteiro (1 % = 10.000).',
  FISCAL_PERCENT_INVALID: 'Percentual em formato inválido: use número com ponto ou vírgula (ex.: 18 ou 0,9).',
  FISCAL_PERCENT_PRECISION: 'Percentual com mais de 4 casas decimais: o DZ23 não arredonda alíquota.',
  FISCAL_DECIMAL_INVALID: 'Valor decimal inválido: use ponto e até 2 casas (ex.: 1234.56).',
  FISCAL_DECIMAL_PRECISION: 'Valor com mais de 2 casas decimais: o DZ23 não arredonda centavo calado.',
};

export class FiscalMathError extends Error {
  readonly field: string | undefined;

  constructor(readonly code: FiscalMathErrorCode, field?: string) {
    super(field === undefined ? `${code}: ${MESSAGES[code]}` : `${code} (${field}): ${MESSAGES[code]}`);
    this.name = 'FiscalMathError';
    this.field = field;
  }
}

const PPM_BIG = BigInt(PPM);
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const PERCENT_PATTERN = /^(\d{1,4})(?:[.,](\d+))?$/u;
const DECIMAL_PATTERN = /^(-?)(\d{1,15})(?:\.(\d+))?$/u;

function assertPpmInRange(value: number, max: number, field?: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new FiscalMathError('FISCAL_RATE_INVALID', field);
  }
  return value === 0 ? 0 : value;
}

function toSafeCents(value: bigint): number {
  if (value > MAX_SAFE_BIG || value < -MAX_SAFE_BIG) throw new MoneyError('MONEY_NOT_SAFE_INTEGER');
  return value === 0n ? 0 : Number(value);
}

/** Alíquota ou redução em ppm: inteiro 0..1.000.000; senão `FISCAL_RATE_INVALID`. */
export function assertRatePpm(value: number, field?: string): number {
  return assertPpmInRange(value, PPM, field);
}

/** MVA em ppm: inteiro 0..10.000.000; senão `FISCAL_RATE_INVALID`. */
export function assertMvaPpm(value: number, field?: string): number {
  return assertPpmInRange(value, MAX_MVA_PPM, field);
}

/**
 * Percentual em texto → ppm. Aceita "18", "18.0000", "0,9" (ponto OU vírgula como decimal, sem milhar, sem sinal,
 * sem espaço). Mais de 4 casas → `FISCAL_PERCENT_PRECISION` (mesmo que sejam zeros: o leiaute tem 4 casas).
 * Acima de 1.000 % → `FISCAL_RATE_INVALID`. Quem usa como alíquota confere com `assertRatePpm`.
 */
export function percentToPpm(text: string): number {
  if (typeof text !== 'string') throw new FiscalMathError('FISCAL_PERCENT_INVALID');
  const match = PERCENT_PATTERN.exec(text);
  if (!match) throw new FiscalMathError('FISCAL_PERCENT_INVALID');
  const decimals = match[2] ?? '';
  if (decimals.length > 4) throw new FiscalMathError('FISCAL_PERCENT_PRECISION');
  const ppm = BigInt(match[1]!) * 10_000n + BigInt(decimals.padEnd(4, '0'));
  if (ppm > BigInt(MAX_MVA_PPM)) throw new FiscalMathError('FISCAL_RATE_INVALID');
  return Number(ppm);
}

/** ppm → percentual com 4 casas e ponto (180000 → "18.0000"), para o adaptador do provedor. */
export function ppmToPercentString(ppm: number): string {
  const value = assertPpmInRange(ppm, MAX_MVA_PPM);
  return `${Math.trunc(value / 10_000)}.${String(value % 10_000).padStart(4, '0')}`;
}

/** Imposto = NBR 5891(base × ppm / 1.000.000), em centavos. */
export function taxOf(baseCents: number, ratePpm: number): number {
  const base = BigInt(assertSafeCents(baseCents, 'baseCents'));
  const rate = BigInt(assertRatePpm(ratePpm, 'ratePpm'));
  return toSafeCents(divideRoundHalfEven(base * rate, PPM_BIG));
}

/** Base reduzida = base − taxOf(base, redução). */
export function reduceBase(baseCents: number, reductionPpm: number): number {
  const base = assertSafeCents(baseCents, 'baseCents');
  return toSafeCents(BigInt(base) - BigInt(taxOf(base, assertRatePpm(reductionPpm, 'reductionPpm'))));
}

/**
 * Base do imposto "por dentro" = NBR 5891(líquido × 1.000.000 / (1.000.000 − ppm)). Quais tributos e operações usam
 * "por dentro" vem da regra e do ato, nunca daqui. 100 % (divisão por zero) → `FISCAL_RATE_INVALID`.
 */
export function grossUpBase(netCents: number, ratePpm: number): number {
  const net = BigInt(assertSafeCents(netCents, 'netCents'));
  const rate = assertRatePpm(ratePpm, 'ratePpm');
  if (rate === PPM) throw new FiscalMathError('FISCAL_RATE_INVALID', 'ratePpm');
  return toSafeCents(divideRoundHalfEven(net * PPM_BIG, PPM_BIG - BigInt(rate)));
}

/** Centavos → "1234.56" (ponto, sempre 2 casas; negativo com "-"), para o adaptador do provedor. */
export function centsToDecimalString(cents: number): string {
  const value = BigInt(assertSafeCents(cents, 'cents'));
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  return `${negative ? '-' : ''}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
}

/**
 * "1234.56" → 123456. Só ponto como decimal, até 2 casas, sem milhar, sem espaço; faixa do dinheiro do DZ23
 * (`numeric(14,2)`). Mais de 2 casas → `FISCAL_DECIMAL_PRECISION` (mesmo que sejam zeros); o resto →
 * `FISCAL_DECIMAL_INVALID`.
 */
export function decimalStringToCents(text: string): number {
  if (typeof text !== 'string') throw new FiscalMathError('FISCAL_DECIMAL_INVALID');
  const match = DECIMAL_PATTERN.exec(text);
  if (!match) throw new FiscalMathError('FISCAL_DECIMAL_INVALID');
  const decimals = match[3] ?? '';
  if (decimals.length > 2) throw new FiscalMathError('FISCAL_DECIMAL_PRECISION');
  const absolute = BigInt(match[2]!) * 100n + BigInt(decimals.padEnd(2, '0'));
  if (absolute > BigInt(MAX_MONEY_CENTS)) throw new FiscalMathError('FISCAL_DECIMAL_INVALID');
  return toSafeCents(match[1] === '-' ? -absolute : absolute);
}
