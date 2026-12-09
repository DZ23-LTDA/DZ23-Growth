/**
 * F2-A3: dinheiro em centavos inteiros, percentuais em pontos-base e quantidades decimais.
 *
 * - Banco: `numeric(14,2)`; TypeScript e API: centavos inteiros (sufixo `Cents`). A faixa aceita é
 *   a de `numeric(14,2)`: ±999.999.999.999,99 (`MAX_MONEY_CENTS`).
 * - Percentual: pontos-base inteiros (`Bp`; 525 = 5,25 %).
 * - Quantidade: string decimal com até 4 casas (`numeric(14,4)`), sempre com ponto.
 * - Toda conta usa BigInt: nenhum float entra no resultado. Arredondamento pela ABNT NBR 5891
 *   (F3-ARRED, `rounding.ts`): no empate exato o último algarismo fica par (0,5 → 0; 1,5 → 2; −2,5 → −2);
 *   fora do empate, o mais próximo. O mesmo para positivo e negativo.
 * - Valor que perderia centavo NÃO é arredondado em silêncio: `MONEY_PRECISION`.
 *
 * Rateio e arredondamento de documento (desconto, frete, parcelas, comissão, reajuste) só por
 * estas funções (regra global da F2).
 */

import { divideRoundHalfEven } from './rounding.js';

export const MAX_MONEY_CENTS = 99_999_999_999_999;
export const MAX_INSTALLMENTS = 1000;

export type MoneyErrorCode =
  | 'MONEY_INVALID'
  | 'MONEY_PRECISION'
  | 'MONEY_OUT_OF_RANGE'
  | 'QUANTITY_INVALID'
  | 'QUANTITY_PRECISION'
  | 'PERCENT_INVALID'
  | 'ALLOCATION_INVALID_WEIGHT'
  | 'ALLOCATION_NO_WEIGHT'
  | 'INSTALLMENTS_INVALID'
  // F3-A2
  | 'MONEY_NOT_SAFE_INTEGER'
  | 'DAYS_INVALID';

export class MoneyError extends Error {
  /** F3-A2: nome do campo que falhou (opcional; ajuda a montar `{ code, message }` na API). */
  readonly field: string | undefined;

  constructor(readonly code: MoneyErrorCode, field?: string) {
    super(field === undefined ? code : `${code}: ${field}`);
    this.name = 'MoneyError';
    this.field = field;
  }
}

const MAX_CENTS_BIG = BigInt(MAX_MONEY_CENTS);
const QUANTITY_SCALE = 10_000n;
const BP_SCALE = 10_000n;
const QUANTITY_PATTERN = /^(-?)(\d{1,10})(?:\.(\d+))?$/u;
const PERCENT_DECIMAL_PATTERN = /^(-?)(\d{1,6})(?:\.(\d{1,6}))?$/u;
const PERCENT_DECIMAL_SCALE = 1_000_000n;
/** 100 % com 6 casas decimais de percentual. */
const HUNDRED_PERCENT = 100n * PERCENT_DECIMAL_SCALE;

/**
 * Converte valor em reais para centavos. Aceita número (12.34) ou texto: "12,34", "12.34",
 * "1.234,56", "1,234.56", "1.234.567", "R$ 1.234,56", "-3,21". Com os dois separadores, o último é o
 * decimal; com um só separador, uma ocorrência é decimal e várias são milhar (grupos de 3).
 * Mais de 2 casas (inclusive "1.230", que pode ser mil e duzentos e trinta) → `MONEY_PRECISION`.
 */
