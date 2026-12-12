import { describe, expect, it } from "vitest";

import { FINANCE_ORIGINS } from "../../../backend/shared/src/finance";

import { ORIGIN_LABELS, originSeal } from "./format";

describe("origens dos títulos (F4-H4)", () => {
  it("dá nome a toda origem que o servidor conhece, inclusive as da nota fiscal", () => {
    for (const origin of FINANCE_ORIGINS) expect(ORIGIN_LABELS[origin], origin).toBeTruthy();
    expect(ORIGIN_LABELS.nota_fiscal).toBe("Crédito de devolução (nota fiscal)");
    expect(ORIGIN_LABELS.nota_recebida).toBe("Nota fiscal recebida");
  });

  it("o selo do título vindo da nota recebida usa o nome da origem", () => {
    expect(originSeal("nota_recebida", "123")).toBe("Origem: Nota fiscal recebida");
    expect(originSeal("nota_fiscal", null)).toBe("Origem: Crédito de devolução (nota fiscal)");
  });
});
