import { describe, expect, it } from "vitest";

import { INVENTORY_TABS, resolveInventoryTab, visibleInventoryTabs } from "./tabs";

describe("abas do estoque (tabs.ts) — extensível pela F3", () => {
  it("as cinco abas da F2 e as três da F3 na ordem do plano, com ids estáveis para ?aba=", () => {
    expect(INVENTORY_TABS.map((tab) => [tab.id, tab.label])).toEqual([
      ["saldos", "Saldos"],
      ["movimentos", "Movimentos"],
      ["lotes", "Lotes e validade"],
      ["transferencias", "Transferências"],
      ["reservas", "Reservas e bloqueios"],
      ["inventario", "Inventário"],
      ["producao", "Produção"],
      ["indicadores", "Indicadores"],
    ]);
  });

  it("cada aba tem ordem própria, em passos de 10, deixando espaço para Inventário, Produção e Indicadores", () => {
    const orders = INVENTORY_TABS.map((tab) => tab.order);
    expect(new Set(orders).size).toBe(orders.length);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    expect(orders.every((order) => order % 10 === 0)).toBe(true);
    expect(new Set(INVENTORY_TABS.map((tab) => tab.id)).size).toBe(INVENTORY_TABS.length);
  });

  it("só aparecem as abas que o perfil pode ver, e a ordem é a do campo order", () => {
    const only = visibleInventoryTabs(() => true);
    expect(only.map((tab) => tab.id)).toEqual(["saldos", "movimentos", "lotes", "transferencias", "reservas", "inventario", "producao", "indicadores"]);
    expect(INVENTORY_TABS.filter((tab) => ["inventario", "producao", "indicadores"].includes(tab.id)).map((tab) => tab.order)).toEqual([60, 70, 80]);
    expect(visibleInventoryTabs(() => false)).toEqual([]);
    const extra = { id: "extra", label: "Extra", order: 90, resource: "inventory" as const, action: "view" as const, component: () => null };
    expect(visibleInventoryTabs(() => true, [...INVENTORY_TABS, extra]).map((tab) => tab.id).at(-1)).toBe("extra");
    expect(visibleInventoryTabs(() => true, [extra, ...INVENTORY_TABS]).map((tab) => tab.id).at(-1)).toBe("extra");
  });

  it("resolve a aba pedida na URL e cai na primeira quando não existe", () => {
    const tabs = visibleInventoryTabs(() => true);
    expect(resolveInventoryTab(tabs, "lotes").id).toBe("lotes");
    expect(resolveInventoryTab(tabs, "xyz").id).toBe("saldos");
    expect(resolveInventoryTab(tabs, null).id).toBe("saldos");
  });
});
