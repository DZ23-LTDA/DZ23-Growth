import { moduleFeatureMap } from '../../../shared/src/plan-matrix.js';

export const coreWorkspaceModuleIds = new Set([
  'crm', 'contacts', 'products', 'tasks', 'whatsapp', 'inbox', 'finance', 'automations', 'settings', 'sofia-ai',
]);

export const workspaceModuleDependencies: Readonly<Record<string, readonly string[]>> = {
  calendar: ['contacts'], inventory: ['products'], pos: ['products', 'finance'],
  purchases: ['inventory', 'finance'], contracts: ['contacts'],
  fiscal: ['products', 'finance'], 'financial-docs': ['contacts'],
  'knowledge-base': ['sofia-ai'], agents: ['sofia-ai'],
};

export const knownWorkspaceModuleIds = new Set([
  ...coreWorkspaceModuleIds,
  ...Object.keys(workspaceModuleDependencies),
  ...Object.values(workspaceModuleDependencies).flat(),
  'documents', 'reports', 'api-dev', 'sofia-ai',
]);

/**
 * Derivado da matriz comercial única. Este mapa era uma cópia literal do
 * MODULE_FEATURES do frontend — duas listas da mesma verdade, mantidas à mão.
 */
export const workspaceModuleFeatureKeys: Readonly<Record<string, string>> = moduleFeatureMap();

export type WorkspaceModuleExternalRequirement = {
  capability: string;
  providerIds: readonly string[];
  mode: 'one-of' | 'all';
};

/**
 * Server-side operational requirements. Keep this independent from the UI
 * catalog: route authorization must never trust a browser-computed badge.
 */
export const workspaceModuleExternalRequirements: Readonly<Record<string, readonly WorkspaceModuleExternalRequirement[]>> = {
  // Fiscal só pela Focus NFe (D4).
  fiscal: [{ capability: 'fiscal-issuance', providerIds: ['focus_nfe'], mode: 'all' }],
};

export function activeWorkspaceModuleDependents(moduleId: string, active: ReadonlySet<string>): string[] {
  return Object.entries(workspaceModuleDependencies)
    .filter(([candidate, dependencies]) => active.has(candidate) && dependencies.includes(moduleId))
    .map(([candidate]) => candidate)
    .sort();
}
