import { describe, expect, it } from "vitest";

import { formatCents as formatCentsDoApp } from "@/features/banking/format";
import { formatBp, formatCell, formatCents, formatDateBR, formatDays, formatInstant, formatInteger, formatMilli } from "./format";

describe("formatação dos relatórios (só texto: o servidor manda tudo pronto)", () => {
  it("centavos inteiros viram reais: 62000 = R$ 620,00; negativo = -R$ 1,00; milhar com ponto", () => {
    expect(formatCents(62000)).toBe("R$ 620,00");
    expect(formatCents(-100)).toBe("-R$ 1,00");
    // R-F6-22: igual ao resto do sistema (mesmo sinal, mesmo espaço depois de "R$").
    for (const cents of [-100, -5, -123456789, 0, 5, 62000, 123456789]) expect(formatCents(cents)).toBe(formatCentsDoApp(cents));
    expect(formatCents(5)).toBe("R$ 0,05");
    expect(formatCents(0)).toBe("R$ 0,00");
    expect(formatCents(123456789)).toBe("R$ 1.234.567,89");
  });

  it("pontos-base: 5500 = '+55,00 %' com sinal; 2000 = '20,00 %' sem sinal; negativo mantém o menos; null = sem base", () => {
    expect(formatBp(5500, { signed: true })).toBe("+55,00 %");
    expect(formatBp(2000)).toBe("20,00 %");
    expect(formatBp(-1250, { signed: true })).toBe("-12,50 %");
    expect(formatBp(0, { signed: true })).toBe("0,00 %");
    expect(formatBp(6667)).toBe("66,67 %");
    expect(formatBp(null)).toBe("sem base");
  });

  it("milésimos viram quantidade sem zeros sobrando; dias e contagens em português", () => {
    expect(formatMilli(1500)).toBe("1,5");
    expect(formatMilli(2000)).toBe("2");
    expect(formatMilli(12345)).toBe("12,345");
    expect(formatMilli(-250)).toBe("-0,25");
    expect(formatDays(1)).toBe("1 dia");
    expect(formatDays(12)).toBe("12 dias");
    expect(formatInteger(12345)).toBe("12.345");
  });

  it("data de negócio AAAA-MM-DD vira DD/MM/AAAA sem passar pelo Date (o fuso do aparelho não muda o dia)", () => {
    expect(formatDateBR("2026-12-21")).toBe("21/12/2026");
    expect(formatDateBR("lixo")).toBe("lixo");
  });

  it("instante é mostrado no fuso da empresa", () => {
    expect(formatInstant("2026-12-22T01:30:00.000Z", "America/Sao_Paulo")).toMatch(/21\/12\/2026.*22:30/u);
    expect(formatInstant("2026-12-22T01:30:00.000Z", "America/Manaus")).toMatch(/21\/12\/2026.*21:30/u);
    expect(formatInstant("não é data", "America/Sao_Paulo")).toBe("—");
  });

  it("célula pelo tipo da coluna: nulo vira traço, nunca zero", () => {
    expect(formatCell(42000, "centavos")).toBe("R$ 420,00");
    expect(formatCell(3000, "pontos_base")).toBe("30,00 %");
    expect(formatCell(null, "centavos")).toBe("—");
    expect(formatCell(undefined, "inteiro")).toBe("—");
    expect(formatCell("Canal", "texto")).toBe("Canal");
    expect(formatCell("2026-12-01", "data")).toBe("01/12/2026");
    expect(formatCell(2500, "milesimos")).toBe("2,5");
    expect(formatCell(7, "dias")).toBe("7 dias");
    expect(formatCell("texto onde era número", "centavos")).toBe("texto onde era número");
  });
});
