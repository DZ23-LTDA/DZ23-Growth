import { describe, expect, it } from "vitest";

import { inRange } from "./history-range";

/*
 * FUSO-TELAS: o filtro "De/Até" do histórico do PDV vale no relógio da EMPRESA. Antes lia `T00:00:00` / `T23:59:59` no relógio do
 * computador. Dia 09/12/2026 inteiro, em cada fuso (UTC): Noronha 02:00Z a 02:00Z+1, São Paulo 03:00Z, Manaus 04:00Z, Rio Branco 05:00Z.
 */
const FUSOS = [
  { zone: "America/Noronha", inicio: "2026-12-09T02:00:00.000Z" },
  { zone: "America/Sao_Paulo", inicio: "2026-12-09T03:00:00.000Z" },
  { zone: "America/Manaus", inicio: "2026-12-09T04:00:00.000Z" },
  { zone: "America/Rio_Branco", inicio: "2026-12-09T05:00:00.000Z" },
] as const;

describe("inRange: o dia do filtro é o da empresa", () => {
  for (const { zone, inicio } of FUSOS) {
    it(`${zone}: o dia 09/12 vai de ${inicio} até um instante antes do dia 10`, () => {
      const primeiro = Date.parse(inicio);
      const dia = 24 * 3_600_000;
      expect(inRange(new Date(primeiro - 1).toISOString(), "2026-12-09", "2026-12-09", zone)).toBe(false);
      expect(inRange(new Date(primeiro).toISOString(), "2026-12-09", "2026-12-09", zone)).toBe(true);
      expect(inRange(new Date(primeiro + dia - 1).toISOString(), "2026-12-09", "2026-12-09", zone)).toBe(true);
      expect(inRange(new Date(primeiro + dia).toISOString(), "2026-12-09", "2026-12-09", zone)).toBe(false);
    });
  }

  it("período de vários dias inclui o último dia inteiro", () => {
    expect(inRange("2026-12-11T02:59:59.000Z", "2026-12-09", "2026-12-10", "America/Sao_Paulo")).toBe(true);
    expect(inRange("2026-12-11T03:00:00.000Z", "2026-12-09", "2026-12-10", "America/Sao_Paulo")).toBe(false);
  });

  it("sem fuso lido, ou com dia vazio ou incompleto, o filtro por data não corta nada", () => {
    expect(inRange("2026-01-01T00:00:00.000Z", "2026-12-09", "2026-12-09", null)).toBe(true);
    expect(inRange("2026-01-01T00:00:00.000Z", "", "2026-12-09", "America/Manaus")).toBe(true);
    expect(inRange("2026-01-01T00:00:00.000Z", "2026-12-09", "2026-12-", "America/Manaus")).toBe(true);
  });

  it("o fuso do computador da pessoa não muda o resultado", () => {
    const original = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      expect(inRange("2026-12-09T04:00:00.000Z", "2026-12-09", "2026-12-09", "America/Manaus")).toBe(true);
      expect(inRange("2026-12-09T03:59:59.000Z", "2026-12-09", "2026-12-09", "America/Manaus")).toBe(false);
    } finally {
      if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
  });
});
