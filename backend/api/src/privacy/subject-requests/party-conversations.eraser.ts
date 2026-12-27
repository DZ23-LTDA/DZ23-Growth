import { sql } from 'drizzle-orm';

import { channelPhones, comparePhones } from '../../../../shared/src/phone-numbers.js';
import { insertEraseDoubts, openEraseDoubts } from './erase-doubts.store.js';
import { inList, mayHavePhone, messagesOfRecord } from './legal-hold-reach.js';
import { conversationsOfParty } from './party-conversations.finder.js';
import { sofiaMediaOf, sofiaMediaOfMessages } from './sofia-media.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PrivacyEraseJobs } from './erase-jobs.js';
import type { NewEraseDoubt } from './erase-doubts.store.js';
import type { ConversationTargets } from './party-conversations.finder.js';
import type { LinkedPartyAnonymizer, SubjectScope } from './subject-requests.types.js';

/*
 * SEG-13: apaga o conteúdo das conversas de uma pessoa (caixa de entrada, conversas e tarefas da Sofia, fila humana e registros
 * de mensagem) e o que a Sofia guardou delas. Fica a linha sem dado pessoal: canal, horário, situação e quem atendeu.
 *
 * Quais conversas são dela está em `party-conversations.finder.ts`. As mensagens saem em lotes: o primeiro na transação recebida, os outros
 * pela tarefa (`erase-jobs.ts`), que também apaga a memória e os arquivos, fora do banco, e confere no fim que nada sobrou.
 */
export const ERASED_CONTACT_NAME = 'Titular anonimizado';
export const ERASED_MESSAGE_BODY = 'Mensagem apagada a pedido do titular (LGPD)';
/** Mensagens por transação. */
export const ERASE_MESSAGE_BATCH = 1000;
const KEPT_FIELDS = ['recordType', 'type', 'channel', 'provider', 'createdAt', 'erased'];

export interface ConversationEraseResult {
  /** Conversas apagadas (a mesma, em dois lugares, conta uma vez). */
  conversations: number;
  messages: number;
  records: number;
  files: number;
  /** O que espera a decisão de quem trata o pedido. */
  doubtful: number;
  memoryChecked: boolean;
  /** Tarefa que termina o apagamento depois do COMMIT. */
  jobId: string | null;
}

type Row = Record<string, unknown>;
const rowsOf = (result: unknown): Row[] => ((result as { rows?: Row[] }).rows ?? []);
const owned = (scope: SubjectScope): SQL => sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
const uuids = (ids: readonly string[]): SQL => sql`${`{${ids.join(',')}}`}::uuid[]`;

/** Um lote de mensagens destas conversas: sem conteúdo nem identificador. Devolve os identificadores e os arquivos que só existem nelas. */
export async function eraseMessageBatch(tx: DatabaseTransaction, scope: SubjectScope, conversationIds: readonly string[]): Promise<{ count: number; messageIds: string[]; fileIds: string[] }> {
  if (conversationIds.length === 0) return { count: 0, messageIds: [], fileIds: [] };
  const batch = rowsOf(await tx.execute(sql`
    SELECT m.id::text AS id, m.provider_message_id, CASE WHEN m.media_asset_id IS NULL OR EXISTS (SELECT 1 FROM public.inbox_messages AS o
             WHERE o.tenant_id = m.tenant_id AND o.company_id = m.company_id AND o.media_asset_id = m.media_asset_id AND o.conversation_id <> ALL (${uuids(conversationIds)})) THEN NULL ELSE m.media_asset_id::text END AS file
      FROM public.inbox_messages AS m WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.conversation_id = ANY (${uuids(conversationIds)})
       AND m.idempotency_key IS DISTINCT FROM 'anonimizado:' || m.id::text
     LIMIT ${ERASE_MESSAGE_BATCH} FOR UPDATE OF m`));
  if (batch.length === 0) return { count: 0, messageIds: [], fileIds: [] };
  const ids = uuids(batch.map((row) => String(row.id)));
  const messageIds = batch.map((row) => row.provider_message_id).filter((id): id is string => typeof id === 'string');
  await tx.execute(sql`UPDATE public.inbox_channel_outbox SET provider_message_id = CASE WHEN status IN ('completed', 'dead_letter') THEN NULL ELSE provider_message_id END, updated_at = pg_catalog.now()
    WHERE ${owned(scope)} AND message_id = ANY (${ids})`);
  await tx.execute(sql`DELETE FROM public.inbox_channel_delivery_events WHERE ${owned(scope)} AND provider_message_id IN ${inList(messageIds)}`);
  await tx.execute(sql`UPDATE public.inbox_messages
      SET body = ${ERASED_MESSAGE_BODY}, mentions = '[]'::jsonb, media_asset_id = NULL, kind = 'text', provider_message_id = NULL, idempotency_key = 'anonimizado:' || id::text,
          delivery_status = CASE WHEN delivery_status = 'queued' THEN 'failed' ELSE delivery_status END
    WHERE ${owned(scope)} AND id = ANY (${ids})`);
  return { count: batch.length, messageIds, fileIds: [...new Set([...batch.map((row) => row.file).filter((id): id is string => typeof id === 'string'), ...await sofiaMediaOfMessages(tx, scope, messageIds)])] };
}

