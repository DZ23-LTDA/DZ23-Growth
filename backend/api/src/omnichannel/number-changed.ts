import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { channelPhones, comparePhones, isUnreadablePhone, readPhones } from '../../../shared/src/phone-numbers.js';
import { InboxError } from '../inbox/inbox.types.js';
import { inList, mayHavePhone, reachItems, reachOf } from '../privacy/subject-requests/legal-hold-reach.js';
import { NUMBER_CHANGED_ACTION, NUMBER_CHANGE_UNDONE_ACTION, archivedAddress, archivedAddressSql, archivedNumbers, changeIdOf, isArchivedAddress, previousOwnersSql } from './previous-owner.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { InboxScope } from '../inbox/index.js';
import type { NumberChange, NumberChangeSummary, NumberChangeUndone } from './omnichannel.repository.js';

type Row = Record<string, unknown>;
const rowsOf = (result: unknown): Row[] => (result as { rows?: Row[] }).rows ?? [];
const uuids = (ids: readonly string[]): SQL => sql`${`{${ids.join(',')}}`}::uuid[]`;

type SofiaTable = 'log' | 'fila' | 'avaliacao' | 'midia';
const SOFIA_TABLES: ReadonlyArray<readonly [SofiaTable, { table: SQL; column: SQL; status: boolean }]> = [
  ['log', { table: sql`public.sofia_conversation_log`, column: sql`contact_wa_id`, status: false }],
  ['fila', { table: sql`public.sofia_human_queue`, column: sql`contact_wa_id`, status: true }],
  ['avaliacao', { table: sql`public.sofia_response_evaluations`, column: sql`contact_id`, status: false }],
  ['midia', { table: sql`public.sofia_media_files`, column: sql`contact_wa_id`, status: false }],
];

const isComplete = (key: string): boolean => !isUnreadablePhone(key) && key.length > 9;
/** O número da conversa: o do endereço dela no canal. O telefone que veio junto só vale quando o endereço não diz o número com certeza. */
export function numbersOf(address: unknown, phone: unknown): string[] {
  const keys = channelPhones(address);
  return [...new Set(keys.length > 0 && keys.every(isComplete) ? keys : [...keys, ...readPhones(phone)])].filter(isComplete);
}

/** O telefone que fica no contato separado: começa pelo número que mudou de dono e mantém, depois da barra, o que estava escrito. */
export function archivedPhone(address: unknown, phone: string | null | undefined, numbers: readonly string[]): string {
  const number = numbersOf(address, phone).find((key) => numbers.includes(key)) ?? numbers[0]!;
  if (!phone) return `+${number}`;
  const written = readPhones(phone);
  return written.length === 1 && written[0] === number ? phone : `+${number} / ${phone}`;
}

export const numberRequired = (): InboxError => new InboxError('INBOX_NUMBER_REQUIRED', 'Esta conversa não é de um número de WhatsApp, então não há número que possa ter mudado de dono.', 409);
export const numberAlreadyChanged = (): InboxError => new InboxError('INBOX_NUMBER_CHANGED', 'O número desta conversa mudou de dono. Para falar com quem usa o número hoje, abra uma conversa nova.', 409);

export const undoUnavailable = (reason: string): InboxError => new InboxError('INBOX_NUMBER_UNDO_UNAVAILABLE', reason, 409);
export const UNDO_EXPIRED = 'Não dá mais para desfazer: o prazo é de 30 dias depois da troca.';
export const UNDO_NOT_CHANGED = 'O número desta conversa não mudou de dono, ou a troca já foi desfeita.';
const UNDO_CONTENT_GONE = 'Não dá para desfazer: parte destas conversas foi apagada, ou a troca é de antes de existir esta opção.';
export const UNDO_CHANGED_AGAIN = 'Não dá para desfazer: depois desta, o número mudou de dono outra vez. Desfaça primeiro a troca mais nova.';
export const UNDO_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;
/** Por quantos dias a troca aparece no sino de quem aprova. */
const NOTICE_DAYS = 7;

