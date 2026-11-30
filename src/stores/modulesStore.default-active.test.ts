import { beforeEach, describe, expect, it } from "vitest";

import { MODULES, useModulesStore } from "./modulesStore";

// DEC-34 (F0-B6): todos os módulos da v1 nascem ativos; o plano é quem limita o uso.
describe("módulos ativos por padrão", () => {
  beforeEach(() => useModulesStore.getState().resetModules());

  it("todo módulo do catálogo começa ativo", () => {
    const { isActive } = useModulesStore.getState();
    for (const module of MODULES) expect(isActive(module.id), module.id).toBe(true);
  });

  it("um módulo opcional ainda pode ser desligado e o reset volta a ligá-lo", () => {
    useModulesStore.getState().deactivate("calendar");
    expect(useModulesStore.getState().isActive("calendar")).toBe(false);
    useModulesStore.getState().resetModules();
    expect(useModulesStore.getState().isActive("calendar")).toBe(true);
  });
});
