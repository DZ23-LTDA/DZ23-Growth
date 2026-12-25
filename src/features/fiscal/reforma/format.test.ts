import { describe, expect, it } from "vitest";

import { hojeNoFuso } from "@/lib/date-br";

import { cnpjText, monthStartOf, ppmToPercent } from "./format";

describe("formatos da aba Reforma (F4-I6)", () => {
  it("alíquota em ppm vira percentual só de texto", () => {
    expect(ppmToPercent(180_000)).toBe("18%");
    expect(ppmToPercent(9_000)).toBe("0,9%");
    expect(ppmToPercent(1_000)).toBe("0,1%");
    expect(ppmToPercent(12_345)).toBe("1,2345%");
    expect(ppmToPercent(0)).toBe("0%");
    expect(ppmToPercent(2_650_000)).toBe("265%");
  });

  it("CNPJ ganha máscara; texto fora de 14 dígitos volta como veio", () => {
    expect(cnpjText("11222333000181")).toBe("11.222.333/0001-81");
    expect(cnpjText("11.222.333/0001-81")).toBe("11.222.333/0001-81");
    expect(cnpjText("123")).toBe("123");
  });

  it("o primeiro dia do mês é o do dia de Brasília, mesmo quando UTC já virou o mês", () => {
    expect(monthStartOf(hojeNoFuso("America/Sao_Paulo", new Date("2026-12-11T01:30:00.000Z")))).toBe("2026-12-01");
    // 22h30 de 31/12 em Brasília = 01h30 de 01/01 em UTC.
    expect(monthStartOf(hojeNoFuso("America/Sao_Paulo", new Date("2027-01-01T01:30:00.000Z")))).toBe("2026-12-01");
  });
});
