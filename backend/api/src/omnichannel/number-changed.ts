import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { channelPhones, comparePhones, isUnreadablePhone, readPhones } from '../../../shared/src/phone-numbers.js';
import { InboxError } from '../inbox/inbox.types.js';
import { inList, mayHavePhone, reachItems, reachOf } from '../privacy/subject-requests/legal-hold-reach.js';
import { NUMBER_CHANGED_ACTION, archivedAddress, archivedAddressSql, isArchivedAddress, previousOwnersSql } from './previous-owner.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { InboxScope } from '../inbox/index.js';
import type { NumberChange } from './omnichannel.repository.js';

type Row = Record<string, unknown>;
const rowsOf = (result: unknown): Row[] => (result as { rows?: Row[] }).rows ?? [];
const uuids = (ids: readonly string[]): SQL => sql`${`{${ids.join(',')}}`}::uuid[]`;

/** Os números que o canal provou deste contato: o endereço dele ou o telefone que veio junto. */
export const numbersOf = (address: unknown, phone: unknown): string[] => [...new Set([...channelPhones(address), ...readPhones(phone)])]
  .filter((key) => !isUnreadablePhone(key) && key.length > 9);

export const numberRequired = (): InboxError => new InboxError('INBOX_NUMBER_REQUIRED', 'Esta conversa não é de um número de WhatsApp, então não há número que possa ter mudado de dono.', 409);
export const numberAlreadyChanged = (): InboxError => new InboxError('INBOX_NUMBER_CHANGED', 'O número desta conversa mudou de dono. Para falar com quem usa o número hoje, abra uma conversa nova.', 409);

/**
 * A equipe disse que o número desta conversa mudou de dono. Nada é apagado: as conversas, as tarefas e os registros da Sofia desse número saem
 * dele e ficam só como histórico. A próxima mensagem do número abre contato e conversa novos, sem nada do dono anterior, e o que estava na
 * fila para ele não sai mais.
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
  const conversationIds = rowsOf(await tx.execute(sql`SELECT id::text AS id FROM public.inbox_conversations WHERE ${own} AND contact_id = ANY (${uuids(contactIds)}) ORDER BY id FOR UPDATE`)).map((row) => String(row.id));
  // Conversa da equipe com a Sofia e integração: o número foi digitado, não é prova.
  const recordIds = rowsOf(await tx.execute(sql`
    SELECT id::text AS id, data ->> 'contactWaId' AS contact FROM public.workspace_records
     WHERE ${own} AND resource IN ('whatsapp', 'tasks') AND COALESCE(data ->> 'provider' NOT IN ('public_api', 'web_chat'), true) AND ${mayHavePhone(sql`data ->> 'contactWaId'`, numbers)} ORDER BY id FOR UPDATE`))
    .filter((row) => isTheNumber(row.contact)).map((row) => String(row.id));

  // De quem era tem de ser lido antes de o número sair daqui.
  const reached = await reachOf(tx, scope, await reachItems(tx, scope, { conversationIds, recordIds }));
  const partyIds = [...new Set([...reached.values()].flatMap((people) => [...people]))].sort();
  const changeId = randomUUID();
  const address = (id: SQL): SQL => sql`${archivedAddress(changeId, '')}::text || ${id}::text`;

  await tx.execute(sql`UPDATE public.inbox_contacts SET external_id = ${address(sql`id`)}, phone = COALESCE(phone, ${`+${numbers[0]!}`}), updated_at = ${input.now} WHERE ${own} AND id = ANY (${uuids(contactIds)})`);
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
  await archiveSofiaRows(tx, scope, numbers, isTheNumber, address);
  await tx.execute(sql`INSERT INTO public.inbox_audit_events (id, tenant_id, company_id, conversation_id, actor_id, action, metadata, created_at)
    VALUES (${randomUUID()}, ${scope.tenantId}, ${scope.companyId}, ${input.conversationId}, ${input.actorId}, ${NUMBER_CHANGED_ACTION},
      ${JSON.stringify({ changeId, partyIds, conversations: conversationIds.length, records: recordIds.length, unsent: unsent.length })}::jsonb, ${input.now})`);
  return { conversations: conversationIds.length, unsentMessages: unsent.length, partiesWithNumber: await partiesWith(tx, scope, partyIds, numbers) };
}

/** O que a Sofia registrou deste número (mensagens, fila humana e avaliações). A fila de quem não usa mais o número não espera resposta. */
async function archiveSofiaRows(tx: DatabaseTransaction, scope: InboxScope, numbers: readonly string[], isTheNumber: (address: unknown) => boolean, address: (id: SQL) => SQL): Promise<void> {
  const own = sql`tenant_id::text = ${scope.tenantId} AND company_id::text = ${scope.companyId}`;
  for (const [table, column, extra] of [
    [sql`public.sofia_conversation_log`, sql`contact_wa_id`, sql``],
    [sql`public.sofia_human_queue`, sql`contact_wa_id`, sql`, status = CASE WHEN status IN ('pending', 'assigned') THEN 'dismissed' ELSE status END`],
    [sql`public.sofia_response_evaluations`, sql`contact_id`, sql``],
  ] as const) {
    const ids = rowsOf(await tx.execute(sql`SELECT id::text AS id, ${column} AS contact FROM ${table} WHERE ${own} AND ${mayHavePhone(column, numbers)} ORDER BY id FOR UPDATE`))
      .filter((row) => isTheNumber(row.contact)).map((row) => String(row.id));
    if (ids.length > 0) await tx.execute(sql`UPDATE ${table} SET ${column} = ${address(sql`id`)}${extra} WHERE ${own} AND id = ANY (${uuids(ids)})`);
  }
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
    .filter((row) => comparePhones(readPhones(row.phone), numbers) === 'same').flatMap((row) => row.owners as string[]));
}
