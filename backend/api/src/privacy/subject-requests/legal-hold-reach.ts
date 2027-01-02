import { sql } from 'drizzle-orm';

import { channelPhones, comparePhones, isUnreadablePhone, phoneTail, readPhones } from '../../../../shared/src/phone-numbers.js';
import { readEmails } from '../../../../shared/src/email-addresses.js';
import { archivedNumbers, isArchivedAddress, previousOwnersSql } from '../../omnichannel/previous-owner.js';
import { openLegalHoldsOf } from './subject-requests.repository.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction, HoldLock } from '../../database/index.js';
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
  /** E-mail que a pessoa informou na conversa; no endereço do canal também pode vir um. */
  email?: unknown;
  /** Cadastros ligados à conversa pela equipe. */
  customer?: unknown;
  client?: unknown;
  /** Número que mudou de dono: os cadastros de quem era a conversa. O telefone guardado nela só liga a quem tem processo com ele (R-SEG-26). */
  owners?: readonly string[];
  messageIds?: readonly string[];
}

const rowsOf = (result: unknown): Array<Record<string, unknown>> => (result as { rows?: Array<Record<string, unknown>> }).rows ?? [];
/** Lista de textos como um único parâmetro (os identificadores de mensagem vêm do provedor); o banco sabe o tamanho dela ao planejar. */
export const inList = (values: readonly string[]): SQL => sql`(SELECT pg_catalog.unnest(${`{${values.map((value) => `"${value.replace(/["\\]/gu, '\\$&')}"`).join(',')}}`}::text[]))`;

/** Os dígitos de uma coluna de telefone (o endereço do canal só até o "@"), para separar candidatos no banco; quem decide é `comparePhones`. */
const digitsIn = (column: SQL): SQL => sql`pg_catalog.regexp_replace(pg_catalog.normalize(pg_catalog.split_part(COALESCE(${column}, ''), '@', 1), 'NFKC'), '[^0-9]', '', 'g')`;
/** A coluna pode ter um destes números? Nunca deixa um candidato de fora. */
export function mayHavePhone(column: SQL, keys: Iterable<string>): SQL {
  const all = [...keys];
  const tails = [...new Set(all.map(phoneTail).filter((tail) => tail !== null))];
  const unreadable = all.filter((key) => isUnreadablePhone(key) && phoneTail(key) !== null);
  if (tails.length === 0) return sql`false`;
  const digits = digitsIn(column);
  const ends = sql`pg_catalog."right"(pg_catalog.regexp_replace(pg_catalog.split_part(pg_catalog.split_part(COALESCE(${column}, ''), '@', 1), ':', 1), '[^0-9]', '', 'g'), 8)`;
  return sql`(EXISTS (SELECT 1 FROM pg_catalog.unnest(${`{${tails.join(',')}}`}::text[]) AS tail(value) WHERE pg_catalog.strpos(${digits}, tail.value) > 0)${unreadable.length === 0 ? sql``
    : sql` OR (pg_catalog.length(${ends}) = 8 AND EXISTS (SELECT 1 FROM pg_catalog.unnest(${`{${unreadable.map((key) => key.slice(1)).join(',')}}`}::text[]) AS typed(value) WHERE pg_catalog.strpos(typed.value, ${ends}) > 0))`})`;
}

