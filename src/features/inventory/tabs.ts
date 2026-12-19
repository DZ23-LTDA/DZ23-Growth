import type { ComponentType } from "react";

import type { AccessAction, AccessResource } from "@/features/access/useAccess";

import { BalancesList } from "./BalancesList";
import { CountsList } from "./CountsList";
import { HoldsTab } from "./HoldsTab";
import { IndicatorsTab } from "./IndicatorsTab";
import { LotsList } from "./LotsList";
import { MovementsKardex } from "./MovementsKardex";
import { ProductionTab } from "./ProductionTab";
import { TransfersList } from "./TransfersList";

export interface InventoryTabDef {
  /** Valor de `?aba=` na URL (estável: cartões, sino e atalhos apontam para ele). */
  id: string;
  label: string;
  /** Posição da aba. Passos de 10: as abas da F3 (Inventário, Produção, Indicadores) entram com 60, 70 e 80. */
  order: number;
  /** Permissão para a aba aparecer. */
  resource: AccessResource;
  action: AccessAction;
  component: ComponentType;
}

/**
 * As abas do estoque. Para criar uma aba nova (F3), acrescente UMA linha aqui, com uma `order` livre; a tela e o teste de
 * extensão não mudam. Nada é calculado no navegador: cada aba lê o servidor.
 */
export const INVENTORY_TABS: readonly InventoryTabDef[] = [
  { id: "saldos", label: "Saldos", order: 10, resource: "inventory", action: "view", component: BalancesList },
  { id: "movimentos", label: "Movimentos", order: 20, resource: "inventory", action: "view", component: MovementsKardex },
  { id: "lotes", label: "Lotes e validade", order: 30, resource: "inventory", action: "view", component: LotsList },
  { id: "transferencias", label: "Transferências", order: 40, resource: "inventory", action: "view", component: TransfersList },
  { id: "reservas", label: "Reservas e bloqueios", order: 50, resource: "inventory", action: "view", component: HoldsTab },
  // F5-F3
  { id: "inventario", label: "Inventário", order: 60, resource: "inventory", action: "view", component: CountsList },
  { id: "producao", label: "Produção", order: 70, resource: "inventory", action: "view", component: ProductionTab },
  { id: "indicadores", label: "Indicadores", order: 80, resource: "inventory", action: "view", component: IndicatorsTab },
];

/** As abas que o perfil pode ver, na ordem do campo `order`. */
export function visibleInventoryTabs(can: (resource: AccessResource, action?: AccessAction) => boolean, tabs: readonly InventoryTabDef[] = INVENTORY_TABS): InventoryTabDef[] {
  return tabs.filter((tab) => can(tab.resource, tab.action)).sort((a, b) => a.order - b.order);
}

/** A aba pedida em `?aba=`; id desconhecido (ou ausente) cai na primeira. */
export function resolveInventoryTab(tabs: readonly InventoryTabDef[], requested: string | null): InventoryTabDef {
  const first = tabs[0];
  if (!first) throw new Error("O estoque precisa de ao menos uma aba visível.");
  return tabs.find((tab) => tab.id === requested) ?? first;
}