/** O que é preciso para desfazer; some com a troca desfeita, com o prazo ou com o apagamento de qualquer destas linhas. */
interface Restore {
  numbers: string[];
  contacts: Array<{ id: string; address: string; phone: string | null }>;
  conversations: Array<{ id: string; address: string | null; status: string; resolvedAt: string | null }>;
  /** Etiquetas `wa:` que saíram de cada registro; o endereço dele está em `previousContactWaId`. */
  records: Array<{ id: string; tags: unknown[] }>;
  sofia: Array<{ table: SofiaTable; id: string; contact: string; status: string | null }>;
}

/**
 * A equipe disse que o número desta conversa mudou de dono. Nada é apagado: as conversas, as tarefas e os registros da Sofia desse número saem
 * dele e ficam só como histórico. A próxima mensagem do número abre contato e conversa novos, sem nada do dono anterior, e o que estava na
 * fila para ele não sai mais. Vale para o atendimento e para a Sofia: para guarda e processo, o número antigo continua achando a conversa
 * (legal-hold-reach.ts). `inbox_number_changes` guarda o que é preciso para desfazer em 30 dias.
 */
export async function archiveNumber(tx: DatabaseTransaction, scope: InboxScope, input: { conversationId: string; actorId: string; now: Date }): Promise<NumberChange> {
  const own = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
  const [current] = rowsOf(await tx.execute(sql`
    SELECT c.channel, i.external_id AS contact, i.phone FROM public.inbox_conversations AS c
      JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${input.conversationId}::uuid FOR UPDATE OF c, i`));
  if (isArchivedAddress(current?.contact)) throw numberAlreadyChanged();
  const numbers = current === undefined || current.channel === 'web_chat' ? [] : numbersOf(current.contact, current.phone);
  if (numbers.length === 0) throw numberRequired();
  const isTheNumber = (address: unknown, phone?: unknown): boolean => comparePhones(numbersOf(address, phone), numbers) === 'same';

  const contacts = rowsOf(await tx.execute(sql`
    SELECT id::text AS id, external_id AS contact, phone FROM public.inbox_contacts
     WHERE ${own} AND channel <> 'web_chat' AND NOT ${archivedAddressSql(sql`external_id`)} AND (${mayHavePhone(sql`external_id`, numbers)} OR ${mayHavePhone(sql`phone`, numbers)}) ORDER BY id FOR UPDATE`))
    .filter((row) => isTheNumber(row.contact, row.phone));
  const contactIds = contacts.map((row) => String(row.id));
  const conversations = rowsOf(await tx.execute(sql`SELECT id::text AS id, provider_conversation_id AS address, status, resolved_at, created_at FROM public.inbox_conversations WHERE ${own} AND contact_id = ANY (${uuids(contactIds)}) ORDER BY id FOR UPDATE`));
  const conversationIds = conversations.map((row) => String(row.id));
  // Conversa da equipe com a Sofia e integração: o número foi digitado, não é prova.
  const records = rowsOf(await tx.execute(sql`
    SELECT id::text AS id, data ->> 'contactWaId' AS contact, data -> 'tags' AS tags FROM public.workspace_records
     WHERE ${own} AND resource IN ('whatsapp', 'tasks') AND COALESCE(data ->> 'provider' NOT IN ('public_api', 'web_chat'), true) AND ${mayHavePhone(sql`data ->> 'contactWaId'`, numbers)} ORDER BY id FOR UPDATE`))
    .filter((row) => isTheNumber(row.contact));
  const recordIds = records.map((row) => String(row.id));

  // De quem era tem de ser lido antes de o número sair daqui.
  const reached = await reachOf(tx, scope, await reachItems(tx, scope, { conversationIds, recordIds }));
  const partyIds = [...new Set([...reached.values()].flatMap((people) => [...people]))].sort();
  const changeId = randomUUID();
  const address = (id: SQL): SQL => sql`${archivedAddress(changeId, '')}::text || ${id}::text`;

  const phones = JSON.stringify(Object.fromEntries(contacts.map((row) => [String(row.id), archivedPhone(row.contact, row.phone as string | null, numbers)])));
  await tx.execute(sql`UPDATE public.inbox_contacts SET external_id = ${address(sql`id`)}, phone = ${phones}::jsonb ->> id::text, updated_at = ${input.now} WHERE ${own} AND id = ANY (${uuids(contactIds)})`);
  await tx.execute(sql`UPDATE public.inbox_conversations SET provider_conversation_id = ${address(sql`id`)}, status = 'resolved', resolved_at = COALESCE(resolved_at, ${input.now}), version = version + 1, updated_at = ${input.now}
    WHERE ${own} AND id = ANY (${uuids(conversationIds)})`);
  const unsent = rowsOf(await tx.execute(sql`UPDATE public.inbox_channel_outbox AS o SET status = 'dead_letter', reason_code = 'INBOX_NUMBER_CHANGED', completed_at = ${input.now}, updated_at = ${input.now}
     FROM public.inbox_messages AS m WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.effect = 'outbound_send' AND o.status = 'pending'
      AND m.tenant_id = o.tenant_id AND m.company_id = o.company_id AND m.id = o.message_id AND m.conversation_id = ANY (${uuids(conversationIds)}) RETURNING m.id::text AS id`)).map((row) => String(row.id));
  await tx.execute(sql`UPDATE public.inbox_messages SET delivery_status = 'failed' WHERE ${own} AND id = ANY (${uuids(unsent)})`);
  await tx.execute(sql`UPDATE public.workspace_records SET updated_by = ${input.actorId}, updated_at = ${input.now},
      data = data || pg_catalog.jsonb_build_object('contactWaId', ${address(sql`id`)}, 'previousContactWaId', data -> 'contactWaId',
        'tags', COALESCE((SELECT pg_catalog.jsonb_agg(tag.value) FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(data -> 'tags') = 'array' THEN data -> 'tags' ELSE '[]'::jsonb END) AS tag(value)
          WHERE tag.value #>> '{}' NOT LIKE 'wa:%'), '[]'::jsonb))
    WHERE ${own} AND id = ANY (${uuids(recordIds)})`);
  const sofia = await archiveSofiaRows(tx, scope, numbers, isTheNumber, address);
  const restore: Restore = {
    numbers, sofia,
    contacts: contacts.map((row) => ({ id: String(row.id), address: String(row.contact), phone: row.phone as string | null })),
    conversations: conversations.map((row) => ({ id: String(row.id), address: row.address as string | null, status: String(row.status), resolvedAt: row.resolved_at === null ? null : new Date(row.resolved_at as string | Date).toISOString() })),
    records: records.map((row) => ({ id: String(row.id), tags: Array.isArray(row.tags) ? row.tags.filter((tag) => typeof tag === 'string' && tag.startsWith('wa:')) : [] })),
  };
  const periodFrom = new Date(Math.min(...conversations.map((row) => new Date(row.created_at as string | Date).getTime()), input.now.getTime()));
  await tx.execute(sql`INSERT INTO public.inbox_number_changes (id, tenant_id, company_id, conversation_id, changed_by, changed_at, period_from, undo_until, conversations, row_ids, restore)
    VALUES (${changeId}, ${scope.tenantId}, ${scope.companyId}, ${input.conversationId}, ${input.actorId}, ${input.now}, ${periodFrom}, ${new Date(input.now.getTime() + UNDO_DAYS * DAY_MS)}, ${conversationIds.length},
      ${uuids([...contactIds, ...conversationIds, ...recordIds, ...sofia.map((row) => row.id)])}, ${JSON.stringify(restore)}::jsonb)`);
  await tx.execute(sql`INSERT INTO public.inbox_audit_events (id, tenant_id, company_id, conversation_id, actor_id, action, metadata, created_at)
    VALUES (${randomUUID()}, ${scope.tenantId}, ${scope.companyId}, ${input.conversationId}, ${input.actorId}, ${NUMBER_CHANGED_ACTION},
      ${JSON.stringify({ changeId, partyIds, conversations: conversationIds.length, records: recordIds.length, unsent: unsent.length })}::jsonb, ${input.now})`);
  return { conversations: conversationIds.length, unsentMessages: unsent.length, partiesWithNumber: await partiesWith(tx, scope, partyIds, numbers), undoUntil: new Date(input.now.getTime() + UNDO_DAYS * DAY_MS).toISOString() };
}

