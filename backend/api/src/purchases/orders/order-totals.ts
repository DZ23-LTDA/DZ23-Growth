import { allocateProportionally, assertSafeCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { PurchaseError } from '../purchases.errors.js';

import type { PaymentInstallmentTerm, PaymentTerms } from '../purchases.types.js';

/**
 * F5-C1: totais do pedido de compra, sempre no servidor e em centavos inteiros (ADR-0001):
 * - linha = `divideRoundHalfEven(qtyMilli × unitPriceCents, 1000)` (NBR 5891) − desconto + IPI + ST;
 * - pedido = Σ linhas + frete + seguro + outras − desconto do cabeçalho;
 * - parcelas da condição de pagamento por `allocateProportionally` sobre as fatias em ppm (soma = 1.000.000).
 * O banco confere as mesmas contas (CHECK de `purchase_order_lines` e de `purchase_orders`).
 */
export const PPM_TOTAL = 1_000_000;
const MAX_TERMS = 60;
const MAX_TERM_DAYS = 3650;
const MAX_ORDER_CENTS = 99_999_999_999_999;

export type LineMoney = { qtyMilli: number; unitPriceCents: number; discountCents: number; ipiCents: number; icmsStCents: number };
export type HeaderMoney = { freightCents: number; insuranceCents: number; otherCents: number; discountCents: number };

const invalid = (message: string) => new PurchaseError('PURCHASE_ORDER_INVALID', message);

function nonNegativeCents(value: number, field: string): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_ORDER_CENTS) {
    throw invalid(`${field}: informe um valor em centavos inteiro, de 0 a ${MAX_ORDER_CENTS}.`);
  }
  return BigInt(value);
}

function toResult(value: bigint, field: string): number {
  if (value < 0n) throw invalid(`${field}: o desconto é maior que o valor. Ajuste o desconto e tente de novo.`);
  if (value > BigInt(MAX_ORDER_CENTS)) throw invalid(`${field}: valor acima do limite de ${MAX_ORDER_CENTS} centavos. Divida o pedido.`);
  return assertSafeCents(Number(value));
}

export function computeLineTotalCents(line: LineMoney): number {
  if (typeof line.qtyMilli !== 'number' || !Number.isSafeInteger(line.qtyMilli) || line.qtyMilli <= 0) {
    throw invalid('Quantidade: informe um inteiro de milésimos maior que zero (1,5 = 1500).');
  }
  const gross = divideRoundHalfEven(BigInt(line.qtyMilli) * nonNegativeCents(line.unitPriceCents, 'Preço unitário'), 1000n);
  const total = gross - nonNegativeCents(line.discountCents, 'Desconto do item') + nonNegativeCents(line.ipiCents, 'IPI do item')
    + nonNegativeCents(line.icmsStCents, 'ICMS-ST do item');
  return toResult(total, 'Total do item');
}

export function computeOrderTotals(input: HeaderMoney & { lines: readonly LineMoney[] }): { lineTotals: number[]; goodsCents: number; totalCents: number } {
  const lineTotals = input.lines.map(computeLineTotalCents);
  const goods = lineTotals.reduce((sum, value) => sum + BigInt(value), 0n);
  const total = goods + nonNegativeCents(input.freightCents, 'Frete') + nonNegativeCents(input.insuranceCents, 'Seguro')
    + nonNegativeCents(input.otherCents, 'Outras despesas') - nonNegativeCents(input.discountCents, 'Desconto do pedido');
  return { lineTotals, goodsCents: toResult(goods, 'Total dos itens'), totalCents: toResult(total, 'Total do pedido') };
}

/** Sem condição: à vista (uma parcela em 0 dias com 100%). Condição inválida → 422 PURCHASE_TERMS_INVALID. */
export function normalizePaymentTerms(terms: PaymentTerms | undefined): PaymentTerms {
  if (terms === undefined) return { installments: [{ days: 0, percentPpm: PPM_TOTAL }] };
  const installments = Array.isArray(terms?.installments) ? terms.installments : [];
  const valid = installments.length >= 1 && installments.length <= MAX_TERMS && installments.every((item) => (
    Number.isSafeInteger(item?.days) && item.days >= 0 && item.days <= MAX_TERM_DAYS
    && Number.isSafeInteger(item?.percentPpm) && item.percentPpm >= 1 && item.percentPpm <= PPM_TOTAL));
  if (!valid || installments.reduce((sum, item) => sum + item.percentPpm, 0) !== PPM_TOTAL) throw new PurchaseError('PURCHASE_TERMS_INVALID');
  return { installments: installments.map((item) => ({ days: item.days, percentPpm: item.percentPpm })) };
}

/** Valor de cada parcela: rateio do total pelas fatias (maior resto; a soma é sempre o total). */
export function installmentAmounts(totalCents: number, terms: PaymentTerms): Array<PaymentInstallmentTerm & { amountCents: number }> {
  const normalized = normalizePaymentTerms(terms);
  const amounts = allocateProportionally(assertSafeCents(totalCents), normalized.installments.map((item) => item.percentPpm));
  return normalized.installments.map((item, index) => ({ ...item, amountCents: amounts[index]! }));
}
