import { LEGACY_FINANCE_RESOURCES } from '../finance/legacy/legacy-finance-resources.js';

import type { LegacyFinanceResource } from '../finance/legacy/legacy-finance-resources.js';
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

/** Recurso movido na F2 (domínio próprio). O financeiro antigo (F3-C5) tem a lista dele, abaixo. */
export function isMovedWorkspaceResource(resource: string): resource is MovedWorkspaceResource {
  return MOVED.has(resource);
}

/**
 * F3-C5: o financeiro ANTIGO (títulos em JSON, categorias e centros de custo só com nome) foi copiado para o
 * razão pela C3 (parcela, categoria e centro com o MESMO id) e cortado: toda rota antiga responde 410 com o
 * destino abaixo e o banco recusa gravação (gatilho da migração 20261203001900).
 */
export const F3_MOVED_WORKSPACE_RESOURCES = LEGACY_FINANCE_RESOURCES;

/** Para onde cada recurso do financeiro antigo foi (o `movedTo` do 410). */
export const F3_MOVED_RESOURCE_DESTINATIONS: Readonly<Record<LegacyFinanceResource, string>> = Object.freeze({
  finance: '/api/finance/titles',
  'finance-categories': '/api/finance/categories',
  'finance-cost-centers': '/api/finance/cost-centers',
});

const F3_MOVED: ReadonlySet<string> = new Set(F3_MOVED_WORKSPACE_RESOURCES);

/** Recurso do financeiro antigo cortado na F3-C5. */
export function isF3MovedWorkspaceResource(resource: string): resource is LegacyFinanceResource {
  return F3_MOVED.has(resource);
}

/** Qualquer recurso que saiu de `workspace_records` (F2 ou F3): toda rota genérica dele responde 410. */
export type RetiredWorkspaceResource = MovedWorkspaceResource | LegacyFinanceResource;

export function isRetiredWorkspaceResource(resource: string): resource is RetiredWorkspaceResource {
  return MOVED.has(resource) || F3_MOVED.has(resource);
}

function destinationOf(resource: RetiredWorkspaceResource): string {
  return isF3MovedWorkspaceResource(resource) ? F3_MOVED_RESOURCE_DESTINATIONS[resource] : F2_MOVED_RESOURCE_DESTINATIONS[resource];
}

/**
 * F2-I3: resposta de toda rota de um recurso movido — `410 RESOURCE_MOVED` com o destino em
 * `details.movedTo`, para qualquer perfil (inclusive o dono), antes de ler corpo, consulta ou banco e
 * sem devolver dado. O banco também recusa gravação (gatilho da migração 20261202002600).
 */
export class ResourceMovedError extends Error {
  readonly code = 'RESOURCE_MOVED';
  readonly statusCode = 410;
  readonly details: { resource: RetiredWorkspaceResource; movedTo: string };

  constructor(resource: RetiredWorkspaceResource, movedTo: string = destinationOf(resource)) {
    super(`Este cadastro mudou de lugar e não é mais lido nem gravado aqui. Use ${movedTo}.`);
    this.name = 'ResourceMovedError';
    this.details = { resource, movedTo };
  }
}

/** Lança o 410 quando o recurso foi movido (F2 ou o financeiro antigo da F3); não faz nada para os outros. */
export function assertWorkspaceResourceNotMoved(resource: string): void {
  if (isRetiredWorkspaceResource(resource)) throw new ResourceMovedError(resource);
}
