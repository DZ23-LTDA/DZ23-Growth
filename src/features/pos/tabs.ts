/**
 * F5-D7 — abas do Caixa (DEC-63: o menu não ganha item novo; turno, sangria, fechamento, pendências e conciliação de cartões são
 * abas de "Caixa"). Cada aba traz o recurso e a ação que o servidor exige para ela; quem não pode ver a aba não a vê.
 *
 * Arquivo de junção da F5 (criado pela D7): as outras tarefas que acrescentam uma aba no Caixa entregam a linha dela aqui.
 */
import type { AccessAction, AccessResource } from "@/features/access/useAccess";

export type PosTabId = "venda" | "vendas" | "turno" | "pendencias" | "cartoes" | "fiscal" | "avancado" | "terminais";

export interface PosTab {
  id: PosTabId;
  label: string;
  access: { resource: AccessResource; action: AccessAction };
}

/** A ordem é a da tela. */
export const POS_TABS: readonly PosTab[] = [
  { id: "venda", label: "Venda", access: { resource: "pos", action: "view" } },
  { id: "vendas", label: "Vendas do turno", access: { resource: "pos", action: "view" } },
  { id: "turno", label: "Turno", access: { resource: "pos", action: "view" } },
  { id: "pendencias", label: "Pendências", access: { resource: "pos", action: "view" } },
  // Conciliação de cartões (D5): também aparece em Financeiro → Conciliação para quem não tem Caixa no menu (junção).
  { id: "cartoes", label: "Cartões", access: { resource: "reconciliation", action: "view" } },
  { id: "fiscal", label: "Fiscal", access: { resource: "pos", action: "view" } },
  { id: "avancado", label: "Avançado", access: { resource: "pos", action: "view" } },
  { id: "terminais", label: "Terminais", access: { resource: "pos", action: "view" } },
];

export function buildPosTabs(can: (resource: AccessResource, action?: AccessAction) => boolean): PosTab[] {
  return POS_TABS.filter((tab) => can(tab.access.resource, tab.access.action));
}

export function isPosTabId(value: string | null): value is PosTabId {
  return POS_TABS.some((tab) => tab.id === value);
}
