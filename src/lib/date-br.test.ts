import { describe, expect, it } from "vitest";
import { chaveDoMes, diasDepoisLocal, hojeLocal, isDateOnly, mesDoVencimento } from "./date-br";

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
});
