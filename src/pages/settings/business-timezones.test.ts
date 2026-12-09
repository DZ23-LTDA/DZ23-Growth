import { describe, expect, it } from "vitest";

import { BRAZIL_TIMEZONES, timezoneOptionLabel } from "./business-timezones";

const EXPECTED = [
  "America/Noronha", "America/Sao_Paulo", "America/Bahia", "America/Fortaleza", "America/Recife", "America/Maceio",
  "America/Belem", "America/Araguaina", "America/Manaus", "America/Cuiaba", "America/Campo_Grande", "America/Porto_Velho",
  "America/Boa_Vista", "America/Rio_Branco", "America/Eirunepe", "America/Santarem",
];

describe("FIX-TELAS2 item 5: zonas brasileiras do fuso da empresa", () => {
  it("tem exatamente as 16 zonas combinadas, sem repetir", () => {
    expect(BRAZIL_TIMEZONES.map((zone) => zone.id).sort()).toEqual([...EXPECTED].sort());
  });

  it("todo rótulo está em português com a cidade e o fuso (UTC−n)", () => {
    for (const zone of BRAZIL_TIMEZONES) {
      expect(zone.label, zone.id).toMatch(/UTC−[2-5]\)$/u);
    }
    expect(timezoneOptionLabel("America/Sao_Paulo")).toBe("Brasília e São Paulo (UTC−3)");
    expect(timezoneOptionLabel("America/Manaus")).toBe("Manaus (UTC−4)");
    expect(timezoneOptionLabel("America/Rio_Branco")).toBe("Rio Branco (UTC−5)");
    expect(timezoneOptionLabel("America/Noronha")).toBe("Fernando de Noronha (UTC−2)");
  });

  it("zona fora da lista aparece pelo próprio nome (nunca some nem troca em silêncio)", () => {
    expect(timezoneOptionLabel("Europe/Lisbon")).toBe("Europe/Lisbon");
  });

  it("os fusos de Brasília (UTC−3) vêm antes dos do Amazonas (UTC−4) e do Acre (UTC−5)", () => {
    const ids = BRAZIL_TIMEZONES.map((zone) => zone.id);
    expect(ids.indexOf("America/Noronha")).toBeLessThan(ids.indexOf("America/Sao_Paulo"));
    expect(ids.indexOf("America/Sao_Paulo")).toBeLessThan(ids.indexOf("America/Manaus"));
    expect(ids.indexOf("America/Manaus")).toBeLessThan(ids.indexOf("America/Rio_Branco"));
  });
});