/** Linhas da Sofia (registro de mensagens, fila humana e avaliações) sem contato nem conteúdo. A linha sem empresa só entra por decisão. */
export async function eraseSofiaRows(tx: DatabaseTransaction, scope: SubjectScope, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const rows = sql`tenant_id::text = ${scope.tenantId} AND (company_id IS NULL OR company_id::text = ${scope.companyId}) AND id = ANY (${uuids(ids)})`;
  await tx.execute(sql`UPDATE public.sofia_conversation_log SET contact_wa_id = 'anonimizado', message_id = 'anonimizado:' || id::text, raw_event_hash = NULL, updated_at = pg_catalog.now() WHERE ${rows}`);
  await tx.execute(sql`UPDATE public.sofia_human_queue SET contact_wa_id = 'anonimizado', contact_name = NULL, message_id = 'anonimizado:' || id::text, message_text = NULL,
      status = CASE WHEN status IN ('pending', 'assigned') THEN 'dismissed' ELSE status END, updated_at = pg_catalog.now() WHERE ${rows}`);
  await tx.execute(sql`UPDATE public.sofia_response_evaluations SET contact_id = NULL, note = NULL, message_id = 'anonimizado:' || id::text, updated_at = pg_catalog.now() WHERE ${rows}`);
  await forgetNumberChanges(tx, scope, ids);
}

/** A troca de número que cita alguma destas linhas não guarda mais o endereço de antes, e não pode ser desfeita. */
async function forgetNumberChanges(tx: DatabaseTransaction, scope: SubjectScope, ids: readonly string[]): Promise<void> {
  if (ids.length > 0) await tx.execute(sql`UPDATE public.inbox_number_changes SET restore = NULL WHERE ${owned(scope)} AND undone_at IS NULL AND restore IS NOT NULL AND row_ids && ${uuids(ids)}`);
}

interface SofiaRow { id: string; messageId: string; keys: string[]; loose: boolean }

/** As linhas da Sofia citadas numa dúvida, com o contato para conferir de quem são. */
export async function sofiaRowsById(tx: DatabaseTransaction, scope: SubjectScope, ids: readonly string[]): Promise<Array<{ id: string; messageId: string; contact: string | null; at: string | null }>> {
  if (ids.length === 0) return [];
  const from = (table: SQL, contact: SQL) => sql`SELECT id::text AS id, ${contact} AS contact, message_id, updated_at FROM ${table}
     WHERE tenant_id::text = ${scope.tenantId} AND (company_id IS NULL OR company_id::text = ${scope.companyId}) AND id = ANY (${uuids(ids)})`;
  return rowsOf(await tx.execute(sql`${from(sql`public.sofia_conversation_log`, sql`contact_wa_id`)} UNION ALL ${from(sql`public.sofia_human_queue`, sql`contact_wa_id`)} UNION ALL ${from(sql`public.sofia_response_evaluations`, sql`contact_id`)}`))
    .map((row) => ({ id: String(row.id), messageId: String(row.message_id), contact: row.contact as string | null, at: row.updated_at === null ? null : new Date(row.updated_at as string | Date).toISOString() }));
}

