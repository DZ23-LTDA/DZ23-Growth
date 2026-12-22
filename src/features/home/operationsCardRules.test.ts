import { describe, expect, it } from "vitest";

import { BRANCH_PROFILES } from "@/app/modules/branch-profiles";
import { MODULE_REGISTRY } from "@/app/modules/registry";
import { fakeAccess } from "@/test/access";

import { OPERATIONS_CARDS, OPERATIONS_CARD_IDS, operationsCardsForBranch, visibleOperationsCards } from "./operationsCardRules";

/*
 * F5-H3 (REQ-F5-110, DEC-63): os quatro cartões do Início da F5 — Estoque, Compras, Caixa e Ordens de serviço — só aparecem para o
 * ramo que usa a tela, com a permissão de ver a tela e a partir da F5 ("nada anunciado sem funcionar"). Nenhum ganha item de menu.
 */
const can = (options: Parameters<typeof fakeAccess>[0] = {}) => (resource: Parameters<ReturnType<typeof fakeAccess>["can"]>[0]) => fakeAccess(options).can(resource, "view");
const idsOf = (branch: keyof typeof BRANCH_PROFILES, options: Parameters<typeof fakeAccess>[0] = {}, phase: "F4" | "F5" = "F5") =>
  visibleOperationsCards(branch, can(options), phase).map((card) => card.id);

describe("cartões da F5 no Início (F5-H3)", () => {
  it("são quatro, cada um com a fonte escrita, o destino e o recurso que a tela exige", () => {
    expect([...OPERATIONS_CARD_IDS]).toEqual(["estoque", "compras", "caixa", "ordens_servico"]);
    expect(OPERATIONS_CARDS.estoque).toMatchObject({ title: "Estoque", href: "/dashboard/estoque", access: ["inventory"], availableFrom: "F5" });
    expect(OPERATIONS_CARDS.compras).toMatchObject({ title: "Compras", href: "/dashboard/compras", access: ["purchases"], availableFrom: "F5" });
    expect(OPERATIONS_CARDS.caixa).toMatchObject({ title: "Caixa", href: "/dashboard/caixa", access: ["pos"], availableFrom: "F5" });
    expect(OPERATIONS_CARDS.ordens_servico).toMatchObject({ title: "Ordens de serviço", href: "/dashboard/ordens-de-servico", access: ["service_orders"], availableFrom: "F5" });
    for (const id of OPERATIONS_CARD_IDS) expect(OPERATIONS_CARDS[id].source.length, id).toBeGreaterThan(40);
  });

  it("só no ramo certo: comércio sem OS; serviços só OS; indústria sem caixa nem OS; misto os quatro; sem ramo definido, todos", () => {
    expect(operationsCardsForBranch("comercio")).toEqual(["caixa", "estoque", "compras"]);
    expect(operationsCardsForBranch("servicos")).toEqual(["ordens_servico"]);
    expect(operationsCardsForBranch("industria")).toEqual(["estoque", "compras"]);
    expect(operationsCardsForBranch("misto")).toEqual(["caixa", "ordens_servico", "estoque", "compras"]);
    expect([...operationsCardsForBranch("nao_definido")].sort()).toEqual([...OPERATIONS_CARD_IDS].sort());
  });

  it("nada anunciado sem funcionar: na fase atual (F4) nenhum cartão aparece; na F5 aparecem os do ramo", () => {
    for (const branch of Object.keys(BRANCH_PROFILES) as Array<keyof typeof BRANCH_PROFILES>) {
      expect(idsOf(branch, {}, "F4"), branch).toEqual([]);
      expect(idsOf(branch, {}, "F5"), branch).toEqual(operationsCardsForBranch(branch));
    }
    // G-17 (triagem O9): a fase vai explícita; sem ela o caso dependia de CURRENT_PHASE ainda ser F4 e quebraria na virada.
    expect(visibleOperationsCards("misto", can(), "F4")).toEqual([]);
  });

  it("só com permissão de ver a tela: cada cartão some sem o recurso dele", () => {
    expect(idsOf("misto", { deny: ["inventory"] })).toEqual(["caixa", "ordens_servico", "compras"]);
    expect(idsOf("misto", { deny: ["purchases"] })).toEqual(["caixa", "ordens_servico", "estoque"]);
    expect(idsOf("misto", { deny: ["pos"] })).toEqual(["ordens_servico", "estoque", "compras"]);
    expect(idsOf("misto", { deny: ["service_orders"] })).toEqual(["caixa", "estoque", "compras"]);
    expect(idsOf("misto", { allow: ["customers"] })).toEqual([]);
  });

  it("DEC-63: nenhum ramo ganha item de menu por causa dos cartões; só 'Ordens de serviço' existe para serviços e misto", () => {
    const ordens = MODULE_REGISTRY.filter((entry) => entry.id === "ordens-servico");
    expect(ordens).toHaveLength(1);
    expect(ordens[0]!.menuBranches).toEqual(["servicos", "misto"]);
    // Cada cartão leva a uma tela que já está no menu do ramo (ou em "Mais", sem nunca sumir).
    const menu = new Map(MODULE_REGISTRY.map((entry) => [entry.path, entry]));
    for (const id of OPERATIONS_CARD_IDS) expect(menu.has(OPERATIONS_CARDS[id].href), id).toBe(true);
  });
});
