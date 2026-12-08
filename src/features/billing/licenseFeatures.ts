import { moduleFeatureMap } from "@matrix";
import { isPlatformRole } from "@/types/auth";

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

/**
 * Recurso comercial ligado a um item. O menu não declara mais módulo exigido (F1-A1, D18);
 * `requiredModule` fica aceito só para quem ainda consulta pelo id do módulo.
 */
export function featureForNavItem(item: { id: string; requiredModule?: string }): BillingFeatureKey | undefined {
  return MODULE_FEATURES[item.id] ?? featureForModule(item.requiredModule);
}

export function isPlatformBypassRole(role?: string | null, isPlatformAdmin?: boolean): boolean {
  return isPlatformRole(role) || isPlatformAdmin === true;
}
