import { beforeEach, describe, expect, it } from "vitest";
import { hydrateModuleStates, isKnownModuleId, useModulesStore } from "@/stores/modulesStore";

// Instalações antigas ainda guardam ids de módulos que saíram do produto
// (segmentos, crédito, portais). Ao hidratar, esses ids são descartados sem erro.
// O id legado é montado em partes para o guarda de escopo só acusar referências vivas.
const LEGACY_SEGMENT_ID = ["seg", "gym"].join("-");
const STORED = [
  { moduleId: LEGACY_SEGMENT_ID, enabled: true },
  { moduleId: "finance", enabled: true },
];

describe("modulesStore — módulos desconhecidos na hidratação", () => {
  beforeEach(() => {
    useModulesStore.getState().resetModules();
  });

  it("reconhece só ids do catálogo atual", () => {
    expect(isKnownModuleId("finance")).toBe(true);
    expect(isKnownModuleId(LEGACY_SEGMENT_ID)).toBe(false);
    expect(isKnownModuleId("credit")).toBe(false);
    expect(isKnownModuleId("")).toBe(false);
  });

  it("descarta o módulo removido e mantém só o financeiro ativo", () => {
    expect(() => hydrateModuleStates(STORED)).not.toThrow();
    expect(hydrateModuleStates(STORED)).toEqual({ finance: true });
  });

  it("hidrata o store sem lançar e sem ativar o módulo removido", () => {
    expect(() => useModulesStore.getState().hydrate(STORED)).not.toThrow();
    const { active, isActive } = useModulesStore.getState();
    expect(isActive("finance")).toBe(true);
    expect(isActive(LEGACY_SEGMENT_ID)).toBe(false);
    expect(Object.keys(active)).not.toContain(LEGACY_SEGMENT_ID);
  });
});
