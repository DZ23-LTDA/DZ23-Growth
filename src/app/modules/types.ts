import type { ComponentType } from "react";
import type { LucideIcon } from "lucide-react";
import type { AccessResource } from "../../../backend/shared/src/access-control";

export type { AccessResource } from "../../../backend/shared/src/access-control";

/** Módulos do app de empresa. O mesmo conjunto vale para todo ramo (DEC-63). */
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
  | "notas"
  | "documentos"
  | "contratos"
  | "fornecedores"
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

/** F2-J1: virada para a F2 (cadastros e vendas no menu, atalhos, missões e busca). */
export const CURRENT_PHASE: Phase = "F2";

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
