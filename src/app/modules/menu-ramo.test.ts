import { describe, expect, it } from "vitest";
import { BUSINESS_BRANCHES } from "../../../backend/shared/src/business-branch";
import { BRANCH_PROFILES, splitMenu, type BranchProfileKey } from "./branch-profiles";
import { MODULE_REGISTRY, menuEntries } from "./registry";
import { ALL_MENU_BRANCHES, isAvailable, type ModuleEntry, type ModuleId } from "./types";

/**
 * Decisão da dona (08/12/2026): o menu principal mostra só o que o ramo usa; o resto fica em "Mais".
 * Os conjuntos abaixo são escritos à mão (snapshot legível): mudar o registro sem mudar este arquivo
 * deve falhar.
 */
const MENU_PRINCIPAL: Record<BranchProfileKey, ModuleId[]> = {
  comercio: [
    "inicio", "caixa", "vendas", "produtos", "estoque", "compras", "fornecedores", "financeiro", "cobrancas", "bancos", "notas",
    "atendimento", "clientes", "comissoes", "relatorios", "sofia", "configuracoes",
  ],
  servicos: [
    "inicio", "agenda", "ordens-servico", "atendimento", "clientes", "vendas", "funil", "financeiro", "cobrancas", "fluxo-dre", "notas",
    "tarefas", "documentos", "relatorios", "sofia", "configuracoes",
  ],
  industria: [
    "inicio", "produtos", "estoque", "compras", "fornecedores", "vendas", "financeiro", "bancos", "pagamentos", "fluxo-dre", "notas",
    "clientes", "relatorios", "sofia", "configuracoes",
  ],
  misto: [
    "inicio", "vendas", "caixa", "agenda", "ordens-servico", "produtos", "funil", "financeiro", "cobrancas", "bancos", "notas",
    "atendimento", "clientes", "estoque", "compras", "fornecedores", "relatorios", "sofia", "configuracoes",
  ],
  // Sem ramo: só o que vale para todos.
  nao_definido: ["inicio", "clientes", "vendas", "financeiro", "notas", "relatorios", "sofia", "configuracoes"],
};

const ALL_KEYS = Object.keys(MENU_PRINCIPAL) as BranchProfileKey[];
const allIds = () => menuEntries().map((entry) => entry.id);
const ids = (list: { entry: ModuleEntry }[]) => list.map((item) => item.entry.id);
/** F5-J1: o menu da F4 é o de hoje sem a única entrada nova da F5, "Ordens de serviço". */
const idsF4 = () => allIds().filter((id) => id !== "ordens-servico");
const principalF4 = (key: BranchProfileKey) => MENU_PRINCIPAL[key].filter((id) => id !== "ordens-servico");

