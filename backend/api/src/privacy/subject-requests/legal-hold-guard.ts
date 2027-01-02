import { sql } from 'drizzle-orm';

import { withoutLock } from '../../database/index.js';
import { heldAmong, holdReached, keepLegalHolds, lockLegalHolds, lockPeopleForErase, reachItems } from './legal-hold-reach.js';

import type { FastifyInstance } from 'fastify';
import type { DatabaseTransaction, WhileLocked } from '../../database/index.js';
import type { SubjectScope } from './subject-requests.types.js';

/*
 * R-SEG-19: a exclusão que não tem volta (conversa, arquivo, anexo, foto) confere antes se há processo aberto ligado ao que vai sair.
 * A conferência vale até o fim da transação (`lockLegalHolds`): a exclusão no banco roda dentro dela. Arquivo e memória saem por um terceiro,
 * que não pode ser chamado com transação aberta: a trava passa para a conexão (`keepLegalHolds`) e só é solta quando eles saíram. Nos dois
 * casos, processo registrado ao mesmo tempo é visto ou espera a exclusão acabar.
 */

/** Não diz que existe processo a quem só atende: ele pode correr em segredo. */
export class LegalHoldError extends Error {
  readonly expose = true;
  readonly code = 'PRIVACY_LEGAL_HOLD';
  readonly statusCode = 409;

  constructor(message = 'Estes dados precisam ficar guardados agora por exigência legal, então nada foi alterado. Fale com quem administra a empresa.') {
    super(message);
    this.name = 'LegalHoldError';
  }
}

export interface LegalHoldTarget {
  partyIds: ReadonlyArray<string | null | undefined>;
  /** Documentos que o processo pode citar direto (título, parcela). */
  records?: ReadonlyArray<{ source: string; sourceId: string }>;
}

export async function underLegalHold(tx: DatabaseTransaction, scope: SubjectScope, target: LegalHoldTarget): Promise<boolean> {
  const partyIds = [...new Set(target.partyIds.filter((id): id is string => typeof id === 'string' && id !== ''))].sort();
  await lockPeopleForErase(tx, scope, partyIds);
  if ((await heldAmong(tx, scope, partyIds)).size > 0) return true;
  if (!target.records?.length) return false;
  return (await tx.execute(sql`
    SELECT 1 FROM public.privacy_legal_holds AS h
     WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.released_at IS NULL
       AND EXISTS (SELECT 1 FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(target.records)}::jsonb) AS r(source text, "sourceId" text) WHERE r.source = h.source AND r."sourceId" = h.source_id)
     LIMIT 1`)).rows.length > 0;
}

export async function assertNotUnderLegalHold(tx: DatabaseTransaction, scope: SubjectScope, target: LegalHoldTarget): Promise<void> {
  if (await underLegalHold(tx, scope, target)) throw new LegalHoldError();
}

type Backends = Pick<FastifyInstance, 'database' | 'config'>;

/**
 * Confere numa transação e apaga depois dela, com a trava do processo na mão até o arquivo sair: registro de processo no meio espera. Sem banco fora de produção não há processo a conferir; em produção, banco fora do ar é erro e nada
 * é apagado.
 */
async function eraseUnlessHeld<T>({ database, config }: Backends, scope: SubjectScope, check: (tx: DatabaseTransaction) => Promise<void>, erase: (whileLocked: WhileLocked) => Promise<T>): Promise<T> {
  const connected = await database.health().then((health) => health.status === 'connected').catch(() => false);
  if (!connected && config.get('NODE_ENV') !== 'production') return erase(withoutLock);
  return database.withTenantScopeThen(scope, async (tx, hold) => {
    await check(tx);
    await lockLegalHolds(tx, scope);
    await keepLegalHolds(hold, scope);
  }, (_checked, whileLocked) => erase(whileLocked));
}

/** O que a edição não pode soltar de uma conversa: a mensagem que ela tira e o vínculo com a pessoa. */
export function loosensConversation(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  if (['contactWaId', 'customerId', 'clientId'].some((key) => typeof before[key] === 'string' && before[key] !== '' && before[key] !== after[key])) return true;
  if (!Array.isArray(before.messages)) return false;
  const kept = new Set((Array.isArray(after.messages) ? after.messages : []).map((message) => JSON.stringify(message)));
  return before.messages.some((message) => !kept.has(JSON.stringify(message)));
}

