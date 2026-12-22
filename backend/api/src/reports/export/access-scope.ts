import { ACCESS_RESOURCES } from '../../access-control/access.types.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { reportOwnOnly } from '../engine/index.js';

import type { ReportScope } from '../engine/index.js';

/**
 * FIX-F6-W4 (REQ-F6-028, REQ-F6-037; ADR-0009 §2.6 e §2.8): o RECORTE DE ACESSO com que um arquivo de exportação foi gerado.
 *
 * O arquivo é uma foto do que quem pediu via naquela hora. Conferir de novo só o acesso ao relatório não basta: quem perdeu
 * uma unidade, um centro de custo ou o "ver custo" continuaria baixando as linhas antigas, e quem autoriza baixaria o arquivo
 * de alguém que vê mais do que ele. O recorte é gravado com o arquivo e o download só sai se o acesso de AGORA cobre o dele.
 *
 * Entram as ações que mudam o que aparece num relatório: ver e aprovar (aprovar compras ou estoque mostra custo; aprovar
 * inventário mostra a contagem cega). Criar, editar e excluir não mudam nenhuma linha.
 */
export const EXPORT_ACCESS_SCOPE_VERSION = 1;

type IdList = 'all' | string[];

export interface ExportAccessScope {
  version: typeof EXPORT_ACCESS_SCOPE_VERSION;
  isOwner: boolean;
  /** `recurso:ação` que a pessoa tinha, em ordem. */
  actions: string[];
  /** As de `actions` que valiam só para os próprios registros. */
  ownOnly: string[];
  /** Unidades: `'all'` só para o dono; lista vazia = só registros sem unidade. */
  businessUnitIds: IdList;
  costCenterIds: IdList;
  bankAccountIds: IdList;
}

const DATA_ACTIONS = ['view', 'approve'] as const;

/** Lista de ids em ordem e sem repetição; só `'all'` é "todos"; qualquer outra coisa vira lista vazia (falha fechada). */
function idsOf(value: unknown): IdList {
  if (value === 'all') return 'all';
  return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase()))].sort() : [];
}

export function exportAccessScopeOf(scope: ReportScope): ExportAccessScope {
  const actions: string[] = [];
  const ownOnly: string[] = [];
  for (const resource of ACCESS_RESOURCES) {
    for (const action of DATA_ACTIONS) {
      if (!decideAccess(scope.actorId, scope.access, { resource, action }).allowed) continue;
      actions.push(`${resource}:${action}`);
      if (reportOwnOnly(scope.access, resource, action)) ownOnly.push(`${resource}:${action}`);
    }
  }
  return {
    version: EXPORT_ACCESS_SCOPE_VERSION, isOwner: scope.isOwner, actions, ownOnly, businessUnitIds: idsOf(scope.businessUnitIds),
    costCenterIds: scope.isOwner ? 'all' : idsOf(scope.access.scopes?.costCenterIds), bankAccountIds: scope.isOwner ? 'all' : idsOf(scope.access.scopes?.bankAccountIds),
  };
}

const listCovers = (viewer: IdList, file: IdList): boolean => viewer === 'all' || (file !== 'all' && file.every((id) => viewer.includes(id)));

/** O valor lido do banco tem a forma do recorte? Fora dela (ou de outra versão) → `null`: ninguém além do dono baixa. */
export function parseExportAccessScope(value: unknown): ExportAccessScope | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const isList = (item: unknown): item is string[] => Array.isArray(item) && item.every((entry) => typeof entry === 'string');
  const isIds = (item: unknown): item is IdList => item === 'all' || isList(item);
  if (raw.version !== EXPORT_ACCESS_SCOPE_VERSION || typeof raw.isOwner !== 'boolean' || !isList(raw.actions) || !isList(raw.ownOnly)
    || !isIds(raw.businessUnitIds) || !isIds(raw.costCenterIds) || !isIds(raw.bankAccountIds)) return null;
  return {
    version: EXPORT_ACCESS_SCOPE_VERSION, isOwner: raw.isOwner, actions: raw.actions, ownOnly: raw.ownOnly, businessUnitIds: raw.businessUnitIds,
    costCenterIds: raw.costCenterIds, bankAccountIds: raw.bankAccountIds,
  };
}

/**
 * O acesso de quem baixa (`viewer`) cobre o do arquivo? O dono cobre tudo. Para os demais: ter cada ação do recorte, sem
 * ficar mais restrito nela ("só os seus" cobre "só os seus" apenas da MESMA pessoa), e as listas de unidade, centro de custo e
 * conta contendo as do arquivo. Sem recorte gravado (arquivo de antes da 20261222000700) → só o dono.
 */
export function coversExportAccess(viewer: ReportScope, file: ExportAccessScope | null, requestedBy: string): boolean {
  if (viewer.isOwner) return true;
  if (file === null || file.isOwner) return false;
  const now = exportAccessScopeOf(viewer);
  const sameActions = file.actions.every((action) => now.actions.includes(action)
    && (!now.ownOnly.includes(action) || (file.ownOnly.includes(action) && viewer.actorId === requestedBy)));
  return sameActions && listCovers(now.businessUnitIds, file.businessUnitIds) && listCovers(now.costCenterIds, file.costCenterIds)
    && listCovers(now.bankAccountIds, file.bankAccountIds);
}