import { isBusinessBranch, type BusinessBranch } from "../../../backend/shared/src/business-branch";
import { missionSetFor, type MissionId } from "./missions";
import { menuEntries } from "./registry";
import { NEW_RECORD_IDS, type NewRecordId } from "./shortcuts";
import type { ModuleEntry, ModuleId } from "./types";

/**
 * Perfil do ramo da empresa (F1-A5).
 *
 * DEC-63: o ramo só muda ORDEM, DESTAQUE, TERMOS, CARTÕES e MISSÕES. O conjunto de itens
 * do menu é o mesmo em todo ramo; quem decide o acesso é a permissão do servidor. Por isso
 * `menuOrder` é sempre uma permutação de todos os itens do menu e `orderMenuEntries` nunca
 * tira nada — item que o perfil não conhece vai para o fim, na ordem do registro.
 */

export type BranchProfileKey = BusinessBranch | "nao_definido";

/** Nome do ramo para o dono ler. */
export const BRANCH_LABELS: Readonly<Record<BranchProfileKey, string>> = {
  comercio: "Comércio",
  servicos: "Serviços",
  industria: "Indústria",
  misto: "Comércio e serviços",
  nao_definido: "Ramo não definido",
};

/** Cartões do Início (a tela é da F1-F4). */
export const HOME_CARD_IDS = [
  "caixa_hoje",
  "a_receber",
  "a_pagar",
  "vendas_mes",
  "estoque_baixo",
  "agenda_hoje",
  "atendimentos_abertos",
] as const;
export type HomeCardId = (typeof HOME_CARD_IDS)[number];

/** Palavras da interface que mudam com o ramo. */
export const TERM_KEYS = ["cliente", "clientes", "item", "itens"] as const;
export type TermKey = (typeof TERM_KEYS)[number];

/** Limite de itens com o selo "Para o seu ramo". */
export const MAX_HIGHLIGHTED = 4;

export interface BranchProfile {
  branch: BranchProfileKey;
  /** Todos os ids do menu, só reordenados. */
  menuOrder: ModuleId[];
  /** No máximo 4, com o selo "Para o seu ramo". */
  highlighted: ModuleId[];
  /** Ordem do menu "Novo" (G3). Todos os tipos, só reordenados. */
  newRecordOrder: NewRecordId[];
  /** Cartões do Início, em ordem (F4). */
  homeCards: HomeCardId[];
  /**
   * Missões de primeiro uso (F2): as do ramo que já valem na fase atual (F2-I1: `primeiro_orcamento`
   * e `primeira_venda` entram quando a fase vira F2, igual ao servidor).
   */
  missionSet: MissionId[];
  terms: Record<TermKey, string>;
  /** Modelos de documento sugeridos ao ramo. */
  templates: string[];
}

/** Coloca `lead` na frente e completa com os demais ids de `all`, na ordem original. */
function leadWith<T extends string>(all: readonly T[], lead: readonly T[]): T[] {
  const known = new Set(all);
  const front = lead.filter((id, index) => known.has(id) && lead.indexOf(id) === index);
  const placed = new Set(front);
  return [...front, ...all.filter((id) => !placed.has(id))];
}

const MENU_IDS: readonly ModuleId[] = menuEntries().map((entry) => entry.id);

const TERMS_PRODUTO: Record<TermKey, string> = {
  cliente: "Cliente",
  clientes: "Clientes",
  item: "Produto",
  itens: "Produtos",
};

const TERMS_SERVICO: Record<TermKey, string> = {
  cliente: "Cliente",
  clientes: "Clientes",
  item: "Serviço",
  itens: "Serviços",
};

const TERMS_MISTO: Record<TermKey, string> = {
  cliente: "Cliente",
  clientes: "Clientes",
  item: "Produto ou serviço",
  itens: "Produtos e serviços",
};