/** As linhas da Sofia destas mensagens ou que podem ser destes números. Sem trava: a linha que não muda não segura o pedido. */
export async function sofiaRowsOf(tx: DatabaseTransaction, scope: SubjectScope, find: { messageIds: readonly string[]; phones: readonly string[] }): Promise<SofiaRow[]> {
  if (find.messageIds.length === 0 && find.phones.length === 0) return [];
  const from = (table: SQL, contact: SQL) => sql`SELECT id::text AS id, ${contact} AS contact, message_id, company_id IS NULL AS loose FROM ${table}
     WHERE tenant_id::text = ${scope.tenantId} AND (company_id IS NULL OR company_id::text = ${scope.companyId}) AND (message_id IN ${inList(find.messageIds)} OR ${mayHavePhone(contact, find.phones)})`;
  return rowsOf(await tx.execute(sql`${from(sql`public.sofia_conversation_log`, sql`contact_wa_id`)} UNION ALL ${from(sql`public.sofia_human_queue`, sql`contact_wa_id`)} UNION ALL ${from(sql`public.sofia_response_evaluations`, sql`contact_id`)}`))
    .map((row) => ({ id: String(row.id), messageId: String(row.message_id), keys: channelPhones(row.contact), loose: row.loose === true }));
}

/** As mensagens guardadas nestes registros da Sofia e nestas conversas da caixa de entrada. */
export async function messagesIn(tx: DatabaseTransaction, scope: SubjectScope, places: { conversationIds: readonly string[]; recordIds: readonly string[] }): Promise<string[]> {
  return rowsOf(await tx.execute(sql`
    SELECT found.id FROM public.workspace_records AS w CROSS JOIN LATERAL pg_catalog.unnest(${messagesOfRecord}) AS found(id)
     WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.id = ANY (${uuids(places.recordIds)})
    UNION
    SELECT provider_message_id FROM public.inbox_messages WHERE ${owned(scope)} AND conversation_id = ANY (${uuids(places.conversationIds)}) AND provider_message_id IS NOT NULL`)).map((row) => String(row.id));
}

/** Alguma coisa destas conversas ainda está guardada? É a conferência do fim: só depois dela o pedido diz que apagou. */
export async function stillStored(tx: DatabaseTransaction, scope: SubjectScope, places: { conversationIds: readonly string[]; recordIds: readonly string[] }): Promise<boolean> {
  return rowsOf(await tx.execute(sql`
    SELECT 1 FROM public.inbox_messages WHERE ${owned(scope)} AND conversation_id = ANY (${uuids(places.conversationIds)})
       AND (body <> ${ERASED_MESSAGE_BODY} OR provider_message_id IS NOT NULL OR media_asset_id IS NOT NULL)
    UNION ALL
    SELECT 1 FROM public.inbox_conversations AS c JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ANY (${uuids(places.conversationIds)})
       AND (c.customer_name <> ${ERASED_CONTACT_NAME} OR c.provider_conversation_id IS NOT NULL
            OR (i.external_id NOT LIKE 'anonimizado:%' AND NOT EXISTS (SELECT 1 FROM public.inbox_conversations AS o WHERE o.tenant_id = c.tenant_id AND o.company_id = c.company_id AND o.contact_id = i.id AND o.id <> ALL (${uuids(places.conversationIds)}))))
    UNION ALL
    SELECT 1 FROM public.workspace_records AS w WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.id = ANY (${uuids(places.recordIds)})
       AND (w.deleted_at IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(w.data) AS field(name) WHERE field.name <> ALL (${`{${KEPT_FIELDS.join(',')}}`}::text[])))
    LIMIT 1`)).length > 0;
}

