import type { WorkspaceRecordResource } from './workspace-records.types.js';

/**
 * F2-I2: recursos de `workspace_records` que viraram domínio próprio na F2 (copiados com o MESMO id
 * pela E3). Nenhum leitor fora do domínio genérico de registros pode lê-los ou gravá-los (varredura em
 * `backend/tests/legacy-readers-sweep.test.ts`); a I3 faz as rotas antigas responderem 410 com o
 * destino abaixo e o banco recusar gravação.
 */
export const F2_MOVED_WORKSPACE_RESOURCES = [
  'contacts',
  'products',
  'deals',
  'contracts',
  'pos-quotes',
  'pos-commission-rules',
  'pos-commissions',
] as const satisfies readonly WorkspaceRecordResource[];

export type MovedWorkspaceResource = typeof F2_MOVED_WORKSPACE_RESOURCES[number];

/** Para onde cada recurso foi (o `movedTo` do 410 da I3). */
export const F2_MOVED_RESOURCE_DESTINATIONS: Readonly<Record<MovedWorkspaceResource, string>> = Object.freeze({
  contacts: '/api/parties',
  products: '/api/catalog/items',
  deals: '/api/crm/opportunities',
  contracts: '/api/sales/contracts',
  'pos-quotes': '/api/sales/documents',
  'pos-commission-rules': '/api/commission-rules',
  'pos-commissions': '/api/commissions',
});

const MOVED: ReadonlySet<string> = new Set(F2_MOVED_WORKSPACE_RESOURCES);

export function isMovedWorkspaceResource(resource: string): resource is MovedWorkspaceResource {
  return MOVED.has(resource);
}
