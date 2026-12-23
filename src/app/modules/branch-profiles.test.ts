import { describe, expect, it } from "vitest";
import { BUSINESS_BRANCHES } from "../../../backend/shared/src/business-branch";
import { MODULE_REGISTRY, menuEntries } from "./registry";
import type { ModuleEntry } from "./types";
import {
  BRANCH_PROFILES,
  HOME_CARD_IDS,
  MAX_HIGHLIGHTED,
  TERM_KEYS,
  orderMenuEntries,
  resolveBranchProfile,
  type BranchProfileKey,
} from "./branch-profiles";
import { NEW_RECORD_IDS, availableNewRecordTypes } from "./shortcuts";
import { MISSION_IDS } from "./missions";

const ALL_KEYS: readonly BranchProfileKey[] = [...BUSINESS_BRANCHES, "nao_definido"];

/**
 * Conjuntos de missões, escritos à mão para o teste não copiar o código. F2-J1: com a fase em F2,
 * orçamento e venda (F2-I1) entram nos ramos que vendem. F3-J1: com a fase em F3, entram também as
 * quatro missões do financeiro (conta, extrato, conciliação e primeira cobrança) em todo ramo definido.
 */
const COMUM = ["empresa", "equipe", "primeiro_cliente", "whatsapp"];
const F3_FINANCEIRO = ["conta_bancaria", "extrato_importado", "primeiras_conciliadas", "primeira_cobranca"];
/** F5-J1: as missões da F5 só entram no ramo que usa a tela (comércio: depósito, entrada, turno; serviços: OS; indústria: depósito e entrada). */
const F5_MISSIONS_POR_RAMO: Record<Exclude<BranchProfileKey, "nao_definido">, string[]> = {
  comercio: ["primeiro_deposito", "primeira_entrada_compra", "primeiro_turno_caixa"],
  servicos: ["primeira_os"],
  industria: ["primeiro_deposito", "primeira_entrada_compra"],
  misto: ["primeiro_deposito", "primeira_entrada_compra", "primeiro_turno_caixa", "primeira_os"],
};
const F2_MISSION_SETS: Record<BranchProfileKey, string[]> = {
  comercio: [...COMUM, "primeiro_produto", "primeira_venda_caixa", "primeiro_orcamento", "primeira_venda", ...F3_FINANCEIRO],
  servicos: [...COMUM, "primeiro_servico", "primeiro_compromisso", "primeiro_orcamento", "primeira_venda", ...F3_FINANCEIRO],
  industria: [...COMUM, "primeiro_produto", "primeira_compra", "primeira_venda", ...F3_FINANCEIRO],
  misto: [...COMUM, "primeiro_produto", "primeiro_servico", "primeira_venda_caixa", "primeiro_orcamento", "primeira_venda", ...F3_FINANCEIRO],
  // Sem ramo confirmado só sobram as missões comuns (a missão "empresa" pede o ramo).
  nao_definido: [...COMUM],
};

/**
 * Começo do menu combinado para cada ramo (plano F1, tarefa A5). F2-J1: Fornecedores vem logo
 * depois de Compras; em serviços e no misto o Funil entra depois de Vendas (Contratos virou aba de Vendas).
 */
const MENU_START: Record<BusinessBranchOnly, string[]> = {
  comercio: ["inicio", "caixa", "vendas", "produtos", "estoque", "compras", "fornecedores", "financeiro", "cobrancas", "bancos", "notas"],
  // F5-J1: "Ordens de serviço" entra logo depois da Agenda em serviços e no misto (DEC-63: é o único item de menu novo da F5).
  servicos: ["inicio", "agenda", "ordens-servico", "atendimento", "clientes", "vendas", "funil", "financeiro", "cobrancas", "fluxo-dre", "notas"],
  industria: ["inicio", "produtos", "estoque", "compras", "fornecedores", "vendas", "financeiro", "bancos", "pagamentos", "fluxo-dre", "notas"],
  misto: ["inicio", "vendas", "caixa", "agenda", "ordens-servico", "produtos", "funil", "financeiro", "cobrancas", "bancos", "notas"],
};

