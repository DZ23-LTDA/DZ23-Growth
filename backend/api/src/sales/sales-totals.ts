import {
  allocateProportionally,
  applyBp,
  formatBRL,
  MAX_MONEY_CENTS,
  MoneyError,
  multiplyQuantity,
  splitInstallments,
} from '../../../shared/src/money.js';
import { PAYMENT_METHODS, SALES_LIMITS } from '../../../shared/src/sales.js';

import { SalesError } from './sales.errors.js';

import type { PaymentMethod, SalesDiscount, SalesInstallment, SalesItemInput, SalesTotals } from '../../../shared/src/sales.js';

/**
 * F2-C2: totais do documento de venda, ao centavo e sem float (risco 2 do plano).
 *
 * - Linha = quantidade × preço (NBR 5891, empate → par) − desconto da linha; nunca negativa
 *   (`SALES_LINE_NEGATIVE`).
 * - Desconto do cabeçalho (valor ou percentual sobre a soma das linhas, nunca acima dela) rateado
 *   nas linhas pelo maior resto, com peso = total da linha (`allocatedDiscountCents`).
 * - Total = itens − desconto + frete + outros + tributos por fora (R27: vêm prontos de `sale-price.port.ts`). Parcelas somam o total, ao centavo.
 *
 * Arredondamento e rateio só por `backend/shared/src/money.ts`.
 */
export interface SalesTotalsInput {
  items: readonly SalesItemInput[];
  discount?: SalesDiscount;
  freightCents?: number;
  otherCostsCents?: number;
  /** R27: total menos o combinado, já calculado. Pode ser de poucos centavos para menos (NFS-e com imposto dentro). */
  taxesOnTopCents?: number;
}

export interface ComputedSalesLine {
  /** Quantidade × preço, antes do desconto da linha. */
  grossCents: number;
  discountCents: number;
  lineTotalCents: number;
  allocatedDiscountCents: number;
}

export interface ComputedSalesTotals {
  items: ComputedSalesLine[];
  totals: SalesTotals;
}

const QUANTITY = /^\d{1,10}(?:\.\d{1,4})?$/u;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const methods = new Set<string>(PAYMENT_METHODS);
const DAY_MS = 86_400_000;

export function computeTotals(input: SalesTotalsInput): ComputedSalesTotals {
  if (!Array.isArray(input.items) || input.items.length === 0) throw new SalesError('SALES_ITEMS_REQUIRED');
  if (input.items.length > SALES_LIMITS.maxItems) throw new SalesError('SALES_TOO_MANY_ITEMS');
  const freightCents = amount(input.freightCents ?? 0);
  const otherCostsCents = amount(input.otherCostsCents ?? 0);

  const lines = input.items.map((item) => {
    const unit = amount(item.unitPriceCents);
    const lineDiscount = amount(item.discountCents ?? 0);
    const grossCents = money(() => multiplyQuantity(unit, assertQuantity(item.quantity)));
    const lineTotalCents = grossCents - lineDiscount;
    if (lineTotalCents < 0) throw new SalesError('SALES_LINE_NEGATIVE');
    return { grossCents, discountCents: lineDiscount, lineTotalCents };
  });
  const itemsCents = sum(lines.map((line) => line.lineTotalCents));

  const discountCents = headerDiscount(input.discount, itemsCents);
  const allocated = money(() => allocateProportionally(discountCents, lines.map((line) => line.lineTotalCents)));
  const taxesOnTopCents = input.taxesOnTopCents ?? 0;
  if (!Number.isSafeInteger(taxesOnTopCents)) throw new SalesError('SALES_AMOUNT_INVALID');
  const totalCents = itemsCents - discountCents + freightCents + otherCostsCents + taxesOnTopCents;
  if (totalCents < 0 || totalCents > MAX_MONEY_CENTS) throw new SalesError('SALES_AMOUNT_INVALID');

  return {
    items: lines.map((line, index) => ({ ...line, allocatedDiscountCents: allocated[index]! })),
    totals: { itemsCents, discountCents, freightCents, otherCostsCents, ...(taxesOnTopCents !== 0 ? { taxesOnTopCents } : {}), totalCents },
  };
}