/** Os e-mails escritos nestes textos, sempre do mesmo jeito. */
export const emailsIn = (values: readonly unknown[]): string[] => [...new Set(values.flatMap(readEmails))].sort();
/** O apelido depois do "+", até o "@"; os separadores são os de `readEmails`. */
const ALIAS = '[+][^][[:space:]@,;<>()"\'|/\\\\:]*@';
/** A coluna pode ter um destes e-mails, com apelido ou ao lado de outro? Nunca deixa um candidato de fora: quem decide é `emailsIn`. */
export const hasEmail = (column: SQL, emails: readonly string[]): SQL => (emails.length === 0 ? sql`false`
  // O apelido só é tirado de quem tem um "+": a troca é a parte cara quando a empresa tem muitos cadastros.
  : sql`EXISTS (SELECT 1 FROM ${inList(emails)} AS mail(value) WHERE pg_catalog.strpos(pg_catalog.lower(pg_catalog.normalize(${column}, 'NFKC')), mail.value) > 0
      OR (pg_catalog.strpos(pg_catalog.normalize(${column}, 'NFKC'), '+') > 0
        AND pg_catalog.strpos(pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.normalize(${column}, 'NFKC')), ${ALIAS}, '@', 'g'), mail.value) > 0))`);
const linkedOf = (row: { customer?: unknown; client?: unknown; owners?: readonly string[] }): string[] => [row.customer, row.client, ...(row.owners ?? [])].filter((id): id is string => typeof id === 'string' && id !== '').map((id) => id.toLowerCase());

/** As conversas e tarefas citadas, prontas para `reachOf`. */
export async function reachItems(tx: DatabaseTransaction, scope: SubjectScope, targets: { conversationIds: readonly string[]; recordIds: readonly string[] }): Promise<ReachItem[]> {
  if (targets.conversationIds.length + targets.recordIds.length === 0) return [];
  return rowsOf(await tx.execute(sql`
    SELECT c.id::text AS id, i.external_id AS contact, i.phone, i.email, NULL AS customer, NULL AS client, ${previousOwnersSql(scope, sql`i.external_id`)} AS owners,
           ARRAY(SELECT m.provider_message_id FROM public.inbox_messages AS m WHERE m.tenant_id = c.tenant_id AND m.company_id = c.company_id AND m.conversation_id = c.id AND m.provider_message_id IS NOT NULL) AS messages
      FROM public.inbox_conversations AS c LEFT JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id::text IN ${inList(targets.conversationIds)}
    UNION ALL
    SELECT w.id::text, w.data ->> 'contactWaId', w.data ->> 'previousContactWaId', NULL, w.data ->> 'customerId', w.data ->> 'clientId', ${previousOwnersSql(scope, sql`(w.data ->> 'contactWaId')`)}, ${messagesOfRecord}
      FROM public.workspace_records AS w WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.id::text IN ${inList(targets.recordIds)}`))
    .map((row) => ({ id: String(row.id), contact: row.contact, phone: row.phone, email: row.email, customer: row.customer, client: row.client, owners: row.owners as string[], messageIds: row.messages as string[] }));
}

/** As mensagens de um registro `w` da Sofia: as da conversa e a que gerou a tarefa. */
export const messagesOfRecord = sql`ARRAY(SELECT found.id FROM (
      SELECT w.data ->> 'messageId' AS id
      UNION SELECT message.value ->> 'id' FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(w.data -> 'messages') = 'array' THEN w.data -> 'messages' ELSE '[]'::jsonb END) AS message(value)
    ) AS found WHERE found.id IS NOT NULL)`;

/**
 * Para cada item, os cadastros que ele alcança (na dúvida, todos):
 *  - os ligados a ele ou a outra cópia da mesma conversa, que é a que tem uma mensagem em comum ou o mesmo número (a caixa de entrada e a
 *    conversa da Sofia guardam as mesmas mensagens, e só uma delas guarda o vínculo);
 *  - os de quem era o número que mudou de dono (e não os de quem o usa hoje);
 *  - aqueles cujo processo aberto guarda esse número, mesmo registrado depois da troca: a separação é do atendimento, não da guarda;
 *  - os que têm o número de quem escreveu, no cadastro ou num contato, inclusive os excluídos, e os que podem ter (sem DDD, ilegível);
 *  - os que têm o e-mail que a pessoa informou na conversa, também no cadastro ou num contato;
 *  - aqueles cujo processo aberto guarda o número ou o e-mail, mesmo que o cadastro já tenha outro;
 *  - os do apagamento em curso que ainda tem mensagens desta conversa para apagar.
 */