/**
 * Na transação que exclui a conversa guardada pela Sofia (a memória dela sai depois) ou muda o que a prende: vale o registro de antes da
 * escrita. Devolve quem a conversa alcança, para a fila do apagamento continuar conferindo. O erro desfaz tudo. Sem transação (memória, fora de produção) não há processo a conferir.
 */
export async function assertConversationRecordFree({ config }: Pick<Backends, 'config'>, tx: DatabaseTransaction | undefined, scope: SubjectScope, before: Record<string, unknown>): Promise<string[]> {
  if (tx === undefined) {
    if (config.get('NODE_ENV') === 'production') throw new Error('PRIVACY_LEGAL_HOLD_UNAVAILABLE: a conferência de processo precisa do banco.');
    return [];
  }
  const messages = Array.isArray(before.messages) ? (before.messages as Array<{ id?: unknown } | null>).map((message) => message?.id) : [];
  const messageIds = [before.messageId, ...messages].filter((id): id is string => typeof id === 'string' && id !== '');
  const { people, held } = await holdReached(tx, scope, [{ id: 'registro', contact: before.contactWaId, customer: before.customerId, client: before.clientId, messageIds }]);
  if (held) throw new LegalHoldError();
  return people;
}

/** A conversa que não está mais na lista saiu por um pedido do titular? Sem banco (memória, fora de produção) não há pedido a conferir. */
export async function erasedByRequest({ database, config }: Backends, scope: SubjectScope, recordId: string): Promise<boolean> {
  const connected = await database.health().then((health) => health.status === 'connected').catch(() => false);
  if (!connected && config.get('NODE_ENV') !== 'production') return false;
  return (await database.withTenantScope(scope, (tx) => tx.execute(sql`SELECT 1 FROM public.workspace_records
    WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id::text = ${recordId} AND resource = 'whatsapp' AND deleted_at IS NOT NULL AND data @> '{"erased": true}'::jsonb`))).rows.length > 0;
}

/** Apaga um arquivo, que pode ser de uma conversa. */
export async function eraseAssetUnlessHeld<T>(app: Backends, scope: SubjectScope, assetId: string, erase: (whileLocked: WhileLocked) => Promise<T>): Promise<T> {
  return eraseUnlessHeld(app, scope, async (tx) => {
    const conversationIds = (await tx.execute(sql`SELECT DISTINCT conversation_id::text AS id FROM public.inbox_messages
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND media_asset_id = ${assetId}::uuid`)).rows.map((row) => String(row.id));
    const received = (await tx.execute(sql`SELECT id::text AS id, contact_wa_id AS contact, message_id FROM public.sofia_media_files
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${assetId}::uuid`)).rows.map((row) => ({ id: String(row.id), contact: row.contact, messageIds: [String(row.message_id)] }));
    if ((await holdReached(tx, scope, [...await reachItems(tx, scope, { conversationIds, recordIds: [] }), ...received])).held) throw new LegalHoldError();
  }, erase);
}

/** Apaga um documento da empresa. Ele não diz de quem é: qualquer processo aberto na empresa o segura. */
export async function eraseDocumentUnlessHeld<T>(app: Backends, scope: SubjectScope, erase: (whileLocked: WhileLocked) => Promise<T>): Promise<T> {
  return eraseUnlessHeld(app, scope, async (tx) => {
    await lockLegalHolds(tx, scope);
    if (await companyHasLegalHold(tx, scope)) throw new LegalHoldError('Este documento precisa ficar guardado agora por exigência legal, então nada foi apagado. Fale com quem administra a empresa.');
  }, erase);
}

export async function companyHasLegalHold(tx: DatabaseTransaction, scope: SubjectScope): Promise<boolean> {
  return (await tx.execute(sql`
    SELECT 1 FROM public.privacy_legal_holds WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND released_at IS NULL LIMIT 1`)).rows.length > 0;
}
