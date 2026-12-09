import { ResourceMovedError, isF3MovedWorkspaceResource } from '../workspace-records/moved-resources.js';

import type { LegacyFinanceResource } from '../finance/legacy/legacy-finance-resources.js';
import type { WorkspaceRecordResource } from '../workspace-records/workspace-records.types.js';
import type { AccessResource } from './access.types.js';

/**
 * Recurso de acesso exigido por cada recurso de registro (F1-C2).
 *
 * Exaustivo e sem padrão permissivo: o `Record` obriga um destino para cada recurso mantido
 * pela F0 (KEPT_RESOURCES) e um recurso fora do mapa é recusado com erro, nunca liberado.
 *
 * F3-C5: o financeiro ANTIGO (títulos em JSON, categorias e centros de custo) saiu de `workspace_records`
 * (rotas 410, banco recusa gravação). Ele não tem mais recurso de acesso aqui: pedir um destino para ele é
 * erro de programação e responde o mesmo 410 RESOURCE_MOVED das rotas (falha fechada, nunca libera). A
 * trilha antiga desses recursos tem as áreas dela em `finance/legacy/legacy-finance-resources.ts`.
 */
export type ActiveWorkspaceRecordResource = Exclude<WorkspaceRecordResource, LegacyFinanceResource>;

export const WORKSPACE_ACCESS_RESOURCE_MAP: Readonly<Record<ActiveWorkspaceRecordResource, AccessResource>> = Object.freeze({
  contacts: 'customers',
  products: 'products',
  deals: 'sales',
  'pos-quotes': 'sales',
  inventory: 'inventory',
  purchases: 'purchases',
  'pos-suspended-sales': 'pos',
  'pos-returns': 'pos',
  'pos-commission-rules': 'pos',
  'pos-commissions': 'pos',
  'pos-operators': 'pos',
  'pos-audit': 'pos',
  whatsapp: 'inbox',
  tasks: 'tasks',
  projects: 'tasks',
  calendar: 'calendar',
  documents: 'documents',
  'financial-documents': 'documents',
  contracts: 'contracts',
  agents: 'sofia',
  knowledge: 'sofia',
  reports: 'reports',
  'health-score-settings': 'reports',
  modules: 'settings',
  automations: 'settings',
  companies: 'settings',
  users: 'users',
});

export function accessResourceFor(resource: WorkspaceRecordResource, _data?: Record<string, unknown>): AccessResource {
  if (isF3MovedWorkspaceResource(resource)) throw new ResourceMovedError(resource);
  if (!Object.hasOwn(WORKSPACE_ACCESS_RESOURCE_MAP, resource)) {
    throw new Error(`ACCESS_RESOURCE_UNMAPPED: recurso de registro sem recurso de acesso: ${String(resource)}`);
  }
  return WORKSPACE_ACCESS_RESOURCE_MAP[resource];
}
