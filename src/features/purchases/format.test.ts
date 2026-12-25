import { describe, expect, it } from "vitest";

import {
  centsToInput, describeConversion, formatAverageCost, formatCents, formatCentsOrDash, formatDateBR, formatFactor, formatQty, parseFactor4, parseMoneyToCents, parsePercentPpm, ppmToPercentInput,
} from "./format";

describe("formatação de Compras (F5-F1)", () => {
  it("dinheiro em centavos aparece em reais, e o que falta aparece como traço", () => {
    expect(formatCents(123456).replace(/\s/gu, " ")).toBe("R$ 1.234,56");
    expect(formatCentsOrDash(undefined)).toBe("—");
    expect(formatCentsOrDash(0).replace(/\s/gu, " ")).toBe("R$ 0,00");
  });

  it("data vira DD/MM/AAAA", () => {
    expect(formatDateBR("2026-12-30", "America/Sao_Paulo")).toBe("30/12/2026");
    expect(formatDateBR("2026-12-30T10:00:00.000Z", "America/Sao_Paulo")).toBe("30/12/2026");
    expect(formatDateBR(null, "America/Sao_Paulo")).toBe("—");
  });

  it("G-10: data com hora usa o horário de Brasília (30/12 22:30 não vira 31/12)", () => {
    expect(formatDateBR("2026-12-31T01:30:00.000Z", "America/Sao_Paulo")).toBe("30/12/2026");
    expect(formatDateBR("2026-12-31T03:00:00.000Z", "America/Sao_Paulo")).toBe("31/12/2026");
    // Data pura não muda de dia, qualquer que seja o fuso.
    expect(formatDateBR("2026-12-31", "America/Sao_Paulo")).toBe("31/12/2026");
  });

  it("P-d: percentual da parcela vira ppm e volta para o campo", () => {
    expect(parsePercentPpm("100")).toBe(1_000_000);
    expect(parsePercentPpm("33,3334")).toBe(333_334);
    expect(parsePercentPpm("0")).toBeNull();
    expect(parsePercentPpm("101")).toBeNull();
    expect(parsePercentPpm("50.5")).toBeNull();
    expect(ppmToPercentInput(500_000)).toBe("50");
    expect(ppmToPercentInput(333_334)).toBe("33,3334");
  });

  it("quantidade em milésimos aparece com até 3 casas e vírgula", () => {
    expect(formatQty(1500)).toBe("1,5");
    expect(formatQty(12000)).toBe("12");
    expect(formatQty(1)).toBe("0,001");
  });

  it("fator e conversão: CX = 12 UN", () => {
    expect(formatFactor(120000)).toBe("12");
    expect(formatFactor(5000)).toBe("0,5");
    expect(describeConversion("CX", 120000, "UN")).toBe("CX = 12 UN");
  });

  it("custo médio de 4 casas aparece com vírgula", () => {
    expect(formatAverageCost("11.0000")).toBe("R$ 11,0000");
    expect(formatAverageCost(null)).toBe("—");
  });

  it("lê o preço digitado em centavos inteiros, com ou sem milhar", () => {
    expect(parseMoneyToCents("12,50")).toBe(1250);
    expect(parseMoneyToCents("1.234,50")).toBe(123450);
    expect(parseMoneyToCents("12")).toBe(1200);
    expect(parseMoneyToCents("12,5")).toBe(1250);
    expect(parseMoneyToCents("0,01")).toBe(1);
    expect(parseMoneyToCents("12.50")).toBeNull();
    expect(parseMoneyToCents("12,505")).toBeNull();
    expect(parseMoneyToCents("abc")).toBeNull();
    expect(parseMoneyToCents("")).toBeNull();
  });

  it("lê o fator de conversão (×10⁴) só com vírgula e maior que zero", () => {
    expect(parseFactor4("12")).toBe(120000);
    expect(parseFactor4("0,5")).toBe(5000);
    expect(parseFactor4("1,2345")).toBe(12345);
    expect(parseFactor4("0")).toBeNull();
    expect(parseFactor4("1.5")).toBeNull();
    expect(parseFactor4("1,23456")).toBeNull();
  });

  it("devolve ao campo o texto que a pessoa lê", () => {
    expect(centsToInput(1250)).toBe("12,50");
  });
});
