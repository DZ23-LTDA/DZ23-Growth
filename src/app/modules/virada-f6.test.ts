import { describe, expect, it } from "vitest";

import { BUSINESS_BRANCHES } from "../../../backend/shared/src/business-branch";
import { MISSIONS_CURRENT_PHASE } from "../../../backend/shared/src/onboarding-missions";
import { buildGoToItems } from "@/components/system/command-palette-model";
import { REPORT_TABS } from "@/features/reports/tabs";
import { BRANCH_PROFILES, type BranchProfileKey } from "./branch-profiles";
import { COMMON_MISSIONS, MISSION_ACCESS, MISSION_AVAILABLE_FROM, MISSION_CATALOG, MISSION_IDS, MISSION_MODULE, MISSION_SETS, missionHref, missionSetFor } from "./missions";
import { MODULE_REGISTRY, menuEntries } from "./registry";
import { NEW_RECORD_TYPES } from "./shortcuts";
import { CURRENT_PHASE, isAvailable } from "./types";

/*
 * F6-J1 (REQ-F6-042, 043, 044): a virada para a F6. A missão "Salve sua primeira visão de relatório" vale a partir da F6 e só para
 * quem vê Relatórios (quem filtra pela pessoa é o servidor); nenhum ramo ganha item de menu (DEC-63); nada da F7 em diante aparece.
 */
const MISSAO = "primeira_visao_relatorio" as const;
const PERFIS: readonly BranchProfileKey[] = [...BUSINESS_BRANCHES, "nao_definido"];

describe("missão da visão de relatório (F6-J1)", () => {
  it("vale a partir da F6, em todo ramo definido, no fim da lista, com permissão de ver relatórios e o módulo que se pode desligar", () => {
    expect(MISSIONS_CURRENT_PHASE).toBe("F6");
    expect(MISSION_IDS.at(-1)).toBe(MISSAO);
    expect(MISSION_AVAILABLE_FROM[MISSAO]).toBe("F6");
    expect(MISSION_MODULE[MISSAO]).toBe("reports");
    expect(MISSION_ACCESS[MISSAO]).toEqual({ resource: "reports", action: "view" });
    expect(COMMON_MISSIONS).not.toContain(MISSAO);
    for (const branch of BUSINESS_BRANCHES) {
      expect(MISSION_SETS[branch].at(-1), branch).toBe(MISSAO);
      expect(missionSetFor(branch, "F5"), branch).not.toContain(MISSAO);
      expect(missionSetFor(branch, "F6"), branch).toContain(MISSAO);
      expect(BRANCH_PROFILES[branch].missionSet, branch).toContain(MISSAO);
    }
    expect(missionSetFor(undefined, "F6")).toEqual([...COMMON_MISSIONS]);
  });

  it("título, 'por que importa' em uma frase e botão que abre a Biblioteca, uma aba que existe", () => {
    const entry = MISSION_CATALOG[MISSAO];
    expect(entry.title).toBe("Salve sua primeira visão de relatório");
    expect(entry.why).toMatch(/^[A-ZÀ-Ú].+\.$/u);
    expect(entry.why.split(". ").length).toBe(1);
    expect(entry.actionLabel.length).toBeGreaterThan(2);
    expect(missionHref(MISSAO)).toBe("/dashboard/relatorios?aba=biblioteca");
    const aba = new URL(missionHref(MISSAO), "https://dz23.local").searchParams.get("aba");
    expect(REPORT_TABS.map((tab) => tab.id)).toContain(aba);
  });
});

describe("virada para a F6 (F6-J1)", () => {
  it("nenhum item novo no menu: os itens da F6 são os mesmos da F5, e 'Relatórios' é um só e continua no lugar (DEC-63)", () => {
    const naF5 = MODULE_REGISTRY.filter((entry) => entry.showInMenu && isAvailable(entry.availableFrom, "F5")).map((entry) => entry.id);
    expect(menuEntries().map((entry) => entry.id)).toEqual(naF5);
    const relatorios = menuEntries().filter((entry) => entry.path.startsWith("/dashboard/relatorios"));
    expect(relatorios.map((entry) => [entry.id, entry.label, entry.section])).toEqual([["relatorios", "Relatórios", "inteligencia"]]);
  });

  it("nada da F7 em diante: nenhum módulo, atalho ou missão do produto espera uma fase que ainda não chegou e aparece", () => {
    expect(CURRENT_PHASE).toBe("F6");
    const depois = (phase: string) => Number(phase.slice(1)) > 6;
    expect(menuEntries().filter((entry) => depois(entry.availableFrom))).toEqual([]);
    expect(NEW_RECORD_TYPES.filter((type) => depois(type.availableFrom))).toEqual([]);
    for (const perfil of PERFIS) expect(BRANCH_PROFILES[perfil].missionSet.filter((id) => depois(MISSION_AVAILABLE_FROM[id])), perfil).toEqual([]);
  });

  it("a paleta (Ctrl+K) leva a Relatórios para quem vê relatórios, e não oferece a quem não vê", () => {
    const ver = buildGoToItems(menuEntries(), "relatorios");
    expect(ver.filter((item) => item.label === "Relatórios")).toHaveLength(1);
    const semRelatorios = buildGoToItems(menuEntries().filter((entry) => entry.access.resource !== "reports"), "relatorios");
    expect(semRelatorios.some((item) => item.label === "Relatórios")).toBe(false);
  });
});