export async function reachOf(tx: DatabaseTransaction, scope: SubjectScope, items: readonly ReachItem[]): Promise<Map<string, Set<string>>> {
  if (items.length === 0) return new Map();
  const messages = [...new Set(items.flatMap((item) => item.messageIds ?? []))];
  // Cada registro é lido uma vez só: uma conversa longa guarda milhares de mensagens nele.
  const copies = messages.length === 0 ? [] : rowsOf(await tx.execute(sql`
    WITH record AS MATERIALIZED (
      SELECT w.data ->> 'contactWaId' AS contact, w.data ->> 'previousContactWaId' AS phone, w.data ->> 'customerId' AS customer, w.data ->> 'clientId' AS client, ${previousOwnersSql(scope, sql`(w.data ->> 'contactWaId')`)} AS owners, ${messagesOfRecord} AS messages
        FROM public.workspace_records AS w WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.resource IN ('whatsapp', 'tasks'))
    SELECT m.provider_message_id AS message, i.external_id AS contact, i.phone, i.email, NULL AS customer, NULL AS client, ${previousOwnersSql(scope, sql`i.external_id`)} AS owners FROM public.inbox_messages AS m
      JOIN public.inbox_conversations AS c ON c.tenant_id = m.tenant_id AND c.company_id = m.company_id AND c.id = m.conversation_id
      LEFT JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.provider_message_id IN ${inList(messages)}
    UNION
    SELECT found.id, r.contact, r.phone, NULL, r.customer, r.client, r.owners FROM record AS r CROSS JOIN LATERAL pg_catalog.unnest(r.messages) AS found(id) WHERE found.id IN ${inList(messages)}`));
  const copiesOf = new Map<string, ReachItem[]>();
  for (const row of copies) copiesOf.set(String(row.message), [...(copiesOf.get(String(row.message)) ?? []), row as unknown as ReachItem]);
  const erasing = rowsOf(await tx.execute(sql`
    SELECT target.value AS id, job.customer_id, job.party_ids FROM public.privacy_erase_jobs AS job CROSS JOIN LATERAL pg_catalog.jsonb_array_elements_text(job.conversation_ids || job.record_ids) AS target(value)
     WHERE job.tenant_id = ${scope.tenantId} AND job.company_id = ${scope.companyId} AND job.status = 'incompleto' AND target.value IN ${inList(items.map((item) => item.id))}`));

  const sources = items.map((item) => {
    const all = [item, ...(item.messageIds ?? []).flatMap((message) => copiesOf.get(message) ?? [])];
    const former = [...new Set(all.filter(({ contact }) => isArchivedAddress(contact)).flatMap(({ phone }) => archivedNumbers(phone)))];
    return { id: item.id, former, linked: new Set(all.flatMap(linkedOf)), emails: emailsIn(all.flatMap(({ email, contact }) => [email, contact])), keys: [...new Set([...new Set(all.map(({ contact }) => contact))].flatMap(channelPhones).concat([...new Set(all.map(({ phone, contact }) => (isArchivedAddress(contact) ? null : phone)))].flatMap(readPhones)))] };
  });
  const keys = new Set(sources.flatMap((source) => [...source.keys, ...source.former]));
  const owners = keys.size === 0 ? [] : await phoneOwners(tx, scope, keys);
  const mailOwners = await emailOwners(tx, scope, [...new Set(sources.flatMap((source) => source.emails))]);
  return new Map(sources.map((source) => [source.id, new Set([
    ...source.linked, ...owners.filter((owner) => comparePhones(source.keys, owner.keys) !== 'no' || (owner.byHold && comparePhones(source.former, owner.keys) !== 'no')).map((owner) => owner.party),
    ...mailOwners.filter((owner) => source.emails.includes(owner.email)).map((owner) => owner.party),
    ...erasing.filter((job) => job.id === source.id).flatMap((job) => [job.customer_id, ...(job.party_ids as string[])]).filter((id): id is string => typeof id === 'string'),
  ])]));
}

