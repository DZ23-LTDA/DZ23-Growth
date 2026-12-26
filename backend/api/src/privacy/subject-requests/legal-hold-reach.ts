import { sql } from 'drizzle-orm';

import { openLegalHoldsOf } from './subject-requests.repository.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { SubjectScope } from './subject-requests.types.js';

/*
 * R-SEG-19: quais pessoas uma conversa, um arquivo dela ou um item da memória alcança. É a ÚNICA resposta a essa pergunta: todo caminho que
 * apaga passa por `reachOf`. Forma nova de ligar uma conversa a uma pessoa entra aqui (e na matriz de tests/seg13-processo-matriz), nunca
 * em um caminho só.
 */

/** Uma conversa (ou só uma mensagem dela), com o que a liga a alguém. */
export interface ReachItem {
  id: string;
  /** Endereço de quem escreveu, no canal. */
  contact?: unknown;
  phone?: unknown;
  /** Cadastros ligados à conversa pela equipe. */
  customer?: unknown;
  client?: unknown;
  messageIds?: readonly string[];
}

const rowsOf = (result: unknown): Array<Record<string, unknown>> => (result as { rows?: Array<Record<string, unknown>> }).rows ?? [];
/** Lista de textos como um único parâmetro (os identificadores de mensagem vêm do provedor). */
export const inList = (values: readonly string[]): SQL => sql`(SELECT item.value FROM pg_catalog.jsonb_array_elements_text(${JSON.stringify(values)}::jsonb) AS item(value))`;
export const lastDigits = (column: SQL): SQL => sql`pg_catalog."right"(pg_catalog.regexp_replace(pg_catalog.split_part(${column}, '@', 1), '[^0-9]', '', 'g'), 8)`;

/** Os oito finais do número: valem com ou sem país, DDD e nono dígito. Endereço que não é número não entra. */
function tailOf(value: unknown): string | null {
  const text = typeof value === 'string' ? value.split('@')[0]!.trim() : '';
  const digits = /^\+?[\d\s().-]+$/u.test(text) ? text.replace(/\D/gu, '') : '';
  return digits.length >= 8 ? digits.slice(-8) : null;
}

const linkedOf = (row: { customer?: unknown; client?: unknown }): string[] => [row.customer, row.client].filter((id): id is string => typeof id === 'string' && id !== '').map((id) => id.toLowerCase());

/** As conversas e tarefas citadas, prontas para `reachOf`. */
export async function reachItems(tx: DatabaseTransaction, scope: SubjectScope, targets: { conversationIds: readonly string[]; recordIds: readonly string[] }): Promise<ReachItem[]> {
  if (targets.conversationIds.length + targets.recordIds.length === 0) return [];
  return rowsOf(await tx.execute(sql`
    SELECT c.id::text AS id, i.external_id AS contact, i.phone, NULL AS customer, NULL AS client,
           ARRAY(SELECT m.provider_message_id FROM public.inbox_messages AS m WHERE m.tenant_id = c.tenant_id AND m.company_id = c.company_id AND m.conversation_id = c.id AND m.provider_message_id IS NOT NULL) AS messages
      FROM public.inbox_conversations AS c JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id::text IN ${inList(targets.conversationIds)}
    UNION ALL
    SELECT w.id::text, w.data ->> 'contactWaId', NULL, w.data ->> 'customerId', w.data ->> 'clientId', ${messagesOfRecord}
      FROM public.workspace_records AS w WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.id::text IN ${inList(targets.recordIds)}`))
    .map((row) => ({ id: String(row.id), contact: row.contact, phone: row.phone, customer: row.customer, client: row.client, messageIds: row.messages as string[] }));
}

/** As mensagens de um registro `w` da Sofia: as da conversa e a que gerou a tarefa. */
const messagesOfRecord = sql`ARRAY(SELECT found.id FROM (
      SELECT w.data ->> 'messageId' AS id
      UNION SELECT message.value ->> 'id' FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(w.data -> 'messages') = 'array' THEN w.data -> 'messages' ELSE '[]'::jsonb END) AS message(value)
    ) AS found WHERE found.id IS NOT NULL)`;

/**
 * Para cada item, os cadastros que ele alcança (na dúvida, todos):
 *  - os ligados a ele ou a outra cópia da mesma conversa, que é a que tem uma mensagem em comum ou o mesmo número (a caixa de entrada e a
 *    conversa da Sofia guardam as mesmas mensagens, e só uma delas guarda o vínculo);
 *  - os que têm o número de quem escreveu, no cadastro ou num contato, inclusive os excluídos;
 *  - aqueles cujo processo aberto guarda o número, mesmo que o cadastro já tenha outro.
 */
