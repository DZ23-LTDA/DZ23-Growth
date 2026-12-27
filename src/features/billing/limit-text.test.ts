import { describe, expect, it } from "vitest";
import { PLAN_LIMITS } from "@matrix";
import { formatLimitValue } from "./limit-text";

describe("limite do plano na tela", () => {
  it("notas fiscais: o número de cada plano, e Ilimitado (nunca -1) no maior", () => {
    expect(Object.values(PLAN_LIMITS).map((limits) => formatLimitValue(limits.fiscalDocumentsPerMonth))).toEqual(["50", "200", "1.000", "Ilimitado"]);
  });

  it("número com separador e nulo como Ilimitado; zero continua zero", () => {
    expect(formatLimitValue(5000)).toBe("5.000");
    expect(formatLimitValue(0)).toBe("0");
    expect(formatLimitValue(null)).toBe("Ilimitado");
  });
});
