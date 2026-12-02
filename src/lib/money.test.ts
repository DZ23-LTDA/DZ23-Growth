import { describe, expect, it } from "vitest";
import { cartTotals, formatBRL, fromCents, parseBrazilianNumber, toCents } from "./money";

/** F2-FIX5 item 1: o PDV soma em centavos inteiros (3 × R$ 1,10 = R$ 3,30, sem sobra de ponto flutuante). */
describe("dinheiro em centavos", () => {
  it("converte reais em centavos sem erro de ponto flutuante", () => {
    expect(toCents(1.1)).toBe(110);
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(toCents(1.005)).toBe(101);
    expect(toCents(Number.NaN)).toBe(0);
    expect(fromCents(330)).toBe(3.3);
  });

  it("3 × R$ 1,10 dá exatamente R$ 3,30 e o pagamento de R$ 3,30 é suficiente", () => {
    const t = cartTotals({
      items: [{ unitPrice: 1.1, quantity: 3 }],
      discount: 0,
      payments: [{ amount: 3.3 }],
    });
    expect(t.subtotal).toBe(3.3);
    expect(t.total).toBe(3.3);
    expect(t.paid).toBe(3.3);
    expect(t.sufficient).toBe(true);
    expect(t.change).toBe(0);
    expect(t.remaining).toBe(0);
  });

  it("calcula troco, desconto de item e desconto geral em centavos", () => {
    const t = cartTotals({
      items: [{ unitPrice: 19.9, quantity: 3, discount: 0.7 }, { unitPrice: 0.1, quantity: 7 }],
      discount: 1.1,
      payments: [{ amount: 50 }, { amount: 10.3 }],
    });
    expect(t.subtotal).toBe(59.7);
    expect(t.total).toBe(58.6);
    expect(t.paid).toBe(60.3);
    expect(t.change).toBe(1.7);
    expect(t.sufficient).toBe(true);
  });

  it("desconto negativo é tratado como zero e o total nunca fica negativo", () => {
    expect(cartTotals({ items: [{ unitPrice: 10, quantity: 1 }], discount: -5, payments: [] }).total).toBe(10);
    expect(cartTotals({ items: [{ unitPrice: 10, quantity: 1 }], discount: 50, payments: [] }).total).toBe(0);
    expect(cartTotals({ items: [{ unitPrice: 10, quantity: 1, discount: -3 }], discount: 0, payments: [] }).subtotal).toBe(10);
  });

  it("pagamento um centavo menor é insuficiente", () => {
    const t = cartTotals({ items: [{ unitPrice: 3.3, quantity: 1 }], discount: 0, payments: [{ amount: 3.29 }] });
    expect(t.sufficient).toBe(false);
    expect(t.remaining).toBe(0.01);
  });

  it("formata em real brasileiro com vírgula", () => {
    expect(formatBRL(59.7).replace(/\s/g, " ")).toBe("R$ 59,70");
    expect(formatBRL(1234.5).replace(/\s/g, " ")).toBe("R$ 1.234,50");
  });
});

/** F2-FIX5 item 8: a importação aceita "1.234,56" (formato brasileiro). */
describe("parseBrazilianNumber", () => {
  it.each([
    ["1.234,56", 1234.56],
    ["1234,56", 1234.56],
    ["10", 10],
    ["R$ 2.000,00", 2000],
    ["0,5", 0.5],
    ["1234.56", 1234.56],
    ["1.234.567,89", 1234567.89],
  ])("%s vira %d", (raw, expected) => {
    expect(parseBrazilianNumber(raw)).toBe(expected);
  });

  it.each(["", "abc", "1,2,3", "1.23.4,5", "--1"])("recusa %j", (raw) => {
    expect(Number.isNaN(parseBrazilianNumber(raw))).toBe(true);
  });
});