/** O que a Sofia registrou deste número (mensagens, fila humana e avaliações). A fila de quem não usa mais o número não espera resposta. */
async function archiveSofiaRows(tx: DatabaseTransaction, scope: InboxScope, numbers: readonly string[], isTheNumber: (address: unknown) => boolean, address: (id: SQL) => SQL): Promise<Restore['sofia']> {
  const own = sql`tenant_id::text = ${scope.tenantId} AND company_id::text = ${scope.companyId}`;
  const archived: Restore['sofia'] = [];
  for (const [name, { table, column, status }] of SOFIA_TABLES) {
    const found = rowsOf(await tx.execute(sql`SELECT id::text AS id, ${column} AS contact, ${status ? sql`status` : sql`NULL::text AS status`} FROM ${table} WHERE ${own} AND ${mayHavePhone(column, numbers)} ORDER BY id FOR UPDATE`))
      .filter((row) => isTheNumber(row.contact));
    if (found.length === 0) continue;
    archived.push(...found.map((row) => ({ table: name, id: String(row.id), contact: String(row.contact), status: row.status as string | null })));
    await tx.execute(sql`UPDATE ${table} SET ${column} = ${address(sql`id`)}${status ? sql`, status = CASE WHEN status IN ('pending', 'assigned') THEN 'dismissed' ELSE status END` : sql``} WHERE ${own} AND id = ANY (${uuids(found.map((row) => String(row.id)))})`);
  }
  return archived;
}

