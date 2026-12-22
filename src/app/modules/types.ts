import type { ComponentType } from "react";
import type { LucideIcon } from "lucide-react";
import type { AccessResource } from "../../../backend/shared/src/access-control";
import type { BusinessBranch } from "../../../backend/shared/src/business-branch";

export type { AccessResource } from "../../../backend/shared/src/access-control";

/** Módulos do app de empresa. Todos existem em todo ramo; o ramo decide só o que vai ao menu principal. */
export type ModuleId =
  | "inicio"
  | "atendimento"
  | "tarefas"
  | "agenda"
  | "clientes"
  | "vendas"
  | "produtos"
  | "estoque"
  | "caixa"
  | "compras"
  | "financeiro"
  | "bancos"
  | "conciliacao"
  | "cobrancas"
  | "fluxo-dre"
  | "pagamentos"
  | "notas"
  | "documentos"
  | "contratos"
  | "fornecedores"
  | "ordens-servico"
  | "comissoes"
  | "funil"
  | "relatorios"
  | "sofia"
  | "aprovacoes"
  | "configuracoes";

/** Seções do menu lateral. */
export type NavSection = "trabalho" | "vender" | "operar" | "financas" | "inteligencia" | "sistema";

/** Fases do plano mestre. Um item só aparece a partir da fase em que funciona. */
export type Phase = "F1" | "F2" | "F3" | "F4" | "F5" | "F6" | "F7" | "F8" | "F9" | "F10" | "F11";

/** F5-J1: virada para a F5 (Ordens de serviço no menu por ramo; atalhos Novo pedido de compra e Nova OS; missões de depósito, entrada de compra, turno e OS). */
export const CURRENT_PHASE: Phase = "F5";

function phaseNumber(phase: Phase): number {
  return Number(phase.slice(1));
}

/**
 * Verdadeiro quando a fase já chegou. Compara pelo número: como texto, "F10" viria
 * antes de "F9" e uma tela da F10 apareceria cedo demais.
 */
export function isAvailable(phase: Phase, current: Phase = CURRENT_PHASE): boolean {
  return phaseNumber(phase) <= phaseNumber(current);
}

export interface ModuleEntry {
  id: ModuleId;
  label: string;
  /** Caminho canônico, absoluto ("/dashboard/vendas"). */
  path: string;
  icon: LucideIcon;
  section: NavSection;
  /**
   * Recurso que o servidor exige para ver a tela. `everyMember` marca a tela de todo membro (o
   * Início): ela abre para qualquer perfil e esconde por dentro o que o perfil não vê (F1-C5).
   */
  access: ModuleAccess;
  /** Carregamento sob demanda: um pedaço do bundle por rota. */
  page: () => Promise<{ default: ComponentType }>;
  showInMenu: boolean;
  availableFrom: Phase;
  /**
   * Ramos em que o item aparece no MENU PRINCIPAL (decisão da dona, 08/12/2026). Nos demais ramos ele
   * continua acessível: fica no grupo "Mais" do menu (e pode ser fixado pela empresa), na busca e
   * por link. Vazio = só em "Mais". Use `ALL_MENU_BRANCHES` para "todos os ramos".
   */
  menuBranches: readonly BusinessBranch[];
  /**
   * Endereços antigos (relativos, sem barra inicial) que continuam funcionando e
   * redirecionam para o caminho canônico, para não quebrar favoritos e links salvos.
   */
  legacyPaths?: readonly string[];
}

/**
 * Acesso exigido por uma tela do registro. `orResources`: outros recursos que também abrem a tela
 * (F1-FIX7 item 8: o Financeiro abre com contas a receber OU contas a pagar, igual ao Início).
 */
export interface ModuleAccess {
  resource: AccessResource;
  action: "view";
  everyMember?: true;
  orResources?: readonly AccessResource[];
}

/** A pessoa abre a tela? Tela de todo membro, o recurso principal ou qualquer alternativo. */
export function canOpenModule(
  entry: { access: ModuleAccess },
  can: (resource: AccessResource, action: "view") => boolean,
): boolean {
  const { access } = entry;
  if (access.everyMember) return true;
  return [access.resource, ...(access.orResources ?? [])].some((resource) => can(resource, access.action));
}

/** Todos os ramos: valor de `menuBranches` para item que serve a qualquer empresa. */
// Lista própria (e não o valor de BUSINESS_BRANCHES): scripts de Node leem o registro sem o carregador do
// TypeScript e não resolvem o "./cnae-branch-table.js" que business-branch.ts importa. O teste
// menu-ramo.test.ts garante que a lista é igual à do backend.
export const ALL_MENU_BRANCHES: readonly BusinessBranch[] = ["comercio", "servicos", "industria", "misto"];

/**
 * O item está no menu principal deste ramo? Sem ramo definido ("nao_definido") só entra o que serve a
 * todos os ramos (o conjunto mínimo comum).
 */
export function inMainMenu(entry: { menuBranches: readonly BusinessBranch[] }, branch: BusinessBranch | "nao_definido"): boolean {
  if (branch === "nao_definido") return ALL_MENU_BRANCHES.every((item) => entry.menuBranches.includes(item));
  return entry.menuBranches.includes(branch);
}
