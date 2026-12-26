import { sql } from 'drizzle-orm';

import { normalizeBrazilPhone } from '../../dunning/channels/channel.port.js';
import { channelPhone, ninthDigitVariant } from '../../reports/indicators/inbox-customer-link.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PrivacyEraseJobs } from './erase-jobs.js';
import type { LinkedPartyAnonymizer, SubjectScope } from './subject-requests.types.js';

/*
 * SEG-13: apaga o conteúdo das conversas de uma pessoa (caixa de entrada, conversas e tarefas da Sofia, fila humana e registros
 * de mensagem) e o que a Sofia guardou delas. Fica a linha sem dado pessoal: canal, horário, situação e quem atendeu.
 *
 * Só entra a conversa em que o canal prova o número e o número é de um único cadastro da empresa. Na dúvida (número de dois
 * cadastros, só digitado no chat do site ou informado por uma integração, ou registro sem empresa) nada muda e é contado em
 * `doubtful`: apagar seria mexer no dado de outro.
 *
 * Tudo no banco vai na transação recebida. A memória e os arquivos ficam fora do banco: a mesma transação guarda a tarefa que os
 * apaga depois do COMMIT (`erase-jobs.ts`).
 */
export const ERASED_CONTACT_NAME = 'Titular anonimizado';
export const ERASED_MESSAGE_BODY = 'Mensagem apagada a pedido do titular (LGPD)';

export interface ConversationTargets {
  /** Conversas da caixa de entrada. */
  conversationIds: string[];
  /** Conversas e tarefas guardadas em workspace_records. */
  recordIds: string[];
  /** Números que são só desta pessoa (vazio quando o alvo é uma conversa). */
  phones: ReadonlySet<string>;
  /** Conversas que podem ser da pessoa, mas não dá para ter certeza. */
  doubtful: number;
  /** As de cima, para o que foi gravado a partir das mensagens delas também ficar como está. */
  doubtfulIds?: string[];
  customerId?: string;
  /** De quem são as conversas (alvo de uma conversa só): vai na tarefa, para as próximas tentativas conferirem os processos. */
  partyIds?: string[];
}

export interface ConversationEraseResult { conversations: number; messages: number; records: number; files: number; doubtful: number; memoryChecked: boolean; /** Tarefa que apaga a memória e os arquivos depois do COMMIT. */ jobId: string | null }

type Row = Record<string, unknown>;
const rowsOf = (result: unknown): Row[] => ((result as { rows?: Row[] }).rows ?? []);
const idsOf = (result: unknown): string[] => rowsOf(result).map((row) => String(row.id));
/** Lista de textos como um único parâmetro (os identificadores de mensagem vêm do provedor). */
const inList = (values: readonly string[]): SQL => sql`(SELECT item.value FROM pg_catalog.jsonb_array_elements_text(${JSON.stringify(values)}::jsonb) AS item(value))`;
const lastDigits = (column: SQL): SQL => sql`pg_catalog."right"(pg_catalog.regexp_replace(pg_catalog.split_part(${column}, '@', 1), '[^0-9]', '', 'g'), 8)`;

/** Números da pessoa (com e sem o nono dígito), separados em "só dela" e "de mais alguém na empresa". */
async function phonesOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<{ own: Set<string>; shared: Set<string> }> {
  const rows = rowsOf(await tx.execute(sql`
    SELECT p.id::text AS id, v.phone FROM public.parties AS p CROSS JOIN LATERAL (VALUES (p.phone), (p.mobile)) AS v(phone)
     WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.deleted_at IS NULL AND p.anonymized_at IS NULL AND v.phone IS NOT NULL
    UNION ALL
    SELECT p.id::text, t.phone FROM public.party_contacts AS t
      JOIN public.parties AS p ON p.tenant_id = t.tenant_id AND p.company_id = t.company_id AND p.id = t.party_id AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
     WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.deleted_at IS NULL AND t.phone IS NOT NULL`));
  const mine = new Set<string>();
  const others = new Set<string>();
  for (const row of rows) {
    const phone = normalizeBrazilPhone(String(row.phone));
    if (phone === null) continue;
    const variant = ninthDigitVariant(phone);
    for (const value of variant === null ? [phone] : [phone, variant]) (row.id === partyId ? mine : others).add(value);
  }
  return { own: new Set([...mine].filter((phone) => !others.has(phone))), shared: new Set([...mine].filter((phone) => others.has(phone))) };
}

