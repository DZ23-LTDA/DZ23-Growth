import { afterEach, describe, expect, it } from "vitest";

import { formatDayOrInstant, formatInstant, isoToLocalInput, localInputToIso } from "./instante";

/* FUSO-3: o formatador único. 23h30 de 09/12 e 00h30 de 10/12 no relógio de cada empresa; computador em outro fuso não muda nada. */
const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z" },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z" },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z" },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z" },
] as const;
const originalTz = process.env.TZ;
afterEach(() => { if (originalTz === undefined) delete process.env.TZ; else process.env.TZ = originalTz; });

describe("formatInstant", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: os dois lados da virada, com o computador na Nova Zelândia`, () => {
      process.env.TZ = "Pacific/Auckland";
      expect([formatInstant(antes, zone), formatInstant(depois, zone)]).toEqual(["09/12/2026 23:30", "10/12/2026 00:30"]);
      expect([formatInstant(antes, zone, "data"), formatInstant(depois, zone, "hora")]).toEqual(["09/12/2026", "00:30"]);
      expect(localInputToIso("2026-12-09T23:30", zone)).toBe(new Date(antes).toISOString());
      expect(isoToLocalInput(depois, zone)).toBe("2026-12-10T00:30");
    });
  }

  it("os estilos escrevem o que as telas já escreviam em São Paulo", () => {
    const at = "2026-01-05T12:07:03Z";
    const sp = "America/Sao_Paulo";
    const old = (options?: Intl.DateTimeFormatOptions) => new Date(at).toLocaleString("pt-BR", { timeZone: sp, ...options });
    expect(formatInstant(at, sp, "completo")).toBe(old());
    expect(formatInstant(at, sp, "curto")).toBe(old({ dateStyle: "short", timeStyle: "short" }));
    expect(formatInstant(at, sp, "hora")).toBe("09:07");
    expect(formatInstant(at, sp, "hora-segundos")).toBe("09:07:03");
    expect(formatInstant(at, sp, "extenso")).toBe("05 de janeiro de 2026");
  });

  it("fuso ainda não lido: hora de Brasília, dizendo que é de Brasília", () => {
    expect(formatInstant("2026-12-10T03:30:00Z", null)).toBe("10/12/2026 00:30 (horário de Brasília)");
    expect(localInputToIso("2026-12-09T23:30", null)).toBeNull();
  });

  it("vazio, inválido e dia puro", () => {
    expect([formatInstant(null, "America/Manaus"), formatInstant("lixo", "America/Manaus"), formatInstant("", "America/Manaus", "data", "")]).toEqual(["—", "—", ""]);
    expect(formatDayOrInstant("2026-12-01", "America/Rio_Branco")).toBe("01/12/2026");
    expect(formatDayOrInstant("2026-12-10T04:30:00Z", "America/Rio_Branco")).toBe("09/12/2026");
    expect([isoToLocalInput("nao é data", "America/Manaus"), isoToLocalInput("", "America/Manaus")]).toEqual(["", ""]);
    expect([localInputToIso("2026-12-31T25:00", "America/Manaus"), localInputToIso("", "America/Manaus")]).toEqual([null, null]);
  });
});