/** O contato, a conversa e o registro sem identificação. Repetir não muda o que já saiu. */
export async function erasePlaces(tx: DatabaseTransaction, scope: SubjectScope, places: { conversationIds: readonly string[]; recordIds: readonly string[] }, actorId: string): Promise<void> {
  const conversations = uuids(places.conversationIds);
  // O contato que ainda tem outra conversa viva (alvo de uma conversa só) continua identificado.
  await tx.execute(sql`UPDATE public.inbox_contacts AS i
      SET external_id = 'anonimizado:' || i.id::text, display_name = ${ERASED_CONTACT_NAME}, email = NULL, phone = NULL, updated_at = pg_catalog.now()
    WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
      AND EXISTS (SELECT 1 FROM public.inbox_conversations AS c WHERE c.tenant_id = i.tenant_id AND c.company_id = i.company_id AND c.contact_id = i.id AND c.id = ANY (${conversations}))
      AND NOT EXISTS (SELECT 1 FROM public.inbox_conversations AS c WHERE c.tenant_id = i.tenant_id AND c.company_id = i.company_id AND c.contact_id = i.id AND c.id <> ALL (${conversations}))`);
  await tx.execute(sql`UPDATE public.inbox_conversations
      SET customer_name = ${ERASED_CONTACT_NAME}, provider_conversation_id = NULL, status = 'resolved', resolved_at = COALESCE(resolved_at, pg_catalog.now()),
          unread_count = 0, version = version + 1, updated_at = pg_catalog.now()
    WHERE ${owned(scope)} AND id = ANY (${conversations})`);

  // Conversas e tarefas da Sofia: removidas, só com o tipo; depois o nome sai do histórico de atividade.
  await tx.execute(sql`UPDATE public.workspace_records AS w
      SET data = COALESCE((SELECT pg_catalog.jsonb_object_agg(kept.key, kept.value) FROM pg_catalog.jsonb_each(w.data) AS kept(key, value)
                            WHERE kept.key = ANY (${`{${KEPT_FIELDS.join(',')}}`}::text[])), '{}'::jsonb) || '{"erased": true}'::jsonb,
          deleted_at = COALESCE(w.deleted_at, pg_catalog.now()), updated_by = ${actorId}, updated_at = pg_catalog.now()
    WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.id = ANY (${uuids(places.recordIds)})`);
  await forgetNumberChanges(tx, scope, [...places.conversationIds, ...places.recordIds]);
  if (places.recordIds.length > 0) {
    await tx.execute(sql`SELECT dz23_private.privacy_purge_conversation_activity(${scope.tenantId}, ${scope.companyId}, ${uuids(places.recordIds)})`);
  }
}