describe("menu por ramo (decisão da dona, 08/12/2026)", () => {
  it("ALL_MENU_BRANCHES é a lista de ramos do backend", () => {
    expect([...ALL_MENU_BRANCHES]).toEqual([...BUSINESS_BRANCHES]);
  });

  it("todo item do registro declara em quais ramos aparece", () => {
    for (const entry of MODULE_REGISTRY) {
      expect(Array.isArray(entry.menuBranches), entry.id).toBe(true);
      for (const branch of entry.menuBranches) expect(BUSINESS_BRANCHES).toContain(branch);
    }
  });

  it.each(ALL_KEYS)("ramo %s: o menu principal tem exatamente os itens combinados, na ordem", (key) => {
    const { main } = splitMenu(menuEntries(), BRANCH_PROFILES[key], []);
    expect(ids(main)).toEqual(MENU_PRINCIPAL[key]);
  });

  it.each(ALL_KEYS)("ramo %s: nenhum item fora do ramo aparece no menu principal", (key) => {
    const { main } = splitMenu(menuEntries(), BRANCH_PROFILES[key], []);
    for (const { entry } of main) {
      if (key === "nao_definido") expect(entry.menuBranches, entry.id).toHaveLength(BUSINESS_BRANCHES.length);
      else expect(entry.menuBranches, entry.id).toContain(key);
    }
  });

  it.each(ALL_KEYS)("ramo %s: 'Mais' tem todo o resto e nada se perde nem se repete", (key) => {
    const { main, more } = splitMenu(menuEntries(), BRANCH_PROFILES[key], []);
    expect([...ids(main), ...ids(more)].sort()).toEqual([...allIds()].sort());
    expect(more.length).toBeGreaterThan(0);
    expect(new Set(ids(main).filter((id) => ids(more).includes(id))).size).toBe(0);
  });

  it("nenhum ramo mostra o menu inteiro (não há excesso)", () => {
    for (const key of ALL_KEYS) {
      expect(MENU_PRINCIPAL[key].length, key).toBeLessThan(allIds().length);
    }
  });

  it("serviços não vê PDV, estoque nem compras; comércio não vê agenda nem funil", () => {
    const servicos = ids(splitMenu(menuEntries(), BRANCH_PROFILES.servicos, []).main);
    for (const id of ["caixa", "estoque", "compras", "produtos"] as const) expect(servicos).not.toContain(id);
    const comercio = ids(splitMenu(menuEntries(), BRANCH_PROFILES.comercio, []).main);
    for (const id of ["agenda", "funil", "tarefas"] as const) expect(comercio).not.toContain(id);
  });

  it("financeiro, vendas, clientes, notas e relatórios aparecem em todos os ramos", () => {
    for (const key of ALL_KEYS) {
      const principal = MENU_PRINCIPAL[key];
      for (const id of ["inicio", "financeiro", "vendas", "clientes", "notas", "relatorios", "configuracoes"] as const) {
        expect(principal, `${key} ${id}`).toContain(id);
      }
    }
  });

  it("os destaques do ramo estão sempre no menu principal", () => {
    for (const key of ALL_KEYS) {
      for (const id of BRANCH_PROFILES[key].highlighted) expect(MENU_PRINCIPAL[key], `${key} ${id}`).toContain(id);
    }
  });

  it("fixar: item de 'Mais' vai para o menu principal; desafixar (lista sem ele) devolve", () => {
    const profile = BRANCH_PROFILES.servicos;
    const fixado = splitMenu(menuEntries(), profile, ["estoque"]);
    expect(ids(fixado.main)).toContain("estoque");
    expect(ids(fixado.more)).not.toContain("estoque");
    const solto = splitMenu(menuEntries(), profile, []);
    expect(ids(solto.more)).toContain("estoque");
    expect(ids(solto.main)).not.toContain("estoque");
  });

  it("fixar id desconhecido ou de item que a pessoa não vê não cria item", () => {
    const semFinanceiro = menuEntries().filter((entry) => entry.id !== "financeiro");
    const { main, more } = splitMenu(semFinanceiro, BRANCH_PROFILES.comercio, ["financeiro", "modulo_fantasma" as ModuleId]);
    expect([...ids(main), ...ids(more)]).not.toContain("financeiro");
    expect([...ids(main), ...ids(more)]).toHaveLength(semFinanceiro.length);
  });

  it("item sem permissão (fora da lista recebida) não aparece nem em 'Mais'", () => {
    const semCaixa = menuEntries().filter((entry) => entry.id !== "caixa");
    const { main, more } = splitMenu(semCaixa, BRANCH_PROFILES.comercio, ["caixa"]);
    expect(ids(main)).not.toContain("caixa");
    expect(ids(more)).not.toContain("caixa");
  });

  it("entrada nova com ramos = todos aparece em todos os ramos e some enquanto a fase não chega", () => {
    const base = MODULE_REGISTRY.find((entry) => entry.id === "financeiro")!;
    const novo: ModuleEntry = {
      ...base, id: "modulo_novo" as ModuleId, path: "/dashboard/modulo-novo", label: "Módulo novo", menuBranches: BUSINESS_BRANCHES, availableFrom: "F6",
    };
    const registro = [...MODULE_REGISTRY, novo];
    expect(menuEntries(registro).map((entry) => entry.id)).not.toContain("modulo_novo");
    const liberado = [...MODULE_REGISTRY, { ...novo, availableFrom: "F1" as const }];
    for (const key of ALL_KEYS) {
      const entradas = menuEntries(liberado);
      const { main } = splitMenu(entradas, BRANCH_PROFILES[key], []);
      expect(ids(main), key).toContain("modulo_novo");
    }
  });
});

