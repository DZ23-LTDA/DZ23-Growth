/**
 * Modules service — thin facade over the DataProvider so pages never touch
 * the modules Zustand store directly.
 *
 * `useModuleActive(id)` is the store-agnostic replacement for the historical
 * `useModulesStore((s) => s.isActive(id))`; production reads module catalog
 * data through the RestProvider while this helper keeps local UI checks
 * reactive.
 */
import { DataProvider } from "@/services/providers";
import { useModulesStore } from "@/stores/modulesStore";

export const modulesService = DataProvider.modules;

/** Reactive check — true when the module is installed/active for the tenant. */
export function useModuleActive(id: string): boolean {
  return useModulesStore((s) => s.isActive(id));
}
