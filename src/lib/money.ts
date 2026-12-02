/**
 * F2-FIX5 — dinheiro no navegador em centavos inteiros.
 *
 * Somar reais em ponto flutuante faz 3 × 1,10 virar 3,3000000000000003, e aí "pago 3,30" parece
 * menor que o total. Aqui toda soma e comparação é feita em centavos (inteiros) e só o resultado
 * volta a reais, já com 2 casas exatas.
 */
import { formatCurrency } from "@/utils";

/** Reais → centavos inteiros. O ajuste de 4 casas evita que 1,005 × 100 = 100,4999… arredonde para baixo. */
export function toCents(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Number((value * 100).toFixed(4)));
}

export function fromCents(cents: number): number {
  return cents / 100;
}

/** "R$ 1.234,50" — real brasileiro com vírgula. */
export function formatBRL(value: number): string {
  return formatCurrency(Number.isFinite(value) ? value : 0);
}

export interface CartLine {
  unitPrice: number;
  quantity: number;
  discount?: number;
}

export interface CartTotals {
  subtotal: number;
  total: number;
  paid: number;
  change: number;
  remaining: number;
  /** Pago cobre o total (comparação em centavos). */
  sufficient: boolean;
}

/** Subtotal, total, pago, troco e restante do carrinho, somados em centavos. Descontos negativos valem zero. */
export function cartTotals(input: {
  items: readonly CartLine[];
  discount: number;
  payments: readonly { amount: number }[];
}): CartTotals {
  const subtotalCents = input.items.reduce((acc, item) => {
    const line = toCents(item.unitPrice * item.quantity);
    return acc + line - Math.max(0, toCents(item.discount ?? 0));
  }, 0);
  const discountCents = Math.max(0, toCents(input.discount));
  const totalCents = Math.max(0, subtotalCents - discountCents);
  const paidCents = input.payments.reduce((acc, payment) => acc + toCents(payment.amount), 0);
  return {
    subtotal: fromCents(subtotalCents),
    total: fromCents(totalCents),
    paid: fromCents(paidCents),
    change: fromCents(Math.max(0, paidCents - totalCents)),
    remaining: fromCents(Math.max(0, totalCents - paidCents)),
    sufficient: paidCents >= totalCents,
  };
}

/**
 * Número no formato brasileiro ("1.234,56", "R$ 2.000,00", "0,5") ou com ponto decimal simples
 * ("1234.56"). Devolve NaN quando o texto não é um número válido.
 */
export function parseBrazilianNumber(raw: string): number {
  const text = raw.replace(/R\$/i, "").replace(/\s/g, "");
  if (!text) return Number.NaN;
  // Vírgula decimal; pontos só como separador de milhar em grupos de 3.
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(text) || /^-?\d+(,\d+)?$/.test(text)) {
    return Number(text.replace(/\./g, "").replace(",", "."));
  }
  // Ponto decimal simples, sem vírgula ("1234.56").
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return Number.NaN;
}
