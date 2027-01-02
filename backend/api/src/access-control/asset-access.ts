import { assetNotFound } from '../assets/index.js';
import { decideAccess } from './access-policy.js';
import { assertRecordDecision } from './record-access.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AssetPurpose, AssetScope, TenantAsset } from '../assets/index.js';
import type { EffectiveAccess } from './access.types.js';
import type { ActionTarget } from './require-access.js';

export type AssetUse = 'read' | 'write' | 'delete';

/** F1-FIX14: ação do perfil que o uso do arquivo exige; `null` = todo membro (só baixar o logo). */
export function assetTarget(purpose: AssetPurpose, use: AssetUse): ActionTarget | null {
  if (purpose === 'attachment') return { resource: 'inbox', action: use === 'read' ? 'view' : use === 'delete' ? 'delete' : 'create' };
  if (purpose === 'logo' && use === 'read') return null;
  return { resource: 'settings', action: use === 'read' ? 'view' : 'edit' };
}

/**
 * Confere o arquivo já lido. O anexo segue a conversa: com "só as suas", a pessoa alcança o que está numa conversa dela e o que ela
 * mesma enviou e ainda não entrou em conversa nenhuma. Para mudar ou apagar, TODAS as conversas que usam o anexo precisam ser dela
 * (apagar tira o arquivo de todas). Fora do alcance, a resposta é a do arquivo inexistente.
 */
export async function requireAssetAccess(app: FastifyInstance, request: FastifyRequest, scope: AssetScope, id: string, use: AssetUse): Promise<TenantAsset> {
  const asset = await app.assets.get(scope, id);
  const target = assetTarget(asset.purpose, use);
  if (!target) return asset;
  const actorId = request.actor?.id ?? '';
  const access = await app.access.forRequest(request);
  const assignees = asset.purpose === 'attachment' && !seesEveryConversation(actorId, access)
    ? await app.inbox.listAttachmentAssignees(scope, id)
    : undefined;
  const ownerFor = (purpose: AssetUse) => attachmentOwner(actorId, asset.createdBy, assignees, purpose);
  const decide = (wanted: ActionTarget, purpose: AssetUse) => decideAccess(actorId, access, {
    ...wanted, ...(assignees ? { record: ownerRecord(ownerFor(purpose)) } : {}),
  } as Parameters<typeof decideAccess>[2]);
  const readTarget = assetTarget(asset.purpose, 'read');
  assertRecordDecision({
    decision: decide(target, use),
    target,
    visible: () => readTarget === null || decide(readTarget, 'read').allowed,
    notFound: assetNotFound,
  });
  return asset;
}

const ownerRecord = (ownerId: string | undefined) => (ownerId === undefined ? {} : { ownerId });

/** Quem conta como dono do anexo para este uso; `undefined` = de ninguém que peça (falha fechada). */
function attachmentOwner(actorId: string, createdBy: string, assignees: ReadonlyArray<string | null> | undefined, use: AssetUse): string | undefined {
  if (!assignees || assignees.length === 0) return createdBy;
  const mine = (assignee: string | null) => assignee === actorId;
  return (use === 'read' ? assignees.some(mine) : assignees.every(mine)) ? actorId : undefined;
}

function seesEveryConversation(actorId: string, access: EffectiveAccess): boolean {
  return decideAccess(actorId, access, { resource: 'inbox', action: 'view', record: { ownerId: `${actorId}:outra-pessoa` } }).allowed;
}