export const BRANCH_PROFILES: Readonly<Record<BranchProfileKey, BranchProfile>> = {
  comercio: {
    branch: "comercio",
    menuOrder: leadWith(MENU_IDS, ["inicio", "caixa", "vendas", "produtos", "estoque", "compras", "fornecedores", "financeiro", "notas"]),
    highlighted: ["caixa", "vendas", "produtos", "estoque"],
    newRecordOrder: leadWith(NEW_RECORD_IDS, [
      "venda", "produto", "cliente", "compra", "fornecedor", "orcamento", "receita", "despesa", "nota",
    ]),
    homeCards: ["caixa_hoje", "vendas_mes", "a_receber", "a_pagar", "estoque_baixo"],
    missionSet: missionSetFor("comercio"),
    terms: TERMS_PRODUTO,
    templates: ["Recibo de venda", "Termo de troca e devolução", "Pedido de compra ao fornecedor"],
  },
  servicos: {
    branch: "servicos",
    // F2-J1: Contratos virou aba de Vendas; o Funil entra no lugar e Vendas ganha o destaque.
    menuOrder: leadWith(MENU_IDS, ["inicio", "agenda", "atendimento", "clientes", "vendas", "funil", "financeiro", "notas"]),
    highlighted: ["agenda", "vendas", "clientes", "atendimento"],
    newRecordOrder: leadWith(NEW_RECORD_IDS, [
      "compromisso", "cliente", "servico", "orcamento", "contrato", "oportunidade", "tarefa", "receita", "despesa", "nota",
    ]),
    homeCards: ["agenda_hoje", "atendimentos_abertos", "a_receber", "a_pagar", "caixa_hoje", "vendas_mes"],
    missionSet: missionSetFor("servicos"),
    terms: TERMS_SERVICO,
    templates: ["Contrato de prestação de serviço", "Orçamento de serviço", "Termo de garantia do serviço"],
  },
  industria: {
    branch: "industria",
    menuOrder: leadWith(MENU_IDS, ["inicio", "produtos", "estoque", "compras", "fornecedores", "vendas", "financeiro", "notas"]),
    highlighted: ["produtos", "estoque", "compras", "vendas"],
    newRecordOrder: leadWith(NEW_RECORD_IDS, [
      "produto", "compra", "fornecedor", "venda", "cliente", "orcamento", "receita", "despesa", "nota",
    ]),
    homeCards: ["estoque_baixo", "a_pagar", "a_receber", "vendas_mes", "caixa_hoje"],
    missionSet: missionSetFor("industria"),
    terms: TERMS_PRODUTO,
    templates: ["Pedido de compra de matéria-prima", "Ficha técnica do produto", "Pedido de venda"],
  },
  misto: {
    branch: "misto",
    menuOrder: leadWith(MENU_IDS, ["inicio", "vendas", "caixa", "agenda", "produtos", "funil", "financeiro", "notas"]),
    highlighted: ["vendas", "caixa", "agenda", "produtos"],
    newRecordOrder: leadWith(NEW_RECORD_IDS, [
      "venda", "cliente", "compromisso", "produto", "servico", "orcamento", "receita", "despesa", "nota",
    ]),
    homeCards: ["caixa_hoje", "agenda_hoje", "vendas_mes", "a_receber", "a_pagar", "estoque_baixo"],
    missionSet: missionSetFor("misto"),
    terms: TERMS_MISTO,
    templates: ["Recibo de venda", "Contrato de prestação de serviço", "Orçamento de produtos e serviços"],
  },
  nao_definido: {
    branch: "nao_definido",
    menuOrder: [...MENU_IDS],
    highlighted: [],
    newRecordOrder: [...NEW_RECORD_IDS],
    homeCards: [...HOME_CARD_IDS],
    missionSet: missionSetFor(undefined),
    terms: TERMS_MISTO,
    templates: ["Recibo de venda", "Contrato de prestação de serviço"],
  },
};

/** Perfil para o ramo gravado na empresa. Sem ramo (ou valor desconhecido) → "nao_definido". */
export function resolveBranchProfile(branch: string | null | undefined): BranchProfile {
  return isBusinessBranch(branch) ? BRANCH_PROFILES[branch] : BRANCH_PROFILES.nao_definido;
}

export interface OrderedMenuEntry {
  entry: ModuleEntry;
  /** Mostra o selo "Para o seu ramo". */
  highlighted: boolean;
}

/**
 * Aplica o perfil ao menu: reordena e marca destaques. Nunca remove item (DEC-63) e nunca
 * cria item que não veio em `entries` (quem filtra por permissão é quem monta `entries`).
 */
export function orderMenuEntries(entries: readonly ModuleEntry[], profile: BranchProfile): OrderedMenuEntry[] {
  const rank = new Map(profile.menuOrder.map((id, index) => [id, index]));
  const highlighted = new Set(profile.highlighted);
  return entries
    .map((entry, index) => ({ entry, index, rank: rank.get(entry.id) ?? Number.POSITIVE_INFINITY }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ entry }) => ({ entry, highlighted: highlighted.has(entry.id) }));
}