/**
 * Desfaz a troca desta conversa: o que saiu do número volta para ele, com a situação de antes. Se já chegou mensagem nova pelo número, ela fica, e as
 * conversas antigas passam para o mesmo contato. Mensagem cancelada na troca não volta para a fila. Recusa depois de 30 dias, quando parte do
 * histórico já foi apagada e quando o número mudou de dono outra vez.
 */
export async function undoNumberChange(tx: DatabaseTransaction, scope: InboxScope, input: { conversationId: string; actorId: string; now: Date }): Promise<NumberChangeUndone> {
  const own = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
  const [current] = rowsOf(await tx.execute(sql`
    SELECT i.external_id AS contact FROM public.inbox_conversations AS c
      JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${input.conversationId}::uuid`));
  const changeId = changeIdOf(current?.contact);
  if (changeId === undefined) throw undoUnavailable(UNDO_NOT_CHANGED);
  const [change] = rowsOf(await tx.execute(sql`SELECT restore, undone_at, undo_until, changed_at FROM public.inbox_number_changes WHERE ${own} AND id = ${changeId}::uuid FOR UPDATE`));
  if (change?.undone_at) throw undoUnavailable(UNDO_NOT_CHANGED);
  if (change && new Date(change.undo_until as string | Date) < input.now) throw undoUnavailable(UNDO_EXPIRED);
  if (!change?.restore) throw undoUnavailable(UNDO_CONTENT_GONE);
  const restore = change.restore as Restore;
  const archived = sql`LIKE ${archivedAddress(changeId, '%')}`;
  const later = rowsOf(await tx.execute(sql`
    SELECT i.phone FROM public.inbox_contacts AS i JOIN public.inbox_number_changes AS n ON n.tenant_id = i.tenant_id AND n.company_id = i.company_id AND n.id::text = pg_catalog.split_part(i.external_id, ':', 2)
     WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND ${archivedAddressSql(sql`i.external_id`)} AND n.changed_at > ${change.changed_at as Date | string} AND n.id <> ${changeId}::uuid AND ${mayHavePhone(sql`i.phone`, restore.numbers)}`));
  if (later.some((row) => comparePhones(archivedNumbers(row.phone), restore.numbers) === 'same')) throw undoUnavailable(UNDO_CHANGED_AGAIN);

  for (const contact of restore.contacts) {
    // Quem escreveu pelo número depois da troca já tem contato: ele fica, porque pode estar recebendo mensagem agora.
    const [active] = rowsOf(await tx.execute(sql`SELECT n.id::text AS id FROM public.inbox_contacts AS n JOIN public.inbox_contacts AS o ON o.tenant_id = n.tenant_id AND o.company_id = n.company_id AND o.channel = n.channel
      WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND o.id = ${contact.id}::uuid AND n.external_id = ${contact.address} FOR UPDATE OF n`));
    if (active) {
      await tx.execute(sql`UPDATE public.inbox_conversations SET contact_id = ${active.id}::uuid WHERE ${own} AND contact_id = ${contact.id}::uuid`);
      await tx.execute(sql`UPDATE public.inbox_contacts AS n SET display_name = o.display_name, email = COALESCE(n.email, o.email), phone = COALESCE(${contact.phone}, n.phone), updated_at = ${input.now} FROM public.inbox_contacts AS o
        WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND n.id = ${active.id}::uuid AND o.id = ${contact.id}::uuid AND o.tenant_id = n.tenant_id AND o.company_id = n.company_id`);
      await tx.execute(sql`DELETE FROM public.inbox_contacts WHERE ${own} AND id = ${contact.id}::uuid AND external_id ${archived}`);
    } else {
      await tx.execute(sql`UPDATE public.inbox_contacts SET external_id = ${contact.address}, phone = ${contact.phone}, updated_at = ${input.now} WHERE ${own} AND id = ${contact.id}::uuid AND external_id ${archived}`);
    }
  }
  for (const conversation of restore.conversations) {
    // Com uma conversa nova no mesmo número, a antiga continua encerrada e sem endereço próprio.
    await tx.execute(sql`WITH taken AS (SELECT EXISTS (SELECT 1 FROM public.inbox_conversations AS n JOIN public.inbox_conversations AS o ON o.tenant_id = n.tenant_id AND o.company_id = n.company_id AND o.channel = n.channel
          WHERE o.id = ${conversation.id}::uuid AND n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND n.provider_conversation_id = ${conversation.address}) AS yes)
      UPDATE public.inbox_conversations SET provider_conversation_id = CASE WHEN taken.yes THEN NULL ELSE ${conversation.address} END, status = CASE WHEN taken.yes THEN status ELSE ${conversation.status} END,
          resolved_at = CASE WHEN taken.yes THEN resolved_at ELSE ${conversation.resolvedAt}::timestamptz END, version = version + 1, updated_at = ${input.now}
        FROM taken WHERE ${own} AND id = ${conversation.id}::uuid AND provider_conversation_id ${archived}`);
  }
  await tx.execute(sql`UPDATE public.workspace_records AS w SET updated_by = ${input.actorId}, updated_at = ${input.now},
      data = (w.data - 'previousContactWaId') || pg_catalog.jsonb_build_object('contactWaId', w.data -> 'previousContactWaId',
        'tags', (CASE WHEN pg_catalog.jsonb_typeof(w.data -> 'tags') = 'array' THEN w.data -> 'tags' ELSE '[]'::jsonb END) || old.tags)
    FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(restore.records)}::jsonb) AS old(id uuid, tags jsonb)
    WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.id = old.id AND w.data ->> 'contactWaId' ${archived}`);
  for (const [name, { table, column, status }] of SOFIA_TABLES) {
    const rows = restore.sofia.filter((row) => row.table === name);
    if (rows.length === 0) continue;
    await tx.execute(sql`UPDATE ${table} AS s SET ${column} = old.contact${status ? sql`, status = CASE WHEN s.status = 'dismissed' THEN old.status ELSE s.status END` : sql``}
      FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS old(id uuid, contact text, status text)
      WHERE s.tenant_id::text = ${scope.tenantId} AND s.company_id::text = ${scope.companyId} AND s.id = old.id AND s.${column} ${archived}`);
  }
  await tx.execute(sql`UPDATE public.inbox_number_changes SET undone_at = ${input.now}, undone_by = ${input.actorId}, restore = NULL WHERE ${own} AND id = ${changeId}::uuid`);
  await tx.execute(sql`INSERT INTO public.inbox_audit_events (id, tenant_id, company_id, conversation_id, actor_id, action, metadata, created_at)
    VALUES (${randomUUID()}, ${scope.tenantId}, ${scope.companyId}, ${input.conversationId}, ${input.actorId}, ${NUMBER_CHANGE_UNDONE_ACTION},
      ${JSON.stringify({ changeId, conversations: restore.conversations.length, records: restore.records.length })}::jsonb, ${input.now})`);
  return { conversations: restore.conversations.length };
}

