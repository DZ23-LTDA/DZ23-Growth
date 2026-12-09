import { beforeEach, describe, expect, it } from "vitest";
import { parsePins, pinsStorageKey, readPins, writePins } from "./menu-pins";

describe("itens fixados no menu (por empresa)", () => {
  beforeEach(() => localStorage.clear());

  it("guarda uma lista por empresa, sem misturar", () => {
    writePins("empresa-a", ["estoque", "caixa"]);
    writePins("empresa-b", ["tarefas"]);
    expect(readPins("empresa-a")).toEqual(["estoque", "caixa"]);
    expect(readPins("empresa-b")).toEqual(["tarefas"]);
    expect(readPins("empresa-c")).toEqual([]);
    expect(pinsStorageKey("empresa-a")).not.toBe(pinsStorageKey("empresa-b"));
  });

  it("descarta lixo, repetidos e ids desconhecidos", () => {
    expect(parsePins("não é json")).toEqual([]);
    expect(parsePins(JSON.stringify({ a: 1 }))).toEqual([]);
    expect(parsePins(JSON.stringify(["estoque", "estoque", 7, "modulo_fantasma", "caixa"]))).toEqual(["estoque", "caixa"]);
    expect(parsePins(null)).toEqual([]);
  });
});
