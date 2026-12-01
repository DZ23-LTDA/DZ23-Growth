import { describe, expect, it } from "vitest";
import { formatCpfCnpj, isValidCpfCnpjLength } from "./input-formatters";

// F1-FIX2: a máscara de CPF/CNPJ não apaga as letras do CNPJ alfanumérico; CPF continua numérico.
describe("formatCpfCnpj com CNPJ alfanumérico", () => {
  it("mantém as letras (em maiúsculas) e aplica a máscara do CNPJ", () => {
    expect(formatCpfCnpj("12abc34501de35")).toBe("12.ABC.345/01DE-35");
    expect(formatCpfCnpj("12.ABC.345/01DE-35")).toBe("12.ABC.345/01DE-35");
  });

  it("mascara o CNPJ alfanumérico ainda incompleto como CNPJ, não como CPF", () => {
    expect(formatCpfCnpj("12ABC")).toBe("12.ABC");
  });

  it("CPF continua só com números", () => {
    expect(formatCpfCnpj("123.456.789-01")).toBe("123.456.789-01");
  });

  it("tamanho válido: CPF de 11 dígitos ou CNPJ de 14 posições (12 letras/números + 2 dígitos)", () => {
    expect(isValidCpfCnpjLength("12.ABC.345/01DE-35")).toBe(true);
    expect(isValidCpfCnpjLength("11.222.333/0001-81")).toBe(true);
    expect(isValidCpfCnpjLength("123.456.789-01")).toBe(true);
    expect(isValidCpfCnpjLength("12ABC34501DEAB")).toBe(false);
    expect(isValidCpfCnpjLength("123.456.789-0A")).toBe(false);
  });
});