/** Todos os cadastros que têm um destes e-mails, neles, num contato ou guardado no processo aberto. */
async function emailOwners(tx: DatabaseTransaction, scope: SubjectScope, emails: readonly string[]): Promise<Array<{ party: string; email: string }>> {
  if (emails.length === 0) return [];
  const rows = rowsOf(await tx.execute(sql`
    SELECT id::text AS party, email FROM public.parties WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND ${hasEmail(sql`email`, emails)}
    UNION SELECT party_id::text, email FROM public.party_contacts WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND ${hasEmail(sql`email`, emails)}
    UNION SELECT who.value, mail.value FROM public.privacy_legal_hold_links AS mail
      JOIN public.privacy_legal_hold_links AS who ON who.tenant_id = mail.tenant_id AND who.company_id = mail.company_id AND who.hold_id = mail.hold_id AND who.kind = 'party'
     WHERE mail.tenant_id = ${scope.tenantId} AND mail.company_id = ${scope.companyId} AND mail.kind = 'email' AND mail.value IN ${inList(emails)}`));
  return rows.flatMap((row) => emailsIn([row.email]).map((email) => ({ party: String(row.party), email })));
}

/** Todos os cadastros que têm ou podem ter um destes números, por qualquer caminho. */
async function phoneOwners(tx: DatabaseTransaction, scope: SubjectScope, keys: Iterable<string>): Promise<Array<{ party: string; keys: string[]; byHold: boolean }>> {
  const owned = (alias: SQL) => sql`${alias}.tenant_id = ${scope.tenantId} AND ${alias}.company_id = ${scope.companyId}`;
  const rows = rowsOf(await tx.execute(sql`
    SELECT found.source, found.phone, found.party FROM (
      SELECT 'texto' AS source, v.phone, p.id::text AS party FROM public.parties AS p CROSS JOIN LATERAL (VALUES (p.phone), (p.mobile)) AS v(phone) WHERE ${owned(sql`p`)}
      UNION SELECT 'texto', t.phone, t.party_id::text FROM public.party_contacts AS t WHERE ${owned(sql`t`)}
      UNION SELECT 'chave', tel.value, who.value FROM public.privacy_legal_hold_links AS tel
        JOIN public.privacy_legal_hold_links AS who ON who.tenant_id = tel.tenant_id AND who.company_id = tel.company_id AND who.hold_id = tel.hold_id AND who.kind = 'party' WHERE ${owned(sql`tel`)} AND tel.kind = 'phone'
      UNION SELECT 'canal', w.data ->> 'contactWaId', pg_catalog.lower(link.party) FROM public.workspace_records AS w
        CROSS JOIN LATERAL (VALUES (w.data ->> 'customerId'), (w.data ->> 'clientId')) AS link(party) WHERE ${owned(sql`w`)} AND w.resource IN ('whatsapp', 'tasks') AND link.party <> ''
    ) AS found WHERE found.phone IS NOT NULL AND ${mayHavePhone(sql`found.phone`, keys)}`));
  return rows.map((row) => ({ party: String(row.party), byHold: row.source === 'chave', keys: row.source === 'chave' ? [String(row.phone)] : row.source === 'canal' ? channelPhones(row.phone) : readPhones(row.phone) }));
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

/**
 * A mesma trava, mantida depois do COMMIT até a ação externa acabar (`withTenantScopeThen`). Pedir por último, já com `lockLegalHolds` na
 * transação: a conexão que tem a trava a recebe de novo sem entrar na fila.
 */
export async function keepLegalHolds(hold: HoldLock, scope: SubjectScope): Promise<void> {
  await hold(`dz23:legal_holds:${scope.tenantId}:${scope.companyId}`, 'shared');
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
