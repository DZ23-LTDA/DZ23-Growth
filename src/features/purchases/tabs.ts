/**
 * F5-F1 — abas de Compras (DEC-63: o menu não ganha item novo; tudo é aba). Cada aba traz o recurso e a ação que o servidor
 * exige para ela; quem não pode ver a aba não a vê (a tela nunca mostra aba vazia por falta de acesso).
 *
 * Arquivo de junção da F5: as outras tarefas que acrescentam uma aba em Compras entregam a linha dela aqui.
 */
import type { AccessAction, AccessResource } from "@/features/access/useAccess";

export type PurchaseTabId = "pedidos" | "cotacoes" | "recebimentos" | "notas" | "devolucoes";

export interface PurchaseTab {
  id: PurchaseTabId;
  label: string;
  /** Recurso e ação que abrem a aba. */
  access: { resource: AccessResource; action: AccessAction };
}

/** A ordem é a da tela. */
export const PURCHASE_TABS: readonly PurchaseTab[] = [
  { id: "pedidos", label: "Pedidos", access: { resource: "purchases", action: "view" } },
  { id: "cotacoes", label: "Cotações", access: { resource: "purchases", action: "view" } },
  { id: "recebimentos", label: "Recebimentos", access: { resource: "purchases", action: "view" } },
  { id: "notas", label: "Notas para dar entrada", access: { resource: "fiscal_received", action: "view" } },
  { id: "devolucoes", label: "Devoluções", access: { resource: "purchases", action: "view" } },
];

export function buildPurchaseTabs(can: (resource: AccessResource, action?: AccessAction) => boolean): PurchaseTab[] {
  return PURCHASE_TABS.filter((tab) => can(tab.access.resource, tab.access.action));
}

export function isPurchaseTabId(value: string | null): value is PurchaseTabId {
  return PURCHASE_TABS.some((tab) => tab.id === value);
}