export function toCents(input: string | number): number {
  if (typeof input === 'number') return numberToCents(input);
  if (typeof input !== 'string') throw new MoneyError('MONEY_INVALID');
  let text = input.replace(/[\s\u00a0]+/gu, '');
  let negative = false;
  if (text.startsWith('-')) {
    negative = true;
    text = text.slice(1);
  }
  if (text.startsWith('R$')) text = text.slice(2);
  if (!negative && text.startsWith('-')) {
    negative = true;
    text = text.slice(1);
  }
  if (!/^\d[\d.,]*$/u.test(text)) throw new MoneyError('MONEY_INVALID');

  const lastDot = text.lastIndexOf('.');
  const lastComma = text.lastIndexOf(',');
  let integerPart = text;
  let decimalPart = '';
  if (lastDot >= 0 && lastComma >= 0) {
    const decimalSeparator = lastDot > lastComma ? '.' : ',';
    const thousandsSeparator = decimalSeparator === '.' ? ',' : '.';
    const at = text.lastIndexOf(decimalSeparator);
    integerPart = text.slice(0, at);
    decimalPart = text.slice(at + 1);
    if (decimalPart.length === 0 || decimalPart.includes(thousandsSeparator) || integerPart.includes(decimalSeparator)) {
      throw new MoneyError('MONEY_INVALID');
    }
    integerPart = stripThousands(integerPart, thousandsSeparator);
  } else if (lastDot >= 0 || lastComma >= 0) {
    const separator = lastDot >= 0 ? '.' : ',';
    const occurrences = text.split(separator).length - 1;
    if (occurrences === 1) {
      const at = text.indexOf(separator);
      integerPart = text.slice(0, at);
      decimalPart = text.slice(at + 1);
      if (decimalPart.length === 0) throw new MoneyError('MONEY_INVALID');
    } else {
      integerPart = stripThousands(text, separator);
    }
  }
  if (!/^\d+$/u.test(integerPart) || !/^\d*$/u.test(decimalPart)) throw new MoneyError('MONEY_INVALID');
  if (decimalPart.length > 2) throw new MoneyError('MONEY_PRECISION');
  const cents = BigInt(integerPart) * 100n + BigInt(decimalPart.padEnd(2, '0') || '0');
  return fromBig(negative ? -cents : cents);
}

