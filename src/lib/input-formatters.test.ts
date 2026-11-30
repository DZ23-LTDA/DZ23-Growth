import { describe, expect, it } from "vitest";
import {
  formatBrazilPhone,
  formatCep,
  formatCpfCnpj,
  isValidBrazilPhoneLength,
  isValidCepLength,
  isValidCpfCnpjLength,
} from "./input-formatters";

describe("formatadores brasileiros", () => {
  it("formata CPF e CNPJ sem aceitar caracteres extras", () => {
    expect(formatCpfCnpj("12345678901")).toBe("123.456.789-01");
    expect(formatCpfCnpj("12.345.678/0001-90 texto")).toBe("12.345.678/0001-90");
    expect(isValidCpfCnpjLength("123.456.789-01")).toBe(true);
  });

  it("formata CEP e telefone nos padrões brasileiros", () => {
    expect(formatCep("01310930")).toBe("01310-930");
    expect(formatBrazilPhone("5511999999999")).toBe("(11) 99999-9999");
    expect(isValidCepLength("01310-930")).toBe(true);
    expect(isValidBrazilPhoneLength("+55 (11) 99999-9999")).toBe(true);
  });
});