/** Destaques ("Para o seu ramo") combinados no plano F2, tarefa J1. */
const HIGHLIGHTS: Record<BusinessBranchOnly, string[]> = {
  // F5-J1: comércio destaca Caixa, Estoque e Compras (mais Vendas); serviços destaca Ordens de serviço e Agenda (mais Vendas e
  // Cobranças); indústria já destacava Estoque e Compras. O limite é de quatro destaques (A5): Caixa, Estoque e Compras tomam o
  // lugar de Financeiro e Notas fiscais (comércio); Ordens de serviço toma o de Notas fiscais (serviços).
  comercio: ["caixa", "vendas", "estoque", "compras"],
  servicos: ["ordens-servico", "agenda", "vendas", "cobrancas"],
  industria: ["produtos", "estoque", "compras", "vendas"],
  misto: ["vendas", "caixa", "agenda", "produtos"],
};
type BusinessBranchOnly = (typeof BUSINESS_BRANCHES)[number];

const menuIds = () => menuEntries().map((entry) => entry.id);

describe("perfil do ramo (DEC-63 revista em 08/12/2026: o ramo separa menu principal e 'Mais', nunca tira item)", () => {
  it("tem um perfil para cada ramo e para 'nao_definido'", () => {
    expect(Object.keys(BRANCH_PROFILES).sort()).toEqual([...ALL_KEYS].sort());
    for (const key of ALL_KEYS) expect(BRANCH_PROFILES[key].branch).toBe(key);
  });

  it.each(ALL_KEYS)("ramo %s: menuOrder tem exatamente os itens do menu, sem faltar nem repetir", (key) => {
    const { menuOrder } = BRANCH_PROFILES[key];
    expect(new Set(menuOrder)).toEqual(new Set(menuIds()));
    expect(menuOrder).toHaveLength(menuIds().length);
  });

  it.each(Object.keys(MENU_START) as BusinessBranchOnly[])("ramo %s: o menu começa pela ordem combinada", (branch) => {
    const start = MENU_START[branch];
    expect(BRANCH_PROFILES[branch].menuOrder.slice(0, start.length)).toEqual(start);
  });

  it.each(Object.keys(HIGHLIGHTS) as BusinessBranchOnly[])("ramo %s: destaques combinados (F2-J1)", (branch) => {
    expect(BRANCH_PROFILES[branch].highlighted).toEqual(HIGHLIGHTS[branch]);
  });

  it.each(ALL_KEYS)("ramo %s: Fornecedores, Funil e Comissões estão no menu (DEC-63: nada bloqueado por ramo)", (key) => {
    expect(BRANCH_PROFILES[key].menuOrder).toEqual(expect.arrayContaining(["fornecedores", "funil", "comissoes"]));
    expect(BRANCH_PROFILES[key].menuOrder).not.toContain("contratos");
  });

  it.each(ALL_KEYS)("ramo %s: mainMenu é um subconjunto de menuOrder, na mesma ordem", (key) => {
    const { mainMenu, menuOrder } = BRANCH_PROFILES[key];
    expect(mainMenu.length).toBeGreaterThan(0);
    expect(mainMenu).toEqual(menuOrder.filter((id) => mainMenu.includes(id)));
  });

  it("sem ramo definido, o menu segue a ordem do registro", () => {
    expect(BRANCH_PROFILES.nao_definido.menuOrder).toEqual(menuIds());
  });

  it.each(ALL_KEYS)("ramo %s: no máximo 4 destaques, todos itens do menu", (key) => {
    const { highlighted } = BRANCH_PROFILES[key];
    expect(MAX_HIGHLIGHTED).toBe(4);
    expect(highlighted.length).toBeLessThanOrEqual(MAX_HIGHLIGHTED);
    expect(new Set(highlighted).size).toBe(highlighted.length);
    for (const id of highlighted) expect(menuIds()).toContain(id);
  });

  it.each(ALL_KEYS)("ramo %s: newRecordOrder usa só ids de NEW_RECORD_IDS e não deixa nenhum de fora", (key) => {
    const { newRecordOrder } = BRANCH_PROFILES[key];
    for (const id of newRecordOrder) expect(NEW_RECORD_IDS).toContain(id);
    expect(new Set(newRecordOrder)).toEqual(new Set(NEW_RECORD_IDS));
    expect(newRecordOrder).toHaveLength(NEW_RECORD_IDS.length);
  });

  it("NEW_RECORD_IDS tem os 15 tipos de G3, Nova cobrança (F3-I4) e Importar extrato (F3-I8)", () => {
    expect([...NEW_RECORD_IDS].sort()).toEqual(
      [
        "cliente", "fornecedor", "produto", "servico", "tarefa", "compromisso", "oportunidade",
        "receita", "despesa", "compra", "contrato", "venda", "orcamento", "transferencia", "cobranca", "extrato", "nota",
        // F5-H3: Novo pedido de compra e Nova OS (valem a partir da F5).
        "pedido_compra", "os",
      ].sort(),
    );
  });

  it.each(ALL_KEYS)("ramo %s: missionSet é o conjunto da F6 (F2 + financeiro + emissão de notas + as da F5 do ramo + a visão de relatório; sem ramo só as comuns)", (key) => {
    const { missionSet } = BRANCH_PROFILES[key];
    const expected = key === "nao_definido" ? F2_MISSION_SETS[key] : [...F2_MISSION_SETS[key], "emissao_notas", ...F5_MISSIONS_POR_RAMO[key], "primeira_visao_relatorio"];
    expect(new Set(missionSet)).toEqual(new Set(expected));
    expect(missionSet).toHaveLength(expected.length);
    for (const id of missionSet) expect(MISSION_IDS).toContain(id);
  });

  it("missões de comércio e de serviços diferem", () => {
    expect(new Set(BRANCH_PROFILES.comercio.missionSet)).not.toEqual(new Set(BRANCH_PROFILES.servicos.missionSet));
  });

  it.each(ALL_KEYS)("ramo %s: cartões do Início válidos e sem repetição", (key) => {
    const { homeCards } = BRANCH_PROFILES[key];
    expect(homeCards.length).toBeGreaterThan(0);
    expect(new Set(homeCards).size).toBe(homeCards.length);
    for (const id of homeCards) expect(HOME_CARD_IDS).toContain(id);
  });

  it("serviços põe a agenda antes do caixa no Início (F4)", () => {
    const cards = BRANCH_PROFILES.servicos.homeCards;
    expect(cards.indexOf("agenda_hoje")).toBeGreaterThanOrEqual(0);
    expect(cards.indexOf("agenda_hoje")).toBeLessThan(cards.indexOf("caixa_hoje"));
  });

  it.each(ALL_KEYS)("ramo %s: todo termo tem texto e há modelos sugeridos", (key) => {
    const { terms, templates } = BRANCH_PROFILES[key];
    expect(Object.keys(terms).sort()).toEqual([...TERM_KEYS].sort());
    for (const value of Object.values(terms)) expect(value.trim()).not.toBe("");
    expect(templates.length).toBeGreaterThan(0);
  });

  it("os termos mudam com o ramo: comércio fala em Produto, serviços em Serviço", () => {
    expect(BRANCH_PROFILES.comercio.terms.item).toBe("Produto");
    expect(BRANCH_PROFILES.servicos.terms.item).toBe("Serviço");
    expect(BRANCH_PROFILES.comercio.terms.cliente).toBe("Cliente");
  });

  it("resolveBranchProfile cai em 'nao_definido' com valor ausente ou desconhecido", () => {
    expect(resolveBranchProfile(undefined)).toBe(BRANCH_PROFILES.nao_definido);
    expect(resolveBranchProfile(null)).toBe(BRANCH_PROFILES.nao_definido);
    expect(resolveBranchProfile("padaria")).toBe(BRANCH_PROFILES.nao_definido);
    expect(resolveBranchProfile("servicos")).toBe(BRANCH_PROFILES.servicos);
  });
});

