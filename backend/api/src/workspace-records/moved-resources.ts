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

/**
 * F2-I3: resposta de toda rota de um recurso movido — `410 RESOURCE_MOVED` com o destino em
 * `details.movedTo`, para qualquer perfil (inclusive o dono), antes de ler corpo, consulta ou banco e
 * sem devolver dado. O banco também recusa gravação (gatilho da migração 20261202002600).
 */
export class ResourceMovedError extends Error {
  readonly code = 'RESOURCE_MOVED';
  readonly statusCode = 410;
  readonly details: { resource: MovedWorkspaceResource; movedTo: string };

  constructor(resource: MovedWorkspaceResource, movedTo: string = F2_MOVED_RESOURCE_DESTINATIONS[resource]) {
    super(`Este cadastro mudou de lugar e não é mais lido nem gravado aqui. Use ${movedTo}.`);
    this.name = 'ResourceMovedError';
    this.details = { resource, movedTo };
  }
}

/** Lança o 410 quando o recurso foi movido; não faz nada para os outros. */
export function assertWorkspaceResourceNotMoved(resource: string): void {
  if (isMovedWorkspaceResource(resource)) throw new ResourceMovedError(resource);
}
