import { describe, expect, it } from "vitest";

import { MISSIONS_CURRENT_PHASE } from "../../../backend/shared/src/onboarding-missions";
import {
  COMMON_MISSIONS,
  MISSION_AVAILABLE_FROM,
  MISSION_CATALOG,
  MISSION_IDS,
  MISSION_SETS,
  missionCatalogEntry,
  missionHref,
} from "./missions";
import { MODULE_REGISTRY } from "./registry";
import { CURRENT_PHASE, isAvailable } from "./types";

describe("catálogo de missões (F1-F2)", () => {
  it("os ids e os conjuntos vêm da fonte única compartilhada com o servidor", () => {
    expect(MISSION_IDS).toHaveLength(9);
    expect(COMMON_MISSIONS).toEqual(["empresa", "equipe", "primeiro_cliente", "whatsapp"]);
    expect(MISSION_SETS.comercio).toEqual([...COMMON_MISSIONS, "primeiro_produto", "primeira_venda_caixa"]);
  });

  it("a fase das missões é a mesma do registro de módulos", () => {
    expect(MISSIONS_CURRENT_PHASE).toBe(CURRENT_PHASE);
  });

  it("toda missão tem título, um 'por que importa' de uma frase e um destino", () => {
    for (const id of MISSION_IDS) {
      const entry = MISSION_CATALOG[id];
      expect(entry.title.length, id).toBeGreaterThan(3);
      expect(entry.why, id).toMatch(/^[A-ZÀ-Ú].+\.$/u);
      // Uma frase só: um ponto final, no fim.
      expect(entry.why.split(". ").length, id).toBe(1);
      expect(entry.actionLabel.length, id).toBeGreaterThan(2);
    }
  });

  it("nada anunciado sem funcionar: o destino é uma tela do registro que já funciona nesta fase", () => {
    for (const id of MISSION_IDS) {
      const url = new URL(missionHref(id), "https://dz23.local");
      const module = MODULE_REGISTRY.find((entry) => entry.path === url.pathname);
      expect(module, `${id} → ${url.pathname}`).toBeDefined();
      expect(isAvailable(module!.availableFrom), id).toBe(true);
      expect(isAvailable(MISSION_AVAILABLE_FROM[id]), id).toBe(true);
    }
  });

  it("missões de cadastro abrem o formulário certo com ?novo=1", () => {
    expect(missionHref("primeiro_cliente")).toBe("/dashboard/contatos?novo=1");
    expect(missionHref("primeiro_produto")).toBe("/dashboard/produtos?novo=1");
    expect(missionHref("primeiro_servico")).toBe("/dashboard/produtos?novo=1&tipo=servico");
    expect(missionHref("primeiro_compromisso")).toBe("/dashboard/agenda?novo=1");
    expect(missionHref("primeira_compra")).toBe("/dashboard/compras?novo=1");
    expect(missionHref("primeira_venda_caixa")).toBe("/dashboard/caixa");
    expect(missionHref("empresa")).toBe("/dashboard/configuracoes?section=empresa");
    expect(missionHref("equipe")).toBe("/dashboard/configuracoes?section=equipe");
    expect(missionHref("whatsapp")).toBe("/dashboard/configuracoes?section=whatsapp");
  });
});

// F1-FIX7 item 8: o servidor pode mandar uma missão que esta versão do app ainda não conhece (ou um
// id estranho). Ler o catálogo direto quebrava a tela; agora a missão desconhecida é ignorada.
describe("missão desconhecida (F1-FIX7)", () => {
  it.each(["missao_nova_do_servidor", "__proto__", "constructor", "toString", ""])("missionCatalogEntry(%j) é null", (id) => {
    expect(missionCatalogEntry(id)).toBeNull();
  });

  it("missão conhecida devolve a entrada do catálogo", () => {
    expect(missionCatalogEntry("empresa")).toBe(MISSION_CATALOG.empresa);
  });

  it("missionHref de id desconhecido leva ao Início em vez de quebrar", () => {
    expect(missionHref("missao_nova_do_servidor" as never)).toBe("/dashboard");
  });
});
