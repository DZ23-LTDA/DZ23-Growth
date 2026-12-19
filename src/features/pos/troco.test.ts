import { describe, expect, it } from "vitest";

import { paymentSituation } from "./troco";

/**
 * F5-D7: o troco é a ÚNICA conta do caixa no navegador (o servidor confere: Σ pagamentos − troco = total; troco ≤ dinheiro).
 */
describe("troco (única conta local do caixa)", () => {
  it("dinheiro a mais vira troco", () => {
    expect(paymentSituation(4990, [{ method: "dinheiro", amountCents: 5000 }])).toEqual({ paidCents: 5000, missingCents: 0, changeCents: 10, valid: true, reason: null });
  });

  it("pagamento exato: sem troco", () => {
    expect(paymentSituation(4990, [{ method: "pix", amountCents: 2000 }, { method: "dinheiro", amountCents: 2990 }])).toMatchObject({ changeCents: 0, missingCents: 0, valid: true });
  });

  it("faltando: diz quanto falta e não deixa confirmar", () => {
    expect(paymentSituation(4990, [{ method: "dinheiro", amountCents: 1000 }])).toMatchObject({ missingCents: 3990, changeCents: 0, valid: false });
  });

  it("troco só sai do dinheiro: Pix ou cartão a mais não vira troco", () => {
    expect(paymentSituation(4990, [{ method: "pix", amountCents: 6000 }])).toMatchObject({ valid: false, reason: "O troco só sai do dinheiro: ajuste o valor do Pix ou do cartão para o total." });
    expect(paymentSituation(4990, [{ method: "credito", amountCents: 3000 }, { method: "dinheiro", amountCents: 2500 }])).toMatchObject({ changeCents: 510, valid: true });
  });

  it("sem forma ou com valor zero não confirma", () => {
    expect(paymentSituation(4990, [])).toMatchObject({ valid: false });
    expect(paymentSituation(4990, [{ method: "dinheiro", amountCents: 0 }])).toMatchObject({ valid: false });
  });
});