/** As trocas dos últimos 30 dias, sem o número; `recent` conta as que ainda aparecem no sino. */
export async function listNumberChanges(tx: DatabaseTransaction, scope: InboxScope, now: Date): Promise<{ recent: number; items: NumberChangeSummary[] }> {
  const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
  const items = rowsOf(await tx.execute(sql`
    SELECT id::text AS id, conversation_id::text AS conversation, changed_by, changed_at, period_from, undo_until, conversations, restore IS NOT NULL AS can_undo FROM public.inbox_number_changes
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND undone_at IS NULL AND undo_until >= ${now} ORDER BY changed_at DESC, id LIMIT 200`))
    .map((row) => ({ id: String(row.id), conversationId: String(row.conversation), changedBy: String(row.changed_by), changedAt: iso(row.changed_at), periodFrom: iso(row.period_from), undoUntil: iso(row.undo_until), conversations: Number(row.conversations), canUndo: row.can_undo === true }));
  return { recent: items.filter((item) => now.getTime() - Date.parse(item.changedAt) <= NOTICE_DAYS * DAY_MS).length, items };
}

/** Destes cadastros, os que ainda têm o número: a equipe precisa tirá-lo de lá, ou os avisos do sistema continuam indo para ele. */
async function partiesWith(tx: DatabaseTransaction, scope: InboxScope, partyIds: readonly string[], numbers: readonly string[]): Promise<Array<{ id: string; name: string }>> {
  if (partyIds.length === 0) return [];
  return rowsOf(await tx.execute(sql`
    SELECT p.id::text AS id, p.name, p.phone, p.mobile, ARRAY(SELECT t.phone FROM public.party_contacts AS t WHERE t.tenant_id = p.tenant_id AND t.company_id = p.company_id AND t.party_id = p.id AND t.deleted_at IS NULL AND t.phone IS NOT NULL) AS others
      FROM public.parties AS p WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.deleted_at IS NULL AND p.anonymized_at IS NULL AND p.id::text IN ${inList(partyIds)} ORDER BY p.name, p.id`))
    .filter((row) => comparePhones([row.phone, row.mobile, ...(row.others as unknown[])].flatMap(readPhones), numbers) !== 'no')
    .map((row) => ({ id: String(row.id), name: String(row.name) }));
}

/** Os cadastros que já tiveram este número e não têm mais: não identificam quem escreve por ele hoje, mesmo que o cadastro ainda o traga. */
export async function formerOwnersOf(database: DatabaseService, scope: InboxScope, contactId: string): Promise<readonly string[]> {
  const numbers = numbersOf(contactId.startsWith('+') || contactId.includes('@') ? contactId : `+${contactId}`, null);
  if (numbers.length === 0) return [];
  return database.withTenantScope(scope, async (tx) => rowsOf(await tx.execute(sql`
    SELECT phone, ${previousOwnersSql(scope, sql`external_id`)} AS owners FROM public.inbox_contacts
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND ${archivedAddressSql(sql`external_id`)} AND ${mayHavePhone(sql`phone`, numbers)}`))
    .filter((row) => comparePhones(archivedNumbers(row.phone), numbers) === 'same').flatMap((row) => row.owners as string[]));
}