export async function reachOf(tx: DatabaseTransaction, scope: SubjectScope, items: readonly ReachItem[]): Promise<Map<string, Set<string>>> {
  const messages = [...new Set(items.flatMap((item) => item.messageIds ?? []))];
  const copies = messages.length === 0 ? [] : rowsOf(await tx.execute(sql`
    SELECT m.provider_message_id AS message, i.external_id AS contact, i.phone, NULL AS customer, NULL AS client FROM public.inbox_messages AS m
      JOIN public.inbox_conversations AS c ON c.tenant_id = m.tenant_id AND c.company_id = m.company_id AND c.id = m.conversation_id
      JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.provider_message_id IN ${inList(messages)}
    UNION
    SELECT found.id, w.data ->> 'contactWaId', NULL, w.data ->> 'customerId', w.data ->> 'clientId' FROM public.workspace_records AS w
     CROSS JOIN LATERAL pg_catalog.unnest(${messagesOfRecord}) AS found(id)
     WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.resource IN ('whatsapp', 'tasks') AND found.id IN ${inList(messages)}`));
  const copiesOf = new Map<string, ReachItem[]>();
  for (const row of copies) copiesOf.set(String(row.message), [...(copiesOf.get(String(row.message)) ?? []), row as unknown as ReachItem]);

  const sources = items.map((item) => ({ id: item.id, all: [item, ...(item.messageIds ?? []).flatMap((message) => copiesOf.get(message) ?? [])] }));
  const tailsOf = (all: readonly ReachItem[]) => [...new Set(all.flatMap((item) => [tailOf(item.contact), tailOf(item.phone)]).filter((tail) => tail !== null))];
  const tails = [...new Set(sources.flatMap(({ all }) => tailsOf(all)))];
  const byTail = new Map<string, Set<string>>();
  if (tails.length > 0) {
    const owned = (alias: SQL) => sql`${alias}.tenant_id = ${scope.tenantId} AND ${alias}.company_id = ${scope.companyId}`;
    const rows = rowsOf(await tx.execute(sql`
      SELECT found.tail, found.party FROM (
        SELECT ${lastDigits(sql`COALESCE(v.phone, '')`)} AS tail, p.id::text AS party FROM public.parties AS p CROSS JOIN LATERAL (VALUES (p.phone), (p.mobile)) AS v(phone) WHERE ${owned(sql`p`)}
        UNION SELECT ${lastDigits(sql`COALESCE(t.phone, '')`)}, t.party_id::text FROM public.party_contacts AS t WHERE ${owned(sql`t`)}
        UNION SELECT ${lastDigits(sql`tel.value`)}, who.value FROM public.privacy_legal_hold_links AS tel
          JOIN public.privacy_legal_hold_links AS who ON who.tenant_id = tel.tenant_id AND who.company_id = tel.company_id AND who.hold_id = tel.hold_id AND who.kind = 'party' WHERE ${owned(sql`tel`)} AND tel.kind = 'phone'
        UNION SELECT ${lastDigits(sql`COALESCE(w.data ->> 'contactWaId', '')`)}, pg_catalog.lower(link.party) FROM public.workspace_records AS w
          CROSS JOIN LATERAL (VALUES (w.data ->> 'customerId'), (w.data ->> 'clientId')) AS link(party) WHERE ${owned(sql`w`)} AND w.resource IN ('whatsapp', 'tasks') AND link.party <> ''
      ) AS found WHERE found.tail IN ${inList(tails)}`));
    for (const row of rows) byTail.set(String(row.tail), (byTail.get(String(row.tail)) ?? new Set()).add(String(row.party)));
  }
  return new Map(sources.map(({ id, all }) => [id, new Set([...all.flatMap(linkedOf), ...tailsOf(all).flatMap((tail) => [...(byTail.get(tail) ?? [])])])]));
}

/**
 * As pessoas que estes itens alcançam, juntos, e se alguma tem processo aberto. Vale até o fim da transação: a lista é refeita já com as
 * travas, porque um processo registrado no meio pode trazer um número novo.
 */
export async function holdReached(tx: DatabaseTransaction, scope: SubjectScope, items: readonly ReachItem[]): Promise<{ people: string[]; held: boolean }> {
  const reached = async (): Promise<string[]> => [...new Set([...(await reachOf(tx, scope, items)).values()].flatMap((people) => [...people]))].sort();
  await lockPeopleForErase(tx, scope, await reached());
  const people = await reached();
  return { people, held: (await heldAmong(tx, scope, people)).size > 0 };
}

/** Quem registra processo na empresa espera esta transação acabar (o gatilho de privacy_legal_holds pede a mesma trava). */
export async function lockLegalHolds(tx: DatabaseTransaction, scope: SubjectScope): Promise<void> {
  await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${`dz23:legal_holds:${scope.tenantId}:${scope.companyId}`}, 0))`);
}

/** As pessoas e depois a empresa: a mesma ordem de quem registra o processo, para um não travar o outro. */
export async function lockPeopleForErase(tx: DatabaseTransaction, scope: SubjectScope, partyIds: readonly string[]): Promise<void> {
  if (partyIds.length > 0) {
    await tx.execute(sql`SELECT 1 FROM public.parties WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id::text IN ${inList(partyIds)} ORDER BY id FOR SHARE`);
  }
  await lockLegalHolds(tx, scope);
}

/** Quais destas pessoas têm processo aberto. Vale até o fim da transação se a trava já foi pedida. */
export async function heldAmong(tx: DatabaseTransaction, scope: SubjectScope, partyIds: Iterable<string>): Promise<Set<string>> {
  const held = new Set<string>();
  for (const partyId of new Set(partyIds)) if ((await openLegalHoldsOf(tx, scope, partyId)).length > 0) held.add(partyId);
  return held;
}
