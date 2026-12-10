import { describe, expect, it } from "vitest";

import { MENU_MODULE_IDS } from "../../../backend/shared/src/menu-modules";

import { MODULE_REGISTRY } from "./registry";

describe("FIX-TELAS2 item 1: o registro do menu e a lista do servidor andam juntos", () => {
  it("todo MODULE_REGISTRY[].id está em MENU_MODULE_IDS (senão o servidor recusa fixar com 400)", () => {
    const known = new Set<string>(MENU_MODULE_IDS);
    const missing = MODULE_REGISTRY.map((entry) => entry.id).filter((id) => !known.has(id));
    expect(missing).toEqual([]);
  });

  it("todo id que o servidor aceita fixar existe no registro (nada de id órfão)", () => {
    const registry = new Set<string>(MODULE_REGISTRY.map((entry) => entry.id));
    const orphans = MENU_MODULE_IDS.filter((id) => !registry.has(id));
    expect(orphans).toEqual([]);
  });
});
