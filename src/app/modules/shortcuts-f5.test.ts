import { describe, expect, it } from "vitest";

import { BRANCH_PROFILES } from "./branch-profiles";
import { NEW_RECORD_IDS, NEW_RECORD_TYPES, availableNewRecordTypes, newRecordHref, newRecordTypeByKey, type CanAccess } from "./shortcuts";
import { MODULE_REGISTRY } from "./registry";

/*
 * F5-H3 (REQ-F5-110): atalhos "Novo pedido de compra" (permissão purchases.create) e "Nova OS" (service_orders.create). Valem a
 * partir da F5 ("nada anunciado sem funcionar"). F5-J1: com a virada de fase (CURRENT_PHASE = F5) os dois aparecem na fase atual; antes dela (F4) nenhum dos dois aparece, e na
 * F5 o "Novo pedido de compra" substitui a "Nova compra" antiga (não há dois itens para a mesma coisa no menu "Novo").
 */
const everything: CanAccess = () => true;
const only = (...pairs: Array<[string, string]>): CanAccess => (resource, action) => pairs.some(([r, a]) => r === resource && a === action);
const idsAt = (phase: "F4" | "F5", can: CanAccess = everything) => availableNewRecordTypes(BRANCH_PROFILES.misto.newRecordOrder, can, phase).map((type) => type.id);

describe("atalhos da F5 (F5-H3)", () => {
  it("os dois tipos existem, com rótulo, permissão de criar, tela do registro e fase F5", () => {
    const pedido = NEW_RECORD_TYPES.find((type) => type.id === "pedido_compra")!;
    const os = NEW_RECORD_TYPES.find((type) => type.id === "os")!;
    expect(pedido).toMatchObject({ label: "Novo pedido de compra", access: { resource: "purchases", action: "create" }, availableFrom: "F5", moduleId: "compras" });
    expect(os).toMatchObject({ label: "Nova OS", access: { resource: "service_orders", action: "create" }, availableFrom: "F5", moduleId: "ordens-servico" });
    expect(NEW_RECORD_IDS).toContain("pedido_compra");
    expect(NEW_RECORD_IDS).toContain("os");
  });

  it("seguem a regra de todo atalho: N + uma letra minúscula que nenhum outro tipo usa", () => {
    const pedido = NEW_RECORD_TYPES.find((type) => type.id === "pedido_compra")!;
    const os = NEW_RECORD_TYPES.find((type) => type.id === "os")!;
    for (const type of [pedido, os]) {
      expect(type.keys[0]).toBe("n");
      expect(type.keys[1]).toMatch(/^[a-z]$/u);
      expect(NEW_RECORD_TYPES.filter((other) => other.keys[1] === type.keys[1]).map((other) => other.id)).toEqual([type.id]);
    }
    expect(newRecordTypeByKey(pedido.keys[1])?.id).toBe("pedido_compra");
    expect(newRecordTypeByKey(os.keys[1])?.id).toBe("os");
  });

  it("nada anunciado sem funcionar: na F4 nenhum dos dois aparece; na F5 (fase atual, depois da virada da J1) aparecem", () => {
    expect(idsAt("F4")).not.toContain("pedido_compra");
    expect(idsAt("F4")).not.toContain("os");
    expect(idsAt("F5")).toContain("pedido_compra");
    expect(idsAt("F5")).toContain("os");
    expect(availableNewRecordTypes(BRANCH_PROFILES.misto.newRecordOrder, everything).map((type) => type.id)).toEqual(expect.arrayContaining(["pedido_compra", "os"]));
    expect(availableNewRecordTypes(BRANCH_PROFILES.misto.newRecordOrder, only(["customers", "create"])).map((type) => type.id)).not.toContain("os");
  });

  it("na F5 o 'Novo pedido de compra' substitui a 'Nova compra' (um item só para a mesma coisa); na F4 a 'Nova compra' continua", () => {
    expect(idsAt("F4")).toContain("compra");
    expect(idsAt("F5")).not.toContain("compra");
    expect(idsAt("F5")).toContain("pedido_compra");
  });

  it("só com permissão: pedido de compra exige purchases.create e a OS exige service_orders.create", () => {
    expect(idsAt("F5", only(["customers", "create"]))).not.toContain("pedido_compra");
    expect(idsAt("F5", only(["customers", "create"]))).not.toContain("os");
    expect(idsAt("F5", only(["purchases", "view"], ["service_orders", "view"]))).toEqual([]);
    expect(idsAt("F5", only(["purchases", "create"]))).toEqual(["pedido_compra"]);
    expect(idsAt("F5", only(["service_orders", "create"]))).toEqual(["os"]);
  });

  it("cada atalho abre o formulário da tela certa (?novo=1), e a tela existe no registro", () => {
    expect(newRecordHref("pedido_compra")).toBe("/dashboard/compras?novo=1");
    expect(newRecordHref("os")).toBe("/dashboard/ordens-de-servico?novo=1");
    for (const [id, moduleId] of [["pedido_compra", "compras"], ["os", "ordens-servico"]] as const) {
      const entry = MODULE_REGISTRY.find((module) => module.id === moduleId);
      expect(entry, id).toBeDefined();
      expect(newRecordHref(id).startsWith(`${entry!.path}?`), id).toBe(true);
    }
  });

  it("DEC-63: nenhum ramo ganha item de menu por causa dos atalhos (o registro não muda)", () => {
    const menuIds = MODULE_REGISTRY.filter((entry) => entry.showInMenu).map((entry) => entry.id);
    expect(menuIds).toContain("ordens-servico");
    expect(new Set(menuIds).size).toBe(menuIds.length);
  });
});
