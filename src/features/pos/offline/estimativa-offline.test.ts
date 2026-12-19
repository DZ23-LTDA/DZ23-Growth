import { describe, expect, it } from "vitest";

import { estimateOfflineTotal } from "./estimativa-offline";

/**
 * F5-D7: sem internet não há prévia do servidor. O total da venda offline é ESTIMADO com a mesma regra do servidor (linha =
 * qtd × preço ÷ 1000 com meio para o par, sem desconto — desconto manual só online) e recalculado na sincronização.
 */
describe("estimativa do total da venda offline", () => {
  it("soma as linhas com a regra do servidor", () => {
    expect(estimateOfflineTotal([{ qtyMilli: 2000, unitPriceCents: 110 }, { qtyMilli: 1000, unitPriceCents: 2590 }])).toBe(2810);
  });

  it("quantidade fracionada arredonda meio para o par, como o servidor", () => {
    // 0,125 kg × R$ 0,20 = 2,5 centavos → 2 (par); 0,375 × 0,20 = 7,5 → 8 (par).
    expect(estimateOfflineTotal([{ qtyMilli: 125, unitPriceCents: 20 }])).toBe(2);
    expect(estimateOfflineTotal([{ qtyMilli: 375, unitPriceCents: 20 }])).toBe(8);
  });

  it("carrinho vazio = 0", () => {
    expect(estimateOfflineTotal([])).toBe(0);
  });
});