export async function eraseConversations(
  tx: DatabaseTransaction,
  jobs: PrivacyEraseJobs,
  /** `requestId`: o pedido do titular que espera o fim; nulo no "esquecer" da Sofia, que só conta as dúvidas. */
  input: { scope: SubjectScope; targets: ConversationTargets; actorId: string; requestId: string | null },
): Promise<ConversationEraseResult> {
  const { scope, targets } = input;
  const mine = { conversationIds: targets.conversationIds, recordIds: targets.recordIds };
  const conversations = uuids(targets.conversationIds);
  const allMessages = new Set(await messagesIn(tx, scope, mine));
  const staying = new Set((await messagesIn(tx, scope, { conversationIds: targets.doubts.flatMap((doubt) => doubt.conversationIds), recordIds: targets.doubts.flatMap((doubt) => doubt.recordIds) })).filter((id) => !allMessages.has(id)));

  // 1. Registros da Sofia: pela mensagem ou pelo número que é só da pessoa. O que pode ser dela, mas não é certo, fica em dúvida.
  const sofia = (await sofiaRowsOf(tx, scope, { messageIds: [...allMessages], phones: [...new Set([...targets.phones, ...(targets.allPhones ?? [])])] })).filter((row) => !staying.has(row.messageId));
  const certain = sofia.filter((row) => allMessages.has(row.messageId) || comparePhones(row.keys, targets.phones) === 'same');
  const others = sofia.filter((row) => !certain.includes(row) && comparePhones(row.keys, targets.allPhones ?? []) !== 'no');
  await eraseSofiaRows(tx, scope, certain.filter((row) => !row.loose).map((row) => row.id));
  const listed = new Set(input.requestId === null ? [] : (await openEraseDoubts(tx, scope, input.requestId)).flatMap((doubt) => doubt.sofiaIds));
  const records = [{ reason: 'sem_empresa', rows: [...certain, ...others].filter((row) => row.loose && !listed.has(row.id)) }, { reason: 'outro_cadastro', rows: others.filter((row) => !row.loose) }] as const;
  const doubts: NewEraseDoubt[] = [
    ...targets.doubts.map((doubt) => ({ kind: 'conversa' as const, ...doubt })),
    ...(targets.unreadablePhones ?? []).map((phone) => ({ kind: 'telefone' as const, reason: 'telefone_ilegivel' as const, label: phone })),
    ...records.filter(({ rows }) => rows.length > 0).map(({ reason, rows }) => ({ kind: 'registro' as const, reason, sofiaIds: rows.map((row) => row.id) })),
  ];

  // 2. Caixa de entrada: nenhum envio sai mais; o contato e a conversa ficam sem identificação e as mensagens saem em lotes.
  await tx.execute(sql`UPDATE public.inbox_channel_outbox SET status = 'dead_letter', reason_code = 'CONVERSATION_ERASED', provider_message_id = NULL, updated_at = pg_catalog.now()
    WHERE ${owned(scope)} AND status = 'pending' AND dispatch_token IS NULL AND message_id IN (SELECT id FROM public.inbox_messages WHERE ${owned(scope)} AND conversation_id = ANY (${conversations}))`);
  const batch = await eraseMessageBatch(tx, scope, targets.conversationIds);
  await tx.execute(sql`DELETE FROM public.inbox_channel_delivery_events WHERE ${owned(scope)} AND provider_message_id IN ${inList([...allMessages, ...certain.filter((row) => !row.loose).map((row) => row.messageId)])}`);
  // 3. O contato, a conversa e o registro.
  await erasePlaces(tx, scope, mine, input.actorId);

  // 4. O que falta fica guardado para depois do COMMIT: os outros lotes, a memória, os arquivos e a conferência.
  if (input.requestId !== null) await insertEraseDoubts(tx, scope, { requestId: input.requestId, partyId: targets.customerId ?? '', doubts });
  const memoryIds = new Set([...allMessages, ...certain.filter((row) => !row.loose).map((row) => row.messageId)]);
  // O arquivo que o cliente mandou à Sofia segue a mensagem dele; sem conversa guardada, o número de quem mandou.
  const media = (await sofiaMediaOf(tx, scope, { messageIds: [...memoryIds], phones: [...targets.phones] })).filter((file) => !staying.has(file.messageId)).map((file) => file.id);
  await forgetNumberChanges(tx, scope, media);
  const fileIds = [...new Set([...batch.fileIds, ...media])];
  const jobId = await jobs.create(tx, {
    scope, requestId: input.requestId, messageIds: [...memoryIds], ...(targets.customerId ? { customerId: targets.customerId } : {}), partyIds: targets.partyIds ?? [], fileIds, actorId: input.actorId,
    ...mine, erased: targets.erased, hasDoubts: input.requestId !== null && doubts.length > 0,
  });
  return { conversations: targets.erased, messages: allMessages.size, records: targets.recordIds.length, files: fileIds.length, doubtful: doubts.length, memoryChecked: jobs.memoryEnabled(), jobId };
}

/** O passo das conversas no pedido do titular; roda antes de o cadastro perder os telefones. */
export function partyConversationsEraser(jobs: PrivacyEraseJobs): LinkedPartyAnonymizer<unknown> {
  return async (transaction, { scope, partyId, actorId, requestId, audit }) => {
    const tx = transaction as DatabaseTransaction;
    const targets = await conversationsOfParty(tx, scope, partyId);
    const { jobId, ...result } = await eraseConversations(tx, jobs, { scope, targets, actorId, requestId });
    await audit({
      action: 'privacy.subject.conversations_erased', resource: 'privacy_requests', recordId: requestId,
      summary: `Conversas do titular: ${result.conversations} em apagamento e ${result.doubtful} item(ns) em dúvida, à espera de decisão${result.memoryChecked ? '' : '; memória da Sofia desligada, não conferida'}`,
      after: { partyId, ...result }, scope,
    });
    return {
      resource: 'conversations', anonymized: result.conversations, doubtful: result.doubtful, ...(result.memoryChecked ? {} : { memoryUnchecked: true }), ...(targets.allPhones?.length === 0 ? { noPhone: true } : {}), ...(targets.emails?.length === 0 ? { noEmail: true } : {}),
      ...(jobId === null ? {} : { pendingErase: jobId }),
    };
  };
}
