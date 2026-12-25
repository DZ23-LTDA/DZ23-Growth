import { describe, expect, it } from "vitest";

import { MISSIONS_CURRENT_PHASE } from "../../../backend/shared/src/onboarding-missions";
import {
  COMMON_MISSIONS,
  MISSION_AVAILABLE_FROM,
  MISSION_MODULE,
  MISSION_CATALOG,
  MISSION_IDS,
  MISSION_SETS,
  missionCatalogEntry,
  missionHref,
} from "./missions";
import { MODULE_REGISTRY } from "./registry";
import { CURRENT_PHASE, isAvailable } from "./types";

const F3_MISSIONS = ["conta_bancaria", "extrato_importado", "primeiras_conciliadas", "primeira_cobranca"] as const;

describe("catálogo de missões (F1-F2)", () => {
  it("os ids e os conjuntos vêm da fonte única compartilhada com o servidor", () => {
    // F2-I1: 9 da F1 + primeiro_orcamento e primeira_venda (valem a partir da F2); F3-I8: + 4 do financeiro (valem a partir da F3);
    // F4-PEND-SRV (I7): + emissao_notas (vale a partir da F4).
    // F5-H3: + depósito, entrada de compra, turno do caixa e OS (valem a partir da F5, cada uma só no ramo que usa a tela).
    // F6-J1: + primeira_visao_relatorio (vale a partir da F6, só para quem vê Relatórios).
    expect(MISSION_IDS).toHaveLength(21);
    expect(COMMON_MISSIONS).toEqual(["empresa", "equipe", "primeiro_cliente", "whatsapp"]);
    expect(MISSION_SETS.comercio).toEqual([...COMMON_MISSIONS, "primeiro_produto", "primeira_venda_caixa", "primeiro_orcamento", "primeira_venda", "primeiro_deposito", "primeira_entrada_compra", "primeiro_turno_caixa", ...F3_MISSIONS, "emissao_notas", "primeira_visao_relatorio"]);
    for (const id of MISSION_IDS) expect(Object.hasOwn(MISSION_MODULE, id), id).toBe(true);
  });

  it("a fase das missões é a mesma do registro de módulos", () => {
    expect(MISSIONS_CURRENT_PHASE).toBe(CURRENT_PHASE);
    // F2-J1, F3-J1, F4-J1, F5-J1 e F6-J1: as duas viram juntas.
    expect(MISSIONS_CURRENT_PHASE).toBe("F6");
  });

  it("F2-J1: orçamento e venda já valem", () => {
    for (const id of ["primeiro_orcamento", "primeira_venda"] as const) {
      expect(isAvailable(MISSION_AVAILABLE_FROM[id]), id).toBe(true);
    }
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
    // Missão de fase futura (F2-I1: orçamento e venda) nem aparece antes da virada; as demais apontam tela pronta.
    for (const id of MISSION_IDS.filter((mission) => isAvailable(MISSION_AVAILABLE_FROM[mission]))) {
      const url = new URL(missionHref(id), "https://dz23.local");
      // As telas dentro de Configurações (F4-J1: a da emissão de notas) pertencem ao módulo Configurações.
      const module = MODULE_REGISTRY.find((entry) => entry.path === url.pathname)
        ?? MODULE_REGISTRY.find((entry) => entry.id === "configuracoes" && url.pathname.startsWith(`${entry.path}/`));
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
    // F2-I1: o formulário único de venda (G3) abre no tipo certo.
    expect(missionHref("primeiro_orcamento")).toBe("/dashboard/vendas?novo=orcamento");
    expect(missionHref("primeira_venda")).toBe("/dashboard/vendas?novo=venda");
  });

  it("F2-I1: as missões da F2 apontam a página Vendas, que existe no registro", () => {
    for (const id of ["primeiro_orcamento", "primeira_venda"] as const) {
      const url = new URL(missionHref(id), "https://dz23.local");
      expect(MODULE_REGISTRY.find((entry) => entry.path === url.pathname), id).toBeDefined();
      expect(MISSION_AVAILABLE_FROM[id]).toBe("F2");
    }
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

describe("missões do financeiro (F3-I8)", () => {
  it("quatro missões novas, todas da F3: com a virada (J1) elas aparecem, e a tela de destino já abriu", () => {
    for (const id of F3_MISSIONS) {
      expect(MISSION_IDS, id).toContain(id);
      expect(MISSION_AVAILABLE_FROM[id], id).toBe("F3");
      expect(isAvailable(MISSION_AVAILABLE_FROM[id]), `${id} vale na F3`).toBe(true);
      expect(isAvailable(MISSION_AVAILABLE_FROM[id], "F2"), `${id} não valia na F2`).toBe(false);
    }
  });

  it("têm título, 'por que importa' em uma frase e botão, como as demais", () => {
    expect(MISSION_CATALOG.conta_bancaria.title).toBe("Cadastre sua conta do banco");
    expect(MISSION_CATALOG.extrato_importado.title).toBe("Traga o extrato (OFX ou conectando o banco)");
    expect(MISSION_CATALOG.primeiras_conciliadas.title).toBe("Concilie as primeiras linhas");
    expect(MISSION_CATALOG.primeira_cobranca.title).toBe("Gere sua primeira cobrança");
    for (const id of F3_MISSIONS) {
      const entry = MISSION_CATALOG[id];
      expect(entry.why, id).toMatch(/^[A-ZÀ-Ú].+\.$/u);
      expect(entry.why.split(". ").length, id).toBe(1);
      expect(entry.actionLabel.length, id).toBeGreaterThan(2);
    }
  });

  it("cada missão abre a tela certa, e as telas existem no registro (com a fase delas, J1)", () => {
    expect(missionHref("conta_bancaria")).toBe("/dashboard/bancos?novo=conta");
    expect(missionHref("extrato_importado")).toBe("/dashboard/conciliacao?aba=conciliar");
    expect(missionHref("primeiras_conciliadas")).toBe("/dashboard/conciliacao?aba=conciliar");
    expect(missionHref("primeira_cobranca")).toBe("/dashboard/cobrancas?novo=1");
    for (const id of F3_MISSIONS) {
      const url = new URL(missionHref(id), "https://dz23.local");
      // As telas dentro de Configurações (F4-J1: a da emissão de notas) pertencem ao módulo Configurações.
      const module = MODULE_REGISTRY.find((entry) => entry.path === url.pathname)
        ?? MODULE_REGISTRY.find((entry) => entry.id === "configuracoes" && url.pathname.startsWith(`${entry.path}/`));
      expect(module, `${id} → ${url.pathname}`).toBeDefined();
      // A tela de destino chega na mesma fase da missão (a virada J1 liga as duas).
      expect(module!.availableFrom, id).toBe(MISSION_AVAILABLE_FROM[id]);
    }
  });

  it("valem para todo ramo, no fim da lista; sem ramo confirmado continuam só as comuns", () => {
    for (const branch of ["comercio", "servicos", "industria", "misto"] as const) {
      // F6-J1: depois delas vêm a emissão de notas (F4) e a visão de relatório (F6), nesta ordem.
      expect(MISSION_SETS[branch].slice(-6), branch).toEqual([...F3_MISSIONS, "emissao_notas", "primeira_visao_relatorio"]);
    }
    for (const id of F3_MISSIONS) expect(COMMON_MISSIONS).not.toContain(id);
  });

  it("nenhuma depende de módulo que a empresa possa desligar (o financeiro é essencial)", () => {
    for (const id of F3_MISSIONS) expect(MISSION_MODULE[id], id).toBeNull();
  });
});

describe("missão da emissão de notas (F4-PEND-SRV, I7)", () => {
  it("vale a partir da F4, em todo ramo, no fim, sem módulo desligável; com a virada (F4-J1) aparece, e na F3 não", () => {
    expect(MISSION_AVAILABLE_FROM.emissao_notas).toBe("F4");
    expect(isAvailable(MISSION_AVAILABLE_FROM.emissao_notas)).toBe(true);
    expect(isAvailable(MISSION_AVAILABLE_FROM.emissao_notas, "F3")).toBe(false);
    expect(isAvailable(MISSION_AVAILABLE_FROM.emissao_notas, "F4")).toBe(true);
    expect(MISSION_MODULE.emissao_notas).toBeNull();
    for (const branch of ["comercio", "servicos", "industria", "misto"] as const) expect(MISSION_SETS[branch].slice(-2), branch).toEqual(["emissao_notas", "primeira_visao_relatorio"]);
    expect(COMMON_MISSIONS).not.toContain("emissao_notas");
  });

  it("título, 'por que importa' em uma frase e botão que abre as Configurações fiscais (dentro de Configurações, que está no registro)", () => {
    const entry = MISSION_CATALOG.emissao_notas;
    expect(entry.title).toBe("Configure a emissão de notas");
    expect(entry.why).toMatch(/^[A-ZÀ-Ú].+\.$/u);
    expect(entry.why.split(". ").length).toBe(1);
    expect(entry.actionLabel.length).toBeGreaterThan(2);
    expect(missionHref("emissao_notas")).toBe("/dashboard/configuracoes/fiscal");
    const configuracoes = MODULE_REGISTRY.find((module) => module.id === "configuracoes");
    expect(configuracoes?.path).toBe("/dashboard/configuracoes");
    expect(missionHref("emissao_notas").startsWith(`${configuracoes!.path}/`)).toBe(true);
  });
});