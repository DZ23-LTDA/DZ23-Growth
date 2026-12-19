import { describe, expect, it } from "vitest";

import { legacyItemsToCart, quantityToMilli } from "./legacy-cart";

/**
 * G-13 — a ponte da venda suspensa/orçamento (reais, quantidade decimal) para o carrinho novo (centavos, milésimos) não pode
 * jogar item fora calada: quantidade com ruído de ponto flutuante é arredondada a 3 casas (meio para o par) e o que não é
 * levado (quantidade inválida, desconto por item) vira aviso.
 */
describe("legacy-cart — ponte do carrinho antigo (G-13)", () => {
  it("quantidade com ruído de ponto flutuante vira milésimos (meio para o par), sem descartar", () => {
    expect(quantityToMilli(0.30000000000000004)).toBe(300);
    expect(quantityToMilli(1.1 + 2.2)).toBe(3300);
    expect(quantityToMilli(2)).toBe(2000);
    expect(quantityToMilli(0.0125)).toBe(12);
    expect(quantityToMilli(0.0135)).toBe(14);
    expect(quantityToMilli(1.23456)).toBe(1235);
  });

  it("quantidade zero, negativa ou que não é número não vira linha", () => {
    expect(quantityToMilli(0)).toBeNull();
    expect(quantityToMilli(-1)).toBeNull();
    expect(quantityToMilli(Number.NaN)).toBeNull();
    expect(quantityToMilli(0.0004)).toBeNull();
  });

  it("item com ruído de ponto flutuante é levado; o que fica de fora (e o desconto por item) gera o aviso", () => {
    const result = legacyItemsToCart([
      { productId: "p-1", name: "Queijo SINTETICO", unitPrice: 50, quantity: 0.30000000000000004 },
      { productId: "p-2", name: "Pão SINTETICO", unitPrice: 1.1, quantity: 2, discount: 0.5 },
      { productId: "p-3", name: "Item quebrado SINTETICO", unitPrice: 3, quantity: 0 },
    ]);
    expect(result.lines).toEqual([
      { productId: "p-1", name: "Queijo SINTETICO", qtyMilli: 300, unitPriceCents: 5000, labelCents: null, fixedQty: false },
      { productId: "p-2", name: "Pão SINTETICO", qtyMilli: 2000, unitPriceCents: 110, labelCents: null, fixedQty: false },
    ]);
    expect(result.warning).toBe(
      "Confira o carrinho antes de cobrar: 1 item sem quantidade válida ficou de fora e o desconto por item de 1 item não foi levado (use o desconto da venda).",
    );
  });

  it("tudo levado e sem desconto por item: sem aviso", () => {
    const result = legacyItemsToCart([{ productId: "p-1", name: "Pão SINTETICO", unitPrice: 1.1, quantity: 3 }]);
    expect(result.lines).toHaveLength(1);
    expect(result.warning).toBeNull();
  });
});
