import { describe, expect, it } from "vitest";
import { formatBRL, fromCents, parseBrazilianNumber, toCents } from "./money";

/**
 * F2-FIX5 item 1: conversão em centavos inteiros (3 × R$ 1,10 = R$ 3,30, sem sobra de ponto flutuante).
 * F5-L1: `cartTotals` (soma do carrinho do PDV antigo no navegador) saiu com o caminho antigo; o total da venda é o do
 * servidor (`POST /api/pos/v2/sales/preview`, `computeSaleTotals`, testado no backend em centavos e meio-par).
 */
describe("dinheiro em centavos", () => {
  it("converte reais em centavos sem erro de ponto flutuante", () => {
    expect(toCents(1.1)).toBe(110);
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(toCents(1.005)).toBe(101);
    expect(toCents(Number.NaN)).toBe(0);
    expect(fromCents(330)).toBe(3.3);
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