/**
 * O desconto passa do limite da empresa? Mede o desconto digitado sobre o total e, linha a linha, o preço final contra o de
 * referência (preço digitado abaixo da referência conta como desconto). Linha sem referência: só o desconto digitado.
 * `accepted`: o que já valia antes; a mesma parte digitada sobre o total (a menos de um centavo) não é desconto novo.
 */
export function exceedsDiscountLimit(computed: ComputedSalesTotals, maxDiscountBp: number,
  reference?: ReadonlyArray<{ quantity: string; referenceUnitCents: number | null }>, accepted?: ComputedSalesTotals): boolean {
  const maxBp = BigInt(maxDiscountBp);
  const { gross, discount } = typedDiscount(computed);
  const before = accepted && typedDiscount(accepted);
  const kept = before !== undefined && (discount - 1n) * before.gross <= before.discount * gross;
  if (discount !== 0n && discount * 10000n > maxBp * gross && !kept) return true;
  return reference !== undefined && computed.items.some((line, index) => {
    const item = reference[index];
    if (!item || item.referenceUnitCents === null) return false;
    const referenceGross = BigInt(referenceLineCents(item.referenceUnitCents, item.quantity));
    if (referenceGross <= 0n) return false;
    const net = BigInt(line.lineTotalCents - line.allocatedDiscountCents);
    return (referenceGross - net) * 10000n > maxBp * referenceGross;
  });
}

function typedDiscount(computed: ComputedSalesTotals): { gross: bigint; discount: bigint } {
  return {
    gross: computed.items.reduce((total, line) => total + BigInt(line.grossCents), 0n),
    discount: computed.items.reduce((total, line) => total + BigInt(line.discountCents), 0n) + BigInt(computed.totals.discountCents),
  };
}

/** Preço por unidade que a linha de fato cobra, já com os descontos, em centavos (arredondado para baixo). */
export function netUnitCents(line: ComputedSalesLine, quantity: string): number {
  const [whole = '0', decimals = ''] = assertQuantity(quantity).split('.');
  return Number(BigInt(line.lineTotalCents - line.allocatedDiscountCents) * 10000n / BigInt(whole + decimals.padEnd(4, '0')));
}

/** Preço de referência × quantidade, ao centavo (o mesmo arredondamento da linha). Quantidade estranha: 0 (sem referência). */
function referenceLineCents(unitCents: number, quantity: string): number {
  try {
    return multiplyQuantity(unitCents, quantity);
  } catch (error) {
    if (error instanceof MoneyError) return 0;
    throw error;
  }
}

/**
 * Parcelas iguais (a sobra de centavos vai para a 1ª) com vencimento a cada `intervalDays` a partir
 * de `firstDue`.
 */
export function defaultInstallments(totalCents: number, count: number, firstDue: string, intervalDays: number, method: PaymentMethod): SalesInstallment[] {
  if (!Number.isSafeInteger(count) || count < 1 || count > SALES_LIMITS.maxInstallments) throw new SalesError('SALES_INSTALLMENTS_INVALID');
  if (!Number.isSafeInteger(intervalDays) || intervalDays < 0 || intervalDays > SALES_LIMITS.maxIntervalDays) throw new SalesError('SALES_INSTALLMENTS_INVALID');
  if (!methods.has(method)) throw new SalesError('SALES_INSTALLMENTS_INVALID');
  assertIsoDate(firstDue);
  const amounts = money(() => splitInstallments(amount(totalCents), count));
  return amounts.map((amountCents, index) => ({
    number: index + 1,
    dueDate: addDays(firstDue, index * intervalDays),
    amountCents,
    method,
  }));
}

/**
 * Confere parcelas digitadas: numeradas 1..n em ordem, data válida, forma da lista, valor não
 * negativo e soma = total (`SALES_INSTALLMENTS_MISMATCH`). Lista vazia passa (pagamento a combinar).
 */