describe("F3-J1: as cinco telas do financeiro por ramo (principal x 'Mais')", () => {
  const NOVAS = ["bancos", "conciliacao", "cobrancas", "fluxo-dre", "pagamentos"] as const;
  const PRINCIPAL_POR_RAMO: Record<BusinessBranchOnly, string[]> = {
    comercio: ["cobrancas", "bancos"],
    servicos: ["cobrancas", "fluxo-dre"],
    industria: ["bancos", "pagamentos", "fluxo-dre"],
    misto: ["cobrancas", "bancos"],
  };

  it.each(Object.keys(PRINCIPAL_POR_RAMO) as BusinessBranchOnly[])("ramo %s: só as novas combinadas vão ao principal; as outras ficam em 'Mais'", (branch) => {
    const { mainMenu } = BRANCH_PROFILES[branch];
    expect(NOVAS.filter((id) => mainMenu.includes(id))).toEqual(
      NOVAS.filter((id) => PRINCIPAL_POR_RAMO[branch].includes(id)),
    );
    // Nada some: todas continuam no menu completo do ramo.
    for (const id of NOVAS) expect(BRANCH_PROFILES[branch].menuOrder).toContain(id);
  });

  it("sem ramo definido, nenhuma das novas vai ao principal (só 'Mais')", () => {
    for (const id of NOVAS) expect(BRANCH_PROFILES.nao_definido.mainMenu).not.toContain(id);
    for (const id of NOVAS) expect(BRANCH_PROFILES.nao_definido.menuOrder).toContain(id);
  });

  it("Conciliação não está no principal de nenhum ramo (entra por Contas bancárias, pelo atalho N I e por 'Mais')", () => {
    for (const key of ALL_KEYS) expect(BRANCH_PROFILES[key].mainMenu).not.toContain("conciliacao");
  });
});

