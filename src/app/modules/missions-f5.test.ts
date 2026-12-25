import { describe, expect, it } from "vitest";

import { MISSIONS_CURRENT_PHASE } from "../../../backend/shared/src/onboarding-missions";
import { BRANCH_PROFILES } from "./branch-profiles";
import {
  COMMON_MISSIONS,
  MISSION_AVAILABLE_FROM,
  MISSION_CATALOG,
  MISSION_IDS,
  MISSION_MODULE,
  MISSION_SETS,
  missionHref,
  missionSetFor,
} from "./missions";
import { MODULE_REGISTRY } from "./registry";
import { isAvailable } from "./types";

/*
 * F5-H3 (REQ-F5-110): as quatro missões da F5 no catálogo do navegador. Ids, ramo, fase e módulo vêm da fonte compartilhada com o
 * servidor; aqui ficam o texto, o botão e o destino. "Nada anunciado sem funcionar": valem a partir da F5 (a virada é da J1) e cada
 * destino é uma tela do registro. Dados SINTETICOS.
 */
const F5_MISSIONS = ["primeiro_deposito", "primeira_entrada_compra", "primeiro_turno_caixa", "primeira_os"] as const;
const BRANCHES = ["comercio", "servicos", "industria", "misto"] as const;
const f5Of = (ids: readonly string[]) => ids.filter((id) => (F5_MISSIONS as readonly string[]).includes(id));

describe("missões da F5 (F5-H3)", () => {
  it("existem, valem a partir da F5, não são comuns e continuam valendo na fase atual (F6, virada da F6-J1)", () => {
    for (const id of F5_MISSIONS) {
      expect(MISSION_IDS, id).toContain(id);
      expect(MISSION_AVAILABLE_FROM[id], id).toBe("F5");
      expect(isAvailable(MISSION_AVAILABLE_FROM[id], "F4"), `${id} não vale na F4`).toBe(false);
      expect(isAvailable(MISSION_AVAILABLE_FROM[id], "F5"), `${id} vale na F5`).toBe(true);
      expect(COMMON_MISSIONS, id).not.toContain(id);
    }
    expect(MISSIONS_CURRENT_PHASE).toBe("F6");
  });

  it("título, 'por que importa' em uma frase e botão, como as demais", () => {
    expect(MISSION_CATALOG.primeiro_deposito.title).toBe("Cadastre o primeiro depósito e o saldo inicial");
    expect(MISSION_CATALOG.primeira_entrada_compra.title).toBe("Faça a primeira entrada de compra");
    expect(MISSION_CATALOG.primeiro_turno_caixa.title).toBe("Abra o primeiro turno do caixa");
    expect(MISSION_CATALOG.primeira_os.title).toBe("Abra a primeira OS");
    for (const id of F5_MISSIONS) {
      const entry = MISSION_CATALOG[id];
      expect(entry.why, id).toMatch(/^[A-ZÀ-Ú].+\.$/u);
      expect(entry.why.split(". ").length, id).toBe(1);
      expect(entry.actionLabel.length, id).toBeGreaterThan(2);
    }
  });

  it("cada botão abre a tela e a aba certas, e a tela existe no registro", () => {
    // O depósito se cria em Configurações › Estoque; o saldo inicial entra depois, no próprio Estoque (explicado no "por que importa").
    expect(missionHref("primeiro_deposito")).toBe("/dashboard/configuracoes/estoque");
    expect(missionHref("primeira_entrada_compra")).toBe("/dashboard/compras?aba=recebimentos");
    expect(missionHref("primeiro_turno_caixa")).toBe("/dashboard/caixa");
    expect(missionHref("primeira_os")).toBe("/dashboard/ordens-de-servico?novo=1");
    for (const id of F5_MISSIONS) {
      const url = new URL(missionHref(id), "https://dz23.local");
      // A tela de depósitos mora dentro de Configurações (módulo `configuracoes`).
      const module = MODULE_REGISTRY.find((entry) => entry.path === url.pathname)
        ?? MODULE_REGISTRY.find((entry) => entry.id === "configuracoes" && url.pathname.startsWith(`${entry.path}/`));
      expect(module, `${id} → ${url.pathname}`).toBeDefined();
    }
  });

  it("só no ramo que usa a tela: comércio e indústria sem OS; serviços só OS; misto todas; sem ramo nenhuma", () => {
    expect(f5Of(MISSION_SETS.comercio)).toEqual(["primeiro_deposito", "primeira_entrada_compra", "primeiro_turno_caixa"]);
    expect(f5Of(MISSION_SETS.industria)).toEqual(["primeiro_deposito", "primeira_entrada_compra"]);
    expect(f5Of(MISSION_SETS.servicos)).toEqual(["primeira_os"]);
    expect(f5Of(MISSION_SETS.misto)).toEqual([...F5_MISSIONS]);
    for (const branch of BRANCHES) {
      expect(f5Of(missionSetFor(branch, "F4")), branch).toEqual([]);
      expect(f5Of(missionSetFor(branch, "F5")), branch).toEqual(f5Of(MISSION_SETS[branch]));
    }
    expect(f5Of(missionSetFor(undefined, "F5"))).toEqual([]);
    // F5-J1: com a virada, o perfil do ramo (da F5 em diante; hoje F6) já as anuncia, cada uma só no ramo que usa a tela.
    for (const profile of Object.values(BRANCH_PROFILES)) {
      const expected = profile.branch === "nao_definido" ? [] : f5Of(MISSION_SETS[profile.branch]);
      expect(f5Of(profile.missionSet), profile.branch).toEqual(expected);
    }
  });

  it("módulo que se pode desligar: estoque, compras e caixa; a OS não tem", () => {
    expect(MISSION_MODULE.primeiro_deposito).toBe("inventory");
    expect(MISSION_MODULE.primeira_entrada_compra).toBe("purchases");
    expect(MISSION_MODULE.primeiro_turno_caixa).toBe("pos");
    expect(MISSION_MODULE.primeira_os).toBeNull();
  });
});
