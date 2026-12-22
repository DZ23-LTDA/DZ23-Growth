import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { PPM_TOTAL, installmentAmounts } from '../orders/order-totals.js';

import type { PaymentInstallmentTerm } from '../purchases.types.js';

/**
 * F5-C4: contas puras da conta a pagar do recebimento e do último custo (centavos inteiros, sem float).
 *
 * - Condição de pagamento: a do pedido; sem pedido, o prazo do cadastro do fornecedor (`payment_terms_days`, uma parcela);
 *   sem nada, à vista (0 dias). Valor de cada parcela por `allocateProportionally` sobre as fatias em ppm (a soma é SEMPRE o
 *   total, ao centavo); vencimento = data base + dias (calendário corrido; o financeiro mostra o dia útil na baixa).
 * - Custo unitário da compra por produto: Σ custo de aquisição das linhas do produto ÷ Σ quantidade do estoque, meio-par
 *   (NBR 5891), em centavos — só exibição; o custo médio é do razão.
 * - Alta do custo: alerta quando o novo passa de 10 % sobre o anterior (novo × 100 > anterior × 110, sem arredondar).
 */
export type PayableInstallment = { number: number; days: number; dueDate: string; amountCents: number };

export function termsFor(orderTerms: ReadonlyArray<PaymentInstallmentTerm> | null, supplierTermsDays: number | null): PaymentInstallmentTerm[] {
  if (orderTerms && orderTerms.length > 0) return orderTerms.map((item) => ({ days: item.days, percentPpm: item.percentPpm }));
  return [{ days: supplierTermsDays ?? 0, percentPpm: PPM_TOTAL }];
}

/** AAAA-MM-DD + dias (UTC, sem fuso: é uma data de calendário). */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function payableInstallments(totalCents: number, terms: ReadonlyArray<PaymentInstallmentTerm>, baseDate: string): PayableInstallment[] {
  return installmentAmounts(totalCents, { installments: terms.map((item) => ({ ...item })) })
    .map((item, index) => ({ number: index + 1, days: item.days, dueDate: addDays(baseDate, item.days), amountCents: item.amountCents }));
}

export type ProductPurchaseCost = { productId: string; costCents: number; qtyMilli: number; unitCostCents: number };

/** Custo unitário da compra por produto (linhas do mesmo produto somadas). Produto sem custo ou sem quantidade fica de fora. */
export function unitCostsByProduct(lines: ReadonlyArray<{ productId: string; costCents: number; stockQtyMilli: number }>): ProductPurchaseCost[] {
  const sums = new Map<string, { cost: bigint; qty: bigint }>();
  for (const line of lines) {
    const current = sums.get(line.productId) ?? { cost: 0n, qty: 0n };
    sums.set(line.productId, { cost: current.cost + BigInt(line.costCents), qty: current.qty + BigInt(line.stockQtyMilli) });
  }
  return [...sums.entries()]
    .filter(([, sum]) => sum.cost > 0n && sum.qty > 0n)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([productId, sum]) => ({
      productId, costCents: Number(sum.cost), qtyMilli: Number(sum.qty), unitCostCents: Number(divideRoundHalfEven(sum.cost * 1000n, sum.qty)),
    }));
}

/** Subiu mais de 10 %? (comparação exata em inteiros) */
export function costRoseMoreThanTenPercent(previousCents: number, newCents: number): boolean {
  return previousCents > 0 && BigInt(newCents) * 100n > BigInt(previousCents) * 110n;
}

/** Alta em pontos-base (1250 = 12,50 %), meio-par. */
export function increaseBp(previousCents: number, newCents: number): number {
  return Number(divideRoundHalfEven((BigInt(newCents) - BigInt(previousCents)) * 10_000n, BigInt(previousCents)));
}

/** "12,5%" a partir dos pontos-base (sem float). */
export function percentText(bp: number): string {
  const whole = Math.trunc(bp / 100);
  const rest = bp % 100;
  if (rest === 0) return `${whole}%`;
  const decimals = String(rest).padStart(2, '0').replace(/0$/u, '');
  return `${whole},${decimals}%`;
}