describe("F5-J1: o menu \"Novo\" de cada ramo (Nova OS só com service_orders.create)", () => {
  const novos = (key: BranchProfileKey, can: (resource: string, action: string) => boolean) =>
    availableNewRecordTypes(BRANCH_PROFILES[key].newRecordOrder, can).map((type) => type.id);

  it.each(["servicos", "misto"] as const)("ramo %s: Nova OS vem logo nas primeiras posições do menu Novo", (key) => {
    expect(novos(key, () => true).indexOf("os")).toBeLessThan(4);
  });

  it.each(["comercio", "industria"] as const)("ramo %s: Novo pedido de compra vem logo nas primeiras posições do menu Novo", (key) => {
    expect(novos(key, () => true).indexOf("pedido_compra")).toBeLessThan(4);
  });

  it.each(ALL_KEYS)("ramo %s: Nova OS só aparece com service_orders.create e o pedido de compra só com purchases.create", (key) => {
    expect(novos(key, () => true)).toEqual(expect.arrayContaining(["os", "pedido_compra"]));
    expect(novos(key, (resource, action) => !(resource === "service_orders" && action === "create"))).not.toContain("os");
    expect(novos(key, (resource, action) => !(resource === "purchases" && action === "create"))).not.toContain("pedido_compra");
    expect(novos(key, (resource, action) => resource === "service_orders" && action === "view")).not.toContain("os");
  });
});

describe("orderMenuEntries (aplicar o ramo ao menu nunca tira item)", () => {
  it.each(ALL_KEYS)("ramo %s: devolve os mesmos itens do menu, na ordem do perfil", (key) => {
    const profile = BRANCH_PROFILES[key];
    const ordered = orderMenuEntries(menuEntries(), profile);
    expect(ordered.map((item) => item.entry.id)).toEqual(profile.menuOrder);
    expect(new Set(ordered.map((item) => item.entry))).toEqual(new Set(menuEntries()));
  });

  it("marca como destaque só os itens do perfil", () => {
    const profile = BRANCH_PROFILES.servicos;
    const ordered = orderMenuEntries(menuEntries(), profile);
    const marcados = ordered.filter((item) => item.highlighted).map((item) => item.entry.id);
    expect(new Set(marcados)).toEqual(new Set(profile.highlighted));
  });

  it("item fora do perfil continua no menu, no fim, na ordem do registro", () => {
    const novo: ModuleEntry = { ...MODULE_REGISTRY[0], id: "modulo_novo" as ModuleEntry["id"], path: "/dashboard/novo" };
    const entries = [...menuEntries(), novo];
    const ordered = orderMenuEntries(entries, BRANCH_PROFILES.comercio);
    expect(ordered).toHaveLength(entries.length);
    expect(ordered.at(-1)?.entry.id).toBe("modulo_novo");
  });

  it("perfil com id que não está no menu não cria item fantasma", () => {
    const semFinanceiro = menuEntries().filter((entry) => entry.id !== "financeiro");
    const ordered = orderMenuEntries(semFinanceiro, BRANCH_PROFILES.comercio);
    expect(ordered.map((item) => item.entry.id)).not.toContain("financeiro");
    expect(ordered).toHaveLength(semFinanceiro.length);
  });
});
