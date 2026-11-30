import { moduleFeatureMap } from "@matrix";

import type { NavItem } from "@/config/navigation";

/** As chaves declaradas na matriz; não repetidas aqui. */
export type BillingFeatureKey = string;

/**
 * Derivado da matriz comercial única (`backend/shared/src/plan-matrix.ts`), o
 * mesmo arquivo que o backend lê. Este mapa era uma cópia literal do
 * `workspaceModuleFeatureKeys` do backend, mantida à mão nos dois lados.
 */
const MODULE_FEATURES: Readonly<Record<string, BillingFeatureKey>> =
  moduleFeatureMap() as Readonly<Record<string, BillingFeatureKey>>;

export function featureForModule(moduleId?: string): BillingFeatureKey | undefined {
  return moduleId ? MODULE_FEATURES[moduleId] : undefined;
}

export function featureForNavItem(item: Pick<NavItem, "id" | "requiredModule">): BillingFeatureKey | undefined {
  return MODULE_FEATURES[item.id] ?? featureForModule(item.requiredModule);
}

export function isPlatformBypassRole(role?: string | null, isPlatformAdmin?: boolean): boolean {
  return role === "platform_owner" || role === "super_admin" || isPlatformAdmin === true;
}
