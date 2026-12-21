import { describe, expect, it } from "vitest";
import { chaveDoMes, diasDepoisLocal, hojeLocal, hojeNoFuso, instanteDoPrazo, isDateOnly, mesDoVencimento } from "./date-br";

describe("instanteDoPrazo (T-O18-06: data impossível não vira instante)", () => {
  it("data impossível no formato de data pura dá NaN (o Date do navegador a rolaria para março)", () => {
    expect(Number.isNaN(instanteDoPrazo("2026-02-30"))).toBe(true);
    expect(Number.isNaN(instanteDoPrazo("2026-13-45"))).toBe(true);
  });
  it("instante com horário e data pura válida viram milissegundos; texto solto dá NaN", () => {
    expect(instanteDoPrazo("2026-12-21T10:00:00.000Z")).toBe(Date.parse("2026-12-21T10:00:00.000Z"));
    expect(instanteDoPrazo("2026-12-21")).toBe(Date.parse("2026-12-21"));
    expect(Number.isNaN(instanteDoPrazo("nao-e-data"))).toBe(true);
  });
});

describe("hojeNoFuso (T-O18-03: dia no fuso da empresa)", () => {
  it("às 23h30 de 21/12 em Manaus já é 22/12 em Brasília e UTC; em Manaus ainda é 21/12", () => {
    const instante = new Date("2026-12-22T03:30:00Z");
    expect(hojeNoFuso("America/Manaus", instante)).toBe("2026-12-21");
    expect(hojeNoFuso("America/Sao_Paulo", instante)).toBe("2026-12-22");
    expect(hojeLocal(instante)).toBe("2026-12-22");
  });
  it("fuso à frente de Brasília vira o dia antes", () => {
    expect(hojeNoFuso("Asia/Tokyo", new Date("2026-12-21T16:00:00Z"))).toBe("2026-12-22");
  });
  it("fuso inválido cai em Brasília", () => {
    const instante = new Date("2026-12-22T03:30:00Z");
    expect(hojeNoFuso("Nao/Existe", instante)).toBe("2026-12-22");
    expect(hojeNoFuso("", instante)).toBe("2026-12-22");
  });
  it("sem instante usa o relógio atual", () => {
    expect(hojeNoFuso("America/Manaus")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("hojeLocal (fuso de Brasília)", () => {
  it("às 22h de Brasília ainda é o mesmo dia (UTC já virou)", () => {
    // 2026-12-01 22:30 em Brasília = 2026-12-02 01:30 UTC
    expect(hojeLocal(new Date("2026-12-02T01:30:00Z"))).toBe("2026-12-01");
  });
  it("de manhã devolve o dia certo", () => {
    expect(hojeLocal(new Date("2026-12-01T12:00:00Z"))).toBe("2026-12-01");
  });
  it("soma dias a partir do dia de Brasília", () => {
    expect(diasDepoisLocal(7, new Date("2026-12-02T01:30:00Z"))).toBe("2026-12-08");
    expect(diasDepoisLocal(365, new Date("2026-12-02T01:30:00Z"))).toBe("2027-12-01");
  });
});

describe("mesDoVencimento", () => {
  it("usa o mês da data gravada, sem converter para o fuso local", () => {
    // gravado à meia-noite UTC do dia 1º: em Brasília seria dia 31 do mês anterior
    expect(mesDoVencimento("2026-12-01T00:00:00.000Z")).toBe("2026-12");
    expect(mesDoVencimento("2027-01-15")).toBe("2027-01");
  });
  it("chave do mês de referência", () => {
    expect(chaveDoMes(new Date(2026, 11, 1))).toBe("2026-12");
  });
});

describe("isDateOnly (T-O17-07: regra única de data pura)", () => {
  it("aceita só o formato AAAA-MM-DD", () => {
    expect(isDateOnly("2026-12-21")).toBe(true);
  });
  it("recusa instante, formato brasileiro, vazio e texto com sobra", () => {
    expect(isDateOnly("2026-12-21T00:00:00.000Z")).toBe(false);
    expect(isDateOnly("21/12/2026")).toBe(false);
    expect(isDateOnly("")).toBe(false);
    expect(isDateOnly(" 2026-12-21")).toBe(false);
    expect(isDateOnly("2026-12-21\n")).toBe(false);
  });
  it("T-O18-06: confere o dia de calendário (mês 1-12, dia dentro do mês, ano bissexto)", () => {
    expect(isDateOnly("2026-02-30")).toBe(false);
    expect(isDateOnly("2026-13-45")).toBe(false);
    expect(isDateOnly("2027-02-29")).toBe(false);
    expect(isDateOnly("2026-04-31")).toBe(false);
    expect(isDateOnly("2026-00-10")).toBe(false);
    expect(isDateOnly("2026-12-00")).toBe(false);
    expect(isDateOnly("2028-02-29")).toBe(true);
    expect(isDateOnly("2026-12-21")).toBe(true);
    expect(isDateOnly("2026-12-31")).toBe(true);
  });
  it("T-O18-06: ano de 2 dígitos (0099) e século não bissexto (0100, 1900) não confundem a conta", () => {
    expect(isDateOnly("0099-12-31")).toBe(true);
    expect(isDateOnly("0100-02-29")).toBe(false);
    expect(isDateOnly("1900-02-29")).toBe(false);
    expect(isDateOnly("2000-02-29")).toBe(true);
  });
});