export function assertInstallments(totalCents: number, installments: readonly SalesInstallment[]): void {
  if (!Array.isArray(installments)) throw new SalesError('SALES_INSTALLMENTS_INVALID');
  if (installments.length === 0) return;
  if (installments.length > SALES_LIMITS.maxInstallments) throw new SalesError('SALES_INSTALLMENTS_INVALID');
  installments.forEach((installment, index) => {
    if (installment.number !== index + 1) throw new SalesError('SALES_INSTALLMENTS_INVALID');
    if (!methods.has(installment.method)) throw new SalesError('SALES_INSTALLMENTS_INVALID');
    if (!Number.isSafeInteger(installment.amountCents) || installment.amountCents < 0 || installment.amountCents > MAX_MONEY_CENTS) {
      throw new SalesError('SALES_INSTALLMENTS_INVALID');
    }
    assertIsoDate(installment.dueDate);
  });
  const installmentsCents = sum(installments.map((installment) => installment.amountCents));
  if (installmentsCents !== totalCents) {
    throw new SalesError('SALES_INSTALLMENTS_MISMATCH', { installmentsCents, totalCents }, `Parcelas: ${formatBRL(installmentsCents)}. Total do documento: ${formatBRL(totalCents)}.`);
  }
}

/** `AAAA-MM-DD` de um dia que existe. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === value;
}

export function assertIsoDate(value: unknown): string {
  if (!isIsoDate(value)) throw new SalesError('SALES_DATE_INVALID');
  return value;
}

/** Soma dias corridos a uma data `AAAA-MM-DD` (calendário UTC, sem fuso). */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${assertIsoDate(date)}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** "3.0000" → "3"; "0.5000" → "0.5" (forma canônica de `numeric(14,4)`). */
export function canonicalQuantity(value: string): string {
  const checked = assertQuantity(value);
  if (!checked.includes('.')) return checked.replace(/^0+(?=\d)/u, '');
  const [integer = '0', decimals = ''] = checked.split('.');
  const trimmed = decimals.replace(/0+$/u, '');
  const whole = integer.replace(/^0+(?=\d)/u, '');
  return trimmed ? `${whole}.${trimmed}` : whole;
}

function assertQuantity(value: unknown): string {
  if (typeof value !== 'string' || !QUANTITY.test(value) || !/[1-9]/u.test(value)) throw new SalesError('SALES_QUANTITY_INVALID');
  return value;
}

function headerDiscount(discount: SalesDiscount | undefined, itemsCents: number): number {
  if (!discount) return 0;
  if (discount.type === 'valor') {
    if (!Number.isSafeInteger(discount.value) || discount.value < 0 || discount.value > itemsCents) throw new SalesError('SALES_DISCOUNT_INVALID');
    return discount.value;
  }
  if (discount.type === 'percentual') {
    if (!Number.isSafeInteger(discount.value) || discount.value < 0 || discount.value > 10000) throw new SalesError('SALES_DISCOUNT_INVALID');
    return money(() => applyBp(itemsCents, discount.value));
  }
  throw new SalesError('SALES_DISCOUNT_INVALID');
}

function amount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_MONEY_CENTS) throw new SalesError('SALES_AMOUNT_INVALID');
  return value;
}

function sum(values: readonly number[]): number {
  const total = values.reduce((accumulator, value) => accumulator + value, 0);
  if (total > MAX_MONEY_CENTS) throw new SalesError('SALES_AMOUNT_INVALID');
  return total;
}

/** Erro de dinheiro (fora da faixa do numeric(14,2), quantidade) vira erro de venda. */
function money<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof MoneyError) {
      throw new SalesError(error.code.startsWith('QUANTITY') ? 'SALES_QUANTITY_INVALID' : 'SALES_AMOUNT_INVALID');
    }
    throw error;
  }
}

/** A soma que a pessoa confere, com o nome do que muda o preço combinado. */
export function totalSumText(agreedCents: number, totalCents: number): string {
  const difference = totalCents - agreedCents;
  if (difference === 0) return `o total é ${formatBRL(totalCents)}`;
  return difference > 0 ? `${formatBRL(agreedCents)} do preço + ${formatBRL(difference)} de impostos por fora = ${formatBRL(totalCents)}`
    : `${formatBRL(agreedCents)} do preço - ${formatBRL(-difference)} de ajuste de centavo = ${formatBRL(totalCents)} (o imposto já está no preço, e a nota não fecha no valor exato)`;
}
