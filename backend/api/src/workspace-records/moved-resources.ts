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

/**
 * F5-L1: pedidos de compra e agendamentos ganharam domínio próprio (F5-C1 e F5-E2). A ESCRITA no JSON antigo saiu (criar,
 * editar e excluir respondem 410 RESOURCE_MOVED com o caminho novo em `details.next`, depois do perfil e antes do corpo,
 * do módulo e do banco; o banco também recusa, gatilho da migração 20261213001200). A LEITURA continua ("Registros do
 * sistema anterior") até a dona decidir.
 *
 * F7-LOTE-IA: o registro genérico de estoque (`inventory`) também deixa de ser gravado. O estoque só muda por movimento, no controle da F5.
 */
export const F5_WRITE_RETIRED_WORKSPACE_RESOURCES = ['purchases', 'calendar', 'inventory'] as const satisfies readonly WorkspaceRecordResource[];

export type F5WriteRetiredResource = typeof F5_WRITE_RETIRED_WORKSPACE_RESOURCES[number];

/** Para onde a escrita de cada recurso foi (o `next` do 410). */
export const F5_WRITE_RETIRED_DESTINATIONS: Readonly<Record<F5WriteRetiredResource, string>> = Object.freeze({
  purchases: '/api/purchases/orders',
  calendar: '/api/appointments',
  inventory: '/api/inventory/v2/movements',
});

const F5_WRITE_RETIRED_MESSAGES: Readonly<Record<F5WriteRetiredResource, (next: string) => string>> = Object.freeze({
  purchases: (next) => `Pedidos de compra não são mais gravados aqui: use Compras (${next}). Os pedidos do sistema anterior continuam para consulta.`,
  calendar: (next) => `A agenda não é mais gravada aqui: use a Agenda (${next}). Os compromissos do sistema anterior continuam para consulta.`,
  inventory: (next) => `O estoque não é mais gravado aqui: registre a entrada, a saída ou o acerto em Estoque (${next}). Os registros do sistema anterior continuam para consulta.`,
});

const F5_WRITE_RETIRED: ReadonlySet<string> = new Set(F5_WRITE_RETIRED_WORKSPACE_RESOURCES);

export function isF5WriteRetiredResource(resource: string): resource is F5WriteRetiredResource {
  return F5_WRITE_RETIRED.has(resource);
}

/** 410 da escrita antiga de compras, agenda e estoque: `details.next` (padrão da F4-L1) e `details.movedTo` (padrão da F2-I3). */
export class ResourceWriteMovedError extends Error {
  readonly code = 'RESOURCE_MOVED';
  readonly statusCode = 410;
  readonly details: { resource: F5WriteRetiredResource; next: string; movedTo: string };

  constructor(resource: F5WriteRetiredResource) {
    const next = F5_WRITE_RETIRED_DESTINATIONS[resource];
    super(F5_WRITE_RETIRED_MESSAGES[resource](next));
    this.name = 'ResourceWriteMovedError';
    this.details = { resource, next, movedTo: next };
  }
}

/** Lança o 410 da escrita antiga (compras, agenda e estoque); a leitura não passa por aqui. */
export function assertWorkspaceResourceWritable(resource: string): void {
  if (isF5WriteRetiredResource(resource)) throw new ResourceWriteMovedError(resource);
}