/** "R$ 1.234,56"; negativo "-R$ 1.234,56". Espaço comum (não o NBSP do Intl), sempre 2 casas. */
export function formatBRL(cents: number): string {
  const value = toBigCents(cents);
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const integer = (absolute / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/gu, '.');
  const decimal = (absolute % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}R$ ${integer},${decimal}`;
}

/** Preço unitário em centavos × quantidade decimal (até 4 casas, ponto), NBR 5891 (empate → par). */
export function multiplyQuantity(unitCents: number, quantity: string): number {
  const unit = toBigCents(unitCents);
  const match = typeof quantity === 'string' ? QUANTITY_PATTERN.exec(quantity) : null;
  if (!match) throw new MoneyError('QUANTITY_INVALID');
  const decimals = match[3] ?? '';
  if (decimals.length > 4) throw new MoneyError('QUANTITY_PRECISION');
  const scaled = BigInt(match[2]!) * QUANTITY_SCALE + BigInt(decimals.padEnd(4, '0'));
  return fromBig(divideRoundHalfEven(unit * (match[1] === '-' ? -scaled : scaled), QUANTITY_SCALE));
}

/** Percentual em pontos-base sobre um valor em centavos (525 bp de R$ 100,00 = R$ 5,25), NBR 5891 (empate → par). */
export function applyBp(cents: number, bp: number): number {
  const value = toBigCents(cents);
  if (!Number.isSafeInteger(bp)) throw new MoneyError('PERCENT_INVALID');
  return fromBig(divideRoundHalfEven(value * BigInt(bp), BP_SCALE));
}

/**
 * F3-FIX9 (L-11): valor reajustado por pontos-base, arredondando o valor FINAL (`cents × (10000 + bp) / 10000`, NBR 5891).
 * É o que o reajuste do catálogo e a lista percentual usam, para darem o mesmo preço em todo empate (arredondar só o
 * acréscimo e somar daria outro valor no empate: 3 + 50 % → 3 + 2 = 5, e não 4,5 → 4). Pode dar negativo (quem chama decide).
 */
export function adjustByBp(cents: number, bp: number): number {
  const value = toBigCents(cents);
  if (!Number.isSafeInteger(bp)) throw new MoneyError('PERCENT_INVALID');
  return fromBig(divideRoundHalfEven(value * (BP_SCALE + BigInt(bp)), BP_SCALE));
}

/**
 * F2-D1: valor reajustado por um percentual decimal (até 6 casas, ponto; "4.832100" = 4,8321 %):
 * `cents × (1 + p/100)`, NBR 5891 (empate → par). Para reajuste de contrato pelo
 * acumulado do índice, que não cabe em pontos-base inteiros. Percentual de −100 % para baixo
 * zeraria ou inverteria o valor: `PERCENT_INVALID`.
 */
export function applyPercentDecimal(cents: number, percent: string): number {
  const value = toBigCents(cents);
  const match = typeof percent === 'string' ? PERCENT_DECIMAL_PATTERN.exec(percent) : null;
  if (!match) throw new MoneyError('PERCENT_INVALID');
  const scaled = BigInt(match[2]!) * PERCENT_DECIMAL_SCALE + BigInt((match[3] ?? '').padEnd(6, '0'));
  const factor = HUNDRED_PERCENT + (match[1] === '-' ? -scaled : scaled);
  if (factor <= 0n) throw new MoneyError('PERCENT_INVALID');
  return fromBig(divideRoundHalfEven(value * factor, HUNDRED_PERCENT));
}

/**
 * Rateio proporcional pelo maior resto: cada parte recebe o piso da sua fatia; os centavos que
 * sobram vão, um a um, para os maiores restos (empate: menor índice). A soma é sempre exata e peso
 * zero recebe 0. Total negativo: rateia o valor absoluto e devolve com sinal.
 */
export function allocateProportionally(totalCents: number, weights: readonly number[]): number[] {
  const total = toBigCents(totalCents);
  const bigWeights = weights.map((weight) => {
    if (!Number.isSafeInteger(weight) || weight < 0) throw new MoneyError('ALLOCATION_INVALID_WEIGHT');
    return BigInt(weight);
  });
  const weightSum = bigWeights.reduce((sum, weight) => sum + weight, 0n);
  if (total === 0n) return weights.map(() => 0);
  if (weightSum === 0n) throw new MoneyError('ALLOCATION_NO_WEIGHT');

  const negative = total < 0n;
  const absolute = negative ? -total : total;
  const shares = bigWeights.map((weight) => absolute * weight / weightSum);
  const remainders = bigWeights.map((weight, index) => ({ index, remainder: absolute * weight % weightSum }));
  let leftover = absolute - shares.reduce((sum, share) => sum + share, 0n);
  remainders.sort((left, right) => (
    left.remainder === right.remainder ? left.index - right.index : (left.remainder > right.remainder ? -1 : 1)
  ));
  for (const { index } of remainders) {
    if (leftover === 0n) break;
    shares[index] = shares[index]! + 1n;
    leftover -= 1n;
  }
  return shares.map((share) => fromBig(negative ? -share : share));
}

/** Divide em parcelas iguais; os centavos que sobram vão para a 1ª parcela. */
export function splitInstallments(totalCents: number, count: number): number[] {
  const total = toBigCents(totalCents);
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_INSTALLMENTS) throw new MoneyError('INSTALLMENTS_INVALID');
  const parts = BigInt(count);
  const base = total / parts;
  const first = base + (total - base * parts);
  return Array.from({ length: count }, (_, index) => fromBig(index === 0 ? first : base));
}

/*
 * F3-A2: acréscimos para as tabelas novas do financeiro, que guardam dinheiro em `bigint` de
 * centavos (colunas `*_cents`). A faixa aqui é a do inteiro seguro do JavaScript, não a de
 * `numeric(14,2)`: o que não cabe → `MONEY_NOT_SAFE_INTEGER`, nunca arredondado em silêncio.
 */

const DAYS_PER_INTEREST_MONTH = 30n;
const NUMERIC_TEXT_PATTERN = /^(-?)(\d+)(?:\.(\d+))?$/u;
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

/** Confere que o valor é inteiro seguro (centavos) e o devolve; senão `MONEY_NOT_SAFE_INTEGER`. */
export function assertSafeCents(value: number, field?: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new MoneyError('MONEY_NOT_SAFE_INTEGER', field);
  return value === 0 ? 0 : value;
}

/** Soma exata (BigInt por dentro). Parcela inválida ou total fora do inteiro seguro → `MONEY_NOT_SAFE_INTEGER`. */
export function sumCents(values: readonly number[]): number {
  let total = 0n;
  for (const value of values) total += BigInt(assertSafeCents(value));
  return fromSafeBig(total);
}

/**
 * Ponte com as colunas `numeric(14,2)` da F2: o texto que o `pg` devolve ("12.30", "-5.07", "12")
 * vira centavos. Zeros além da 2ª casa são aceitos ("12.3000", de `numeric(14,4)`); centavo
 * fracionado ("12.305") → `MONEY_PRECISION`; qualquer outro formato → `MONEY_INVALID`.
 */
export function numericToCents(value: string | null): number | null {
  if (value === null) return null;
  const match = typeof value === 'string' ? NUMERIC_TEXT_PATTERN.exec(value) : null;
  if (!match) throw new MoneyError('MONEY_INVALID');
  const decimals = match[3] ?? '';
  if (/[^0]/u.test(decimals.slice(2))) throw new MoneyError('MONEY_PRECISION');
  const cents = BigInt(match[2]!) * 100n + BigInt(decimals.slice(0, 2).padEnd(2, '0'));
  return fromSafeBig(match[1] === '-' ? -cents : cents);
}

/**
 * Juros simples pro rata: `base × bp × dias / (10000 × 30)`, NBR 5891 (empate → par; mês comercial
 * de 30 dias). `monthlyBp` e `days` são inteiros ≥ 0.
 */
export function proRataInterest(baseCents: number, monthlyBp: number, days: number): number {
  const base = BigInt(assertSafeCents(baseCents, 'baseCents'));
  if (typeof monthlyBp !== 'number' || !Number.isSafeInteger(monthlyBp) || monthlyBp < 0) throw new MoneyError('PERCENT_INVALID');
  if (typeof days !== 'number' || !Number.isSafeInteger(days) || days < 0) throw new MoneyError('DAYS_INVALID');
  return fromSafeBig(divideRoundHalfEven(base * BigInt(monthlyBp) * BigInt(days), BP_SCALE * DAYS_PER_INTEREST_MONTH));
}

function fromSafeBig(value: bigint): number {
  if (value > MAX_SAFE_BIG || value < -MAX_SAFE_BIG) throw new MoneyError('MONEY_NOT_SAFE_INTEGER');
  return value === 0n ? 0 : Number(value);
}

function numberToCents(input: number): number {
  if (!Number.isFinite(input)) throw new MoneyError('MONEY_INVALID');
  // toString dá a menor representação exata do double ("12.34", "1.005", "1e-7", "1e+21").
  const text = Math.abs(input).toString();
  if (text.includes('e')) throw new MoneyError(Math.abs(input) >= 1 ? 'MONEY_OUT_OF_RANGE' : 'MONEY_PRECISION');
  const [integerPart = '0', decimalPart = ''] = text.split('.');
  if (decimalPart.length > 2) throw new MoneyError('MONEY_PRECISION');
  const cents = BigInt(integerPart) * 100n + BigInt(decimalPart.padEnd(2, '0') || '0');
  return fromBig(input < 0 ? -cents : cents);
}

function stripThousands(text: string, separator: string): string {
  const groups = text.split(separator);
  if (!/^\d{1,3}$/u.test(groups[0] ?? '') || groups.slice(1).some((group) => !/^\d{3}$/u.test(group))) {
    throw new MoneyError('MONEY_INVALID');
  }
  return groups.join('');
}

function toBigCents(cents: number): bigint {
  if (!Number.isSafeInteger(cents)) throw new MoneyError('MONEY_INVALID');
  const value = BigInt(cents);
  if (value > MAX_CENTS_BIG || value < -MAX_CENTS_BIG) throw new MoneyError('MONEY_OUT_OF_RANGE');
  return value;
}

function fromBig(value: bigint): number {
  if (value > MAX_CENTS_BIG || value < -MAX_CENTS_BIG) throw new MoneyError('MONEY_OUT_OF_RANGE');
  // Evita -0 no resultado.
  return value === 0n ? 0 : Number(value);
}
