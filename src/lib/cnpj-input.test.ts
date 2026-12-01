import { describe, expect, it } from "vitest";

import { canLookupCnpj, sanitizeCnpjInput } from "./cnpj-input";

// F1-FIX1 item 4: o campo de CNPJ do cadastro da empresa aceita o CNPJ alfanumérico.
describe("campo de CNPJ do cadastro da empresa", () => {
  it("mantém letras (em maiúsculas), dígitos e a máscara; tira o resto", () => {
    expect(sanitizeCnpjInput("12.abc.345/01de-35")).toBe("12.ABC.345/01DE-35");
    expect(sanitizeCnpjInput("11 222 333 0001 81!")).toBe("112223330001 81".replace(/ /g, ""));
  });

  it("limita ao tamanho do CNPJ com máscara (18)", () => {
    expect(sanitizeCnpjInput("1".repeat(30))).toHaveLength(18);
  });

  it("libera a busca só com CNPJ válido, numérico ou alfanumérico", () => {
    expect(canLookupCnpj("12.ABC.345/01DE-35")).toBe(true);
    expect(canLookupCnpj("11222333000181")).toBe(true);
    expect(canLookupCnpj("12.345.678/0001-90")).toBe(false);
    expect(canLookupCnpj("12ABC")).toBe(false);
  });
});