/** As conversas da pessoa. Chame ANTES de limpar o cadastro: é pelo telefone dele que elas são achadas. */
export async function conversationsOfParty(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<ConversationTargets> {
  const { own, shared } = await phonesOf(tx, scope, partyId);
  const targets: ConversationTargets = { conversationIds: [], recordIds: [], phones: own, doubtful: 0, doubtfulIds: [], customerId: partyId };
  const doubt = (id: unknown): void => { targets.doubtful += 1; targets.doubtfulIds!.push(String(id)); };
  const tails = [...new Set([...own, ...shared].map((phone) => phone.slice(-8)))];

  if (tails.length > 0) {
    const conversations = rowsOf(await tx.execute(sql`
      SELECT c.id::text AS id, c.channel, i.external_id, i.phone FROM public.inbox_conversations AS c
        JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId}
         AND (${lastDigits(sql`i.external_id`)} IN ${inList(tails)} OR ${lastDigits(sql`COALESCE(i.phone, '')`)} IN ${inList(tails)})
       ORDER BY c.id FOR UPDATE OF c, i`));
    for (const row of conversations) {
      const phone = row.channel === 'web_chat' ? normalizeBrazilPhone(typeof row.phone === 'string' ? row.phone : null) : channelPhone(row.external_id, row.phone);
      if (phone === null || !(own.has(phone) || shared.has(phone))) continue;
      if (row.channel !== 'web_chat' && own.has(phone)) targets.conversationIds.push(String(row.id));
      else doubt(row.id);
    }
  }

  const records = rowsOf(await tx.execute(sql`
    SELECT w.id::text AS id, w.data ->> 'contactWaId' AS contact, w.data ->> 'provider' IN ('public_api', 'web_chat') AS declared,
           (w.resource = 'whatsapp' AND ${partyId} IN (COALESCE(w.data ->> 'customerId', ''), COALESCE(w.data ->> 'clientId', ''))) AS linked
      FROM public.workspace_records AS w
     WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.resource IN ('whatsapp', 'tasks')
       AND (${lastDigits(sql`COALESCE(w.data ->> 'contactWaId', '')`)} IN ${inList(tails)}
            OR (w.resource = 'whatsapp' AND ${partyId} IN (COALESCE(w.data ->> 'customerId', ''), COALESCE(w.data ->> 'clientId', ''))))
     ORDER BY w.id FOR UPDATE`));
  for (const row of records) {
    const phone = channelPhone(row.contact);
    // O número que veio no corpo de uma integração ou do chat do site é só declarado: não prova de quem é a conversa.
    if (row.linked === true || (phone !== null && own.has(phone) && row.declared !== true)) targets.recordIds.push(String(row.id));
    else if (phone !== null && (own.has(phone) || shared.has(phone))) doubt(row.id);
  }
  return targets;
}

/** Uma conversa só, pelo identificador da caixa de entrada ou da conversa da Sofia. Nada achado: alvo vazio. */
export async function conversationById(tx: DatabaseTransaction, scope: SubjectScope, conversationId: string): Promise<ConversationTargets> {
  const conversationIds = idsOf(await tx.execute(sql`
    SELECT id::text AS id FROM public.inbox_conversations
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id::text = ${conversationId} FOR UPDATE`));
  const recordIds = idsOf(await tx.execute(sql`
    SELECT id::text AS id FROM public.workspace_records
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND resource = 'whatsapp' AND id::text = ${conversationId} FOR UPDATE`));
  return { conversationIds, recordIds, phones: new Set(), doubtful: 0 };
}

/** As conversas em que está esta mensagem do canal. */
export async function conversationsOfMessage(tx: DatabaseTransaction, scope: SubjectScope, messageId: string): Promise<ConversationTargets> {
  const conversationIds = idsOf(await tx.execute(sql`
    SELECT DISTINCT conversation_id::text AS id FROM public.inbox_messages
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND provider_message_id = ${messageId}`));
  const recordIds = idsOf(await tx.execute(sql`
    SELECT id::text AS id FROM public.workspace_records
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND resource = 'whatsapp' AND data -> 'messages' @> ${JSON.stringify([{ id: messageId }])}::jsonb`));
  return { conversationIds, recordIds, phones: new Set(), doubtful: 0 };
}

/** De quem são estas conversas: os cadastros com o número de quem escreveu ou ligados à conversa (na dúvida, todos eles), inclusive os excluídos: o processo de quem saiu do cadastro continua valendo. */
export async function partiesOfConversations(tx: DatabaseTransaction, scope: SubjectScope, targets: ConversationTargets): Promise<string[]> {
  const contacts = rowsOf(await tx.execute(sql`
    SELECT i.external_id, i.phone, NULL AS customer, NULL AS client FROM public.inbox_conversations AS c
      JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id::text IN ${inList(targets.conversationIds)}
    UNION ALL
    SELECT w.data ->> 'contactWaId', NULL, w.data ->> 'customerId', w.data ->> 'clientId' FROM public.workspace_records AS w
     WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.id::text IN ${inList(targets.recordIds)}`));
  const phones = new Set(contacts.flatMap((row) => [channelPhone(row.external_id, row.phone), normalizeBrazilPhone(typeof row.phone === 'string' ? row.phone : null)]).filter((phone) => phone !== null));
  const linked = contacts.flatMap((row) => [row.customer, row.client]).filter((id): id is string => typeof id === 'string' && id !== '');
  const tails = [...new Set([...phones].map((phone) => phone.slice(-8)))];
  const parties = tails.length === 0 ? [] : rowsOf(await tx.execute(sql`
    SELECT DISTINCT p.id::text AS id FROM public.parties AS p LEFT JOIN public.party_contacts AS t ON t.tenant_id = p.tenant_id AND t.company_id = p.company_id AND t.party_id = p.id
     WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId}
       AND (${lastDigits(sql`COALESCE(p.phone, '')`)} IN ${inList(tails)} OR ${lastDigits(sql`COALESCE(p.mobile, '')`)} IN ${inList(tails)} OR ${lastDigits(sql`COALESCE(t.phone, '')`)} IN ${inList(tails)})`)).map((row) => String(row.id));
  return [...new Set([...linked, ...parties])];
}

export async function eraseConversations(
  tx: DatabaseTransaction,
  jobs: PrivacyEraseJobs,
  /** `requestId`: o pedido do titular que espera o fim; nulo no "esquecer" da Sofia. */
  input: { scope: SubjectScope; targets: ConversationTargets; actorId: string; requestId: string | null },
): Promise<ConversationEraseResult> {
  const { scope, targets } = input;
  const owned = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
  // As tabelas da Sofia guardam o inquilino como uuid e aceitam linha sem empresa: essa pode ser de outra empresa e fica como está.
  const sofiaOwned = sql`tenant_id::text = ${scope.tenantId} AND company_id::text = ${scope.companyId}`;
  const conversations = inList(targets.conversationIds);
  const inConversations = sql`conversation_id::text IN ${conversations}`;
  const messageIds = new Set<string>();

  // 1. Identificadores das mensagens (é por eles que a memória foi gravada) e arquivos que só existem nestas conversas.
  const messages = rowsOf(await tx.execute(sql`
    SELECT provider_message_id FROM public.inbox_messages WHERE ${owned} AND ${inConversations}`));
  for (const row of messages) if (typeof row.provider_message_id === 'string') messageIds.add(row.provider_message_id);
  const files = idsOf(await tx.execute(sql`
    SELECT DISTINCT m.media_asset_id::text AS id FROM public.inbox_messages AS m
     WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.media_asset_id IS NOT NULL AND m.conversation_id::text IN ${conversations}
       AND NOT EXISTS (SELECT 1 FROM public.inbox_messages AS o
                        WHERE o.tenant_id = m.tenant_id AND o.company_id = m.company_id AND o.media_asset_id = m.media_asset_id
                          AND o.conversation_id::text NOT IN ${conversations})`));
  const records = inList(targets.recordIds);
  const recordMessages = async (ids: SQL): Promise<string[]> => rowsOf(await tx.execute(sql`
    SELECT found.id FROM public.workspace_records AS w CROSS JOIN LATERAL (
      SELECT w.data ->> 'messageId' AS id
      UNION ALL
      SELECT message.value ->> 'id' FROM pg_catalog.jsonb_array_elements(
        CASE WHEN pg_catalog.jsonb_typeof(w.data -> 'messages') = 'array' THEN w.data -> 'messages' ELSE '[]'::jsonb END) AS message(value)) AS found
     WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.id::text IN ${ids} AND found.id IS NOT NULL
    UNION ALL
    SELECT provider_message_id FROM public.inbox_messages WHERE ${owned} AND conversation_id::text IN ${ids} AND provider_message_id IS NOT NULL`)).map((row) => String(row.id));
  for (const id of await recordMessages(records)) messageIds.add(id);
  const kept = new Set((await recordMessages(inList(targets.doubtfulIds ?? []))).filter((id) => !messageIds.has(id)));

  // 2. Registros da Sofia: pelo número da pessoa ou pela mensagem.
  const tails = inList([...new Set([...targets.phones].map((phone) => phone.slice(-8)))]);
  let withoutCompany = 0;
  // Sem trava aqui: as mudanças abaixo travam as linhas desta empresa, e a linha sem empresa, que não muda, não segura o pedido.
  const sofiaRows = async (table: SQL, contact: SQL): Promise<string[]> => rowsOf(await tx.execute(sql`
    SELECT id::text AS id, ${contact} AS contact, message_id, company_id IS NULL AS loose FROM ${table}
     WHERE tenant_id::text = ${scope.tenantId} AND (company_id IS NULL OR company_id::text = ${scope.companyId})
       AND (message_id IN ${inList([...messageIds])} OR ${lastDigits(sql`COALESCE(${contact}, '')`)} IN ${tails})`))
    .filter((row) => {
      if (kept.has(String(row.message_id))) return false;
      const phone = channelPhone(row.contact);
      if (!messageIds.has(String(row.message_id)) && !(phone !== null && targets.phones.has(phone))) return false;
      if (row.loose === true) withoutCompany += 1;
      return row.loose !== true;
    })
    .map((row) => { messageIds.add(String(row.message_id)); return String(row.id); });
  const logs = await sofiaRows(sql`public.sofia_conversation_log`, sql`contact_wa_id`);
  const queue = await sofiaRows(sql`public.sofia_human_queue`, sql`contact_wa_id`);
  const evaluations = await sofiaRows(sql`public.sofia_response_evaluations`, sql`contact_id`);
  await tx.execute(sql`UPDATE public.sofia_conversation_log SET contact_wa_id = 'anonimizado', message_id = 'anonimizado:' || id::text, raw_event_hash = NULL, updated_at = pg_catalog.now()
    WHERE ${sofiaOwned} AND id::text IN ${inList(logs)}`);
  await tx.execute(sql`UPDATE public.sofia_human_queue SET contact_wa_id = 'anonimizado', contact_name = NULL, message_id = 'anonimizado:' || id::text, message_text = NULL,
      status = CASE WHEN status IN ('pending', 'assigned') THEN 'dismissed' ELSE status END, updated_at = pg_catalog.now()
    WHERE ${sofiaOwned} AND id::text IN ${inList(queue)}`);
  await tx.execute(sql`UPDATE public.sofia_response_evaluations SET contact_id = NULL, note = NULL, message_id = 'anonimizado:' || id::text, updated_at = pg_catalog.now()
    WHERE ${sofiaOwned} AND id::text IN ${inList(evaluations)}`);

  // 3. Caixa de entrada: o envio que ainda não saiu é cancelado; mensagem, conversa e contato ficam sem conteúdo nem identificação.
  await tx.execute(sql`UPDATE public.inbox_channel_outbox
      SET status = CASE WHEN status = 'pending' AND dispatch_token IS NULL THEN 'dead_letter' ELSE status END,
          reason_code = CASE WHEN status = 'pending' AND dispatch_token IS NULL THEN 'CONVERSATION_ERASED' ELSE reason_code END,
          provider_message_id = CASE WHEN status IN ('completed', 'dead_letter') THEN NULL ELSE provider_message_id END, updated_at = pg_catalog.now()
    WHERE ${owned} AND message_id IN (SELECT id FROM public.inbox_messages WHERE ${owned} AND ${inConversations})`);
  await tx.execute(sql`DELETE FROM public.inbox_channel_delivery_events WHERE ${owned} AND provider_message_id IN ${inList([...messageIds])}`);
  const cleared = rowsOf(await tx.execute(sql`UPDATE public.inbox_messages
      SET body = ${ERASED_MESSAGE_BODY}, mentions = '[]'::jsonb, media_asset_id = NULL, kind = 'text', provider_message_id = NULL, idempotency_key = 'anonimizado:' || id::text,
          delivery_status = CASE WHEN delivery_status = 'queued' THEN 'failed' ELSE delivery_status END
    WHERE ${owned} AND ${inConversations} RETURNING id::text AS id`)).length;
  // O contato que ainda tem outra conversa viva (alvo de uma conversa só) continua identificado.
  await tx.execute(sql`UPDATE public.inbox_contacts AS i
      SET external_id = 'anonimizado:' || i.id::text, display_name = ${ERASED_CONTACT_NAME}, email = NULL, phone = NULL, updated_at = pg_catalog.now()
    WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
      AND EXISTS (SELECT 1 FROM public.inbox_conversations AS c WHERE c.tenant_id = i.tenant_id AND c.company_id = i.company_id AND c.contact_id = i.id AND c.id::text IN ${conversations})
      AND NOT EXISTS (SELECT 1 FROM public.inbox_conversations AS c WHERE c.tenant_id = i.tenant_id AND c.company_id = i.company_id AND c.contact_id = i.id AND c.id::text NOT IN ${conversations})`);
  await tx.execute(sql`UPDATE public.inbox_conversations
      SET customer_name = ${ERASED_CONTACT_NAME}, provider_conversation_id = NULL, status = 'resolved', resolved_at = COALESCE(resolved_at, pg_catalog.now()),
          unread_count = 0, version = version + 1, updated_at = pg_catalog.now()
    WHERE ${owned} AND id::text IN ${conversations}`);

  // 4. Conversas e tarefas da Sofia: removidas, só com o tipo; depois o nome sai do histórico de atividade.
  await tx.execute(sql`UPDATE public.workspace_records AS w
      SET data = COALESCE((SELECT pg_catalog.jsonb_object_agg(kept.key, kept.value) FROM pg_catalog.jsonb_each(w.data) AS kept(key, value)
                            WHERE kept.key IN ('recordType', 'type', 'channel', 'provider', 'createdAt')), '{}'::jsonb),
          deleted_at = COALESCE(w.deleted_at, pg_catalog.now()), updated_by = ${input.actorId}, updated_at = pg_catalog.now()
    WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.id::text IN ${records}`);
  if (targets.recordIds.length > 0) {
    await tx.execute(sql`SELECT dz23_private.privacy_purge_conversation_activity(${scope.tenantId}, ${scope.companyId}, ${`{${targets.recordIds.join(',')}}`}::uuid[])`);
  }

  // 5. Fora do banco: fica guardado o que falta, para depois do COMMIT.
  const jobId = await jobs.create(tx, { scope, requestId: input.requestId, messageIds: [...messageIds], ...(targets.customerId ? { customerId: targets.customerId } : {}), ...(targets.partyIds ? { partyIds: targets.partyIds } : {}), fileIds: files, actorId: input.actorId });

  return {
    conversations: targets.conversationIds.length, messages: cleared, records: targets.recordIds.length, files: files.length,
    doubtful: targets.doubtful + withoutCompany, memoryChecked: jobs.memoryEnabled(), jobId,
  };
}

/** O passo das conversas no pedido do titular; roda antes de o cadastro perder os telefones. */
export function partyConversationsEraser(jobs: PrivacyEraseJobs): LinkedPartyAnonymizer<unknown> {
  return async (transaction, { scope, partyId, actorId, requestId, audit }) => {
    const tx = transaction as DatabaseTransaction;
    const { jobId, ...result } = await eraseConversations(tx, jobs, { scope, targets: await conversationsOfParty(tx, scope, partyId), actorId, requestId });
    await audit({
      action: 'privacy.subject.conversations_erased', resource: 'privacy_requests', recordId: requestId,
      summary: `Conversas do titular limpas no banco: ${result.conversations} da caixa de entrada (${result.messages} mensagem(ns)), ${result.records} da Sofia; ${result.files} arquivo(s) a apagar; ${result.doubtful} em dúvida, sem mudança${result.memoryChecked ? '' : '; memória da Sofia desligada, não conferida'}`,
      after: { partyId, ...result }, scope,
    });
    return {
      resource: 'conversations', anonymized: result.conversations + result.records, doubtful: result.doubtful, ...(result.memoryChecked ? {} : { memoryUnchecked: true }),
      ...(jobId === null ? {} : { pendingErase: jobId }),
    };
  };
}