describe("F4-I7: a virada para a F4 não cria item de menu em nenhum ramo (DEC-63)", () => {
  /** O menu como era com a fase F4: os itens do registro de hoje, filtrados pela fase (a única entrada nova da F5 é "Ordens de serviço"). */
  const naF4 = MODULE_REGISTRY.filter((entry) => entry.showInMenu && isAvailable(entry.availableFrom, "F4"));

  it("os itens de menu na F4 são os de hoje, e 'Notas fiscais' é o único do fiscal", () => {
    expect(naF4.map((entry) => entry.id)).toEqual(idsF4());
    expect(naF4.filter((entry) => entry.label === "Notas fiscais")).toHaveLength(1);
    expect(naF4.filter((entry) => entry.path.startsWith("/dashboard/fiscal") || entry.path.includes("/configuracoes/fiscal"))).toHaveLength(1);
  });

  it.each(ALL_KEYS)("ramo %s: o menu principal e o 'Mais' da F4 têm exatamente os itens combinados, nenhum a mais", (key) => {
    const { main, more } = splitMenu(naF4, BRANCH_PROFILES[key], []);
    expect(ids(main)).toEqual(principalF4(key));
    expect([...ids(main), ...ids(more)].sort()).toEqual([...idsF4()].sort());
  });

  it("Reforma Tributária é aba de Notas fiscais e Configurações fiscais fica em Configurações: nenhuma das duas é item de menu", () => {
    const text = naF4.map((entry) => `${entry.label} ${entry.path}`).join(" ").toLowerCase();
    expect(text).not.toContain("reforma");
    expect(text).not.toContain("configurações fiscais");
    expect(text).not.toContain("/configuracoes/fiscal");
    const notas = naF4.find((entry) => entry.id === "notas")!;
    expect(notas.path).toBe("/dashboard/fiscal");
    expect(naF4.find((entry) => entry.id === "configuracoes")!.path).toBe("/dashboard/configuracoes");
  });
});

describe("F5: itens novos do menu por ramo (DEC-63)", () => {
  it("F5-E5: 'Ordens de serviço' entra só em serviços e misto; comércio e indústria não ganham nada", () => {
    const entry = MODULE_REGISTRY.find((item) => item.id === "ordens-servico");
    expect(entry?.availableFrom).toBe("F5");
    expect(entry?.section).toBe("operar");
    expect([...(entry?.menuBranches ?? [])]).toEqual(["servicos", "misto"]);
    const f5 = MODULE_REGISTRY.filter((item) => item.showInMenu && isAvailable(item.availableFrom, "F5"));
    for (const key of ALL_KEYS) {
      const main = ids(splitMenu(f5, BRANCH_PROFILES[key], []).main);
      if (key === "servicos" || key === "misto") expect(main).toContain("ordens-servico");
      else expect(main).not.toContain("ordens-servico");
    }
  });

  it("F5-J1 (virada): o menu de hoje é o da F4 mais 'Ordens de serviço' em serviços e misto (logo depois da Agenda), sem item sobrando em nenhum ramo", () => {
    const f5 = MODULE_REGISTRY.filter((item) => item.showInMenu && isAvailable(item.availableFrom, "F5"));
    expect(f5.map((item) => item.id)).toEqual(allIds());
    expect(allIds()).toEqual([...idsF4().slice(0, idsF4().indexOf("fornecedores") + 1), "ordens-servico", ...idsF4().slice(idsF4().indexOf("fornecedores") + 1)]);
    for (const key of ALL_KEYS) {
      const { main, more } = splitMenu(menuEntries(), BRANCH_PROFILES[key], []);
      const comOs = key === "servicos" || key === "misto";
      expect(ids(main), key).toEqual(MENU_PRINCIPAL[key]);
      expect(MENU_PRINCIPAL[key].length, `${key}: o menu principal só cresce em um item (a OS), onde a OS é usada`).toBe(principalF4(key).length + (comOs ? 1 : 0));
      expect([...ids(main), ...ids(more)].sort(), key).toEqual([...allIds()].sort());
    }
  });

  it("F5-J1: Compras, Estoque e Caixa seguem no principal do comércio, Estoque e Compras no da indústria, e Agenda e OS no de serviços (DEC-63: só o que o ramo usa)", () => {
    for (const id of ["caixa", "estoque", "compras"] as const) expect(MENU_PRINCIPAL.comercio, `comercio ${id}`).toContain(id);
    for (const id of ["estoque", "compras"] as const) expect(MENU_PRINCIPAL.industria, `industria ${id}`).toContain(id);
    for (const id of ["agenda", "ordens-servico"] as const) expect(MENU_PRINCIPAL.servicos, `servicos ${id}`).toContain(id);
    // Quem não usa a tela não a carrega no principal.
    for (const id of ["ordens-servico", "agenda", "caixa"] as const) expect(MENU_PRINCIPAL.industria, `industria ${id}`).not.toContain(id);
    for (const id of ["ordens-servico", "agenda"] as const) expect(MENU_PRINCIPAL.comercio, `comercio ${id}`).not.toContain(id);
    for (const id of ["caixa", "estoque", "compras"] as const) expect(MENU_PRINCIPAL.servicos, `servicos ${id}`).not.toContain(id);
  });
});
