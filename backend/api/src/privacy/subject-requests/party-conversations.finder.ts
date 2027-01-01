import { sql } from 'drizzle-orm';

import { channelPhones, comparePhones, isUnreadablePhone, readPhones } from '../../../../shared/src/phone-numbers.js';
import { archivedAddressSql, isArchivedAddress, previousOwnersSql } from '../../omnichannel/previous-owner.js';
import { emailsIn, hasEmail, heldAmong, inList, lockPeopleForErase, mayHavePhone, messagesOfRecord, reachOf } from './legal-hold-reach.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { EraseDoubtReason, SubjectScope } from './subject-requests.types.js';

/*
 * SEG-13: quais conversas são de uma pessoa. A mesma conversa mora em mais de um lugar (a caixa de entrada, o registro da Sofia e a tarefa):
 * os que têm uma mensagem em comum ou o mesmo número provado pelo canal formam UMA conversa, que sai inteira ou fica inteira.
 *
 * Sai: a do número que é só desta pessoa e a que a equipe ligou só a ela. Na dúvida (alcança outro cadastro, o número é só parecido, foi
 * digitado no chat do site ou informado por uma integração, só o e-mail bate, ou outra pessoa tem processo aberto) nada muda e quem trata o
 * pedido decide.
 */
interface Place {
  id: string;
  record: boolean;
  contact: unknown;
  phone: unknown;
  email: unknown;
  customer: unknown;
  client: unknown;
  /** De quem era a conversa, quando o número mudou de dono. */
  owners: string[];
  /** Número só digitado, ou que mudou de dono: não prova de quem é a conversa. */
  declared: boolean;
  keys: string[];
  messageIds: string[];
}

export interface ConversationDoubt { reason: EraseDoubtReason; conversationIds: string[]; recordIds: string[]; label: string | null }

export interface ConversationTargets {
  /** Conversas da caixa de entrada. */
  conversationIds: string[];
  /** Conversas e tarefas guardadas em workspace_records. */
  recordIds: string[];
  /** Quantas conversas saem (a mesma, em dois lugares, conta uma vez). */
  erased: number;
  /** Números que são só desta pessoa (vazio quando o alvo é uma conversa). */
  phones: ReadonlySet<string>;
  /** Todos os números da pessoa, para achar o que a Sofia registrou deles e deixar em dúvida o que não for certo. */
  allPhones?: readonly string[];
  /** Os e-mails da pessoa (só no pedido do titular). */
  emails?: readonly string[];
  /** Conversas que podem ser da pessoa, mas não dá para ter certeza. */
  doubts: ConversationDoubt[];
  /** Telefones do cadastro que não dá para ler: não há como procurar as conversas deles. */
  unreadablePhones?: string[];
  customerId?: string;
  /** Quem mais as conversas alcançam: vai na tarefa, para as próximas tentativas conferirem os processos. */
  partyIds?: string[];
}

type Row = Record<string, unknown>;
const rowsOf = (result: unknown): Row[] => ((result as { rows?: Row[] }).rows ?? []);
const lower = (value: unknown): string => String(value ?? '').toLowerCase();
const provenKeys = (place: Place): string[] => (place.declared ? [] : place.keys.filter((key) => !isUnreadablePhone(key) && key.length > 9));

const isLinked = (place: Place, partyId: string): boolean => [lower(place.customer), lower(place.client), ...place.owners].includes(lower(partyId));

/** Os números que já foram da pessoa e mudaram de dono: quem escreve por eles hoje pode ser outro, mesmo que o cadastro ainda os traga. */
async function formerNumbersOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<string[]> {
  return rowsOf(await tx.execute(sql`
    SELECT i.phone FROM public.inbox_contacts AS i WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
       AND ${archivedAddressSql(sql`i.external_id`)} AND ${lower(partyId)} = ANY (${previousOwnersSql(scope, sql`i.external_id`)})`)).flatMap((row) => readPhones(row.phone));
}

/** Os números da pessoa: do cadastro, dos contatos e os que um processo dela guarda. */
async function phonesOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<string[]> {
  const rows = rowsOf(await tx.execute(sql`
    SELECT false AS ready, v.phone FROM public.parties AS p CROSS JOIN LATERAL (VALUES (p.phone), (p.mobile)) AS v(phone)
     WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id::text = ${partyId} AND p.anonymized_at IS NULL AND v.phone IS NOT NULL
    UNION ALL
    SELECT false, t.phone FROM public.party_contacts AS t JOIN public.parties AS p ON p.tenant_id = t.tenant_id AND p.company_id = t.company_id AND p.id = t.party_id AND p.anonymized_at IS NULL
     WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.party_id::text = ${partyId} AND t.deleted_at IS NULL AND t.phone IS NOT NULL
    UNION ALL
    SELECT true, tel.value FROM public.privacy_legal_hold_links AS tel
      JOIN public.privacy_legal_hold_links AS who ON who.tenant_id = tel.tenant_id AND who.company_id = tel.company_id AND who.hold_id = tel.hold_id AND who.kind = 'party' AND who.value = ${partyId}
     WHERE tel.tenant_id = ${scope.tenantId} AND tel.company_id = ${scope.companyId} AND tel.kind = 'phone'`));
  return [...new Set(rows.flatMap((row) => (row.ready === true ? [String(row.phone)] : readPhones(row.phone))))].sort();
}

/** Os e-mails da pessoa: do cadastro, dos contatos e os que um processo dela guarda. */
async function emailsOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<string[]> {
  const rows = rowsOf(await tx.execute(sql`
    SELECT email FROM public.parties WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id::text = ${partyId} AND anonymized_at IS NULL
    UNION SELECT email FROM public.party_contacts WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND party_id::text = ${partyId} AND deleted_at IS NULL
    UNION SELECT mail.value FROM public.privacy_legal_hold_links AS mail
      JOIN public.privacy_legal_hold_links AS who ON who.tenant_id = mail.tenant_id AND who.company_id = mail.company_id AND who.hold_id = mail.hold_id AND who.kind = 'party' AND who.value = ${partyId}
     WHERE mail.tenant_id = ${scope.tenantId} AND mail.company_id = ${scope.companyId} AND mail.kind = 'email'`));
  return emailsIn(rows.map((row) => row.email));
}

/** Telefones do cadastro que não dá para ler, como estão escritos: as conversas deles não são achadas nem protegidas por um processo. */
export async function unreadablePhonesOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<string[]> {
  const rows = rowsOf(await tx.execute(sql`
    SELECT v.phone FROM public.parties AS p CROSS JOIN LATERAL (VALUES (p.phone), (p.mobile)) AS v(phone) WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id::text = ${partyId} AND v.phone IS NOT NULL
    UNION SELECT phone FROM public.party_contacts WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND party_id::text = ${partyId} AND deleted_at IS NULL AND phone IS NOT NULL`));
  return rows.map((row) => String(row.phone)).filter((phone) => readPhones(phone).some(isUnreadablePhone)).sort();
}

/** Os lugares que podem ter estes números, têm estes e-mails ou têm estas mensagens (ou, com `partyId`, os ligados à pessoa), travados até o fim da transação. */
async function placesWith(tx: DatabaseTransaction, scope: SubjectScope, find: Search): Promise<Place[]> {
  const messages = inList(find.messageIds);
  const byMessage = (condition: SQL): SQL => (find.messageIds.length === 0 ? sql`false` : condition);
  const wasOf = (address: SQL): SQL => (find.partyId === undefined ? sql`false` : sql`(${archivedAddressSql(address)} AND ${lower(find.partyId)} = ANY (${previousOwnersSql(scope, address)}))`);
  const conversations = rowsOf(await tx.execute(sql`
    SELECT c.id::text AS id, c.channel = 'web_chat' AS declared, i.external_id AS contact, i.phone, i.email, ${previousOwnersSql(scope, sql`i.external_id`)} AS owners,
           ARRAY(SELECT m.provider_message_id FROM public.inbox_messages AS m WHERE m.tenant_id = c.tenant_id AND m.company_id = c.company_id AND m.conversation_id = c.id AND m.provider_message_id IS NOT NULL) AS messages
      FROM public.inbox_conversations AS c LEFT JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId}
       AND (${mayHavePhone(sql`i.external_id`, find.keys)} OR ${mayHavePhone(sql`i.phone`, find.keys)}
            OR ${wasOf(sql`i.external_id`)} OR ${hasEmail(sql`i.email`, find.emails)} OR ${hasEmail(sql`i.external_id`, find.emails)}
            OR ${byMessage(sql`c.id IN (SELECT m.conversation_id FROM public.inbox_messages AS m WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.provider_message_id IN ${messages})`)})
     ORDER BY c.id FOR UPDATE OF c`));
  const linked = find.partyId === undefined ? sql`false`
    : sql`(w.resource = 'whatsapp' AND ${lower(find.partyId)} IN (pg_catalog.lower(COALESCE(w.data ->> 'customerId', '')), pg_catalog.lower(COALESCE(w.data ->> 'clientId', ''))))`;
  const records = rowsOf(await tx.execute(sql`
    SELECT w.id::text AS id, COALESCE(w.data ->> 'provider' IN ('public_api', 'web_chat'), false) AS declared, w.data ->> 'contactWaId' AS contact, w.data ->> 'previousContactWaId' AS phone, NULL AS email, ${previousOwnersSql(scope, sql`(w.data ->> 'contactWaId')`)} AS owners,
           w.data ->> 'customerId' AS customer, w.data ->> 'clientId' AS client, ${messagesOfRecord} AS messages
      FROM public.workspace_records AS w
     WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.resource IN ('whatsapp', 'tasks')
       AND (${linked} OR ${wasOf(sql`(w.data ->> 'contactWaId')`)} OR ${mayHavePhone(sql`w.data ->> 'contactWaId'`, find.keys)} OR ${mayHavePhone(sql`w.data ->> 'previousContactWaId'`, find.keys)} OR ${hasEmail(sql`w.data ->> 'contactWaId'`, find.emails)} OR ${byMessage(sql`EXISTS (SELECT 1 FROM pg_catalog.unnest(${messagesOfRecord}) AS found(id) WHERE found.id IN ${messages})`)})
     ORDER BY w.id FOR UPDATE`));
  return [...conversations.map((row) => ({ row, record: false })), ...records.map((row) => ({ row, record: true }))].map(({ row, record }) => ({
    id: String(row.id), record, contact: row.contact, phone: row.phone, email: row.email, customer: row.customer, client: row.client, owners: row.owners as string[], declared: row.declared === true || isArchivedAddress(row.contact),
    // No chat do site o endereço é do visitante; o telefone é o que ele digitou.
    keys: [...new Set([...(record || row.declared !== true ? channelPhones(row.contact) : []), ...readPhones(row.phone)])], messageIds: row.messages as string[],
  }));
}

/** Junta os lugares que são a mesma conversa. */
function joined(places: readonly Place[]): Place[][] {
  const groups = new Map<Place, Place[]>(places.map((place) => [place, [place]]));
  const first = new Map<string, Place>();
  for (const place of places) {
    for (const link of [...place.messageIds.map((id) => `m:${id}`), ...provenKeys(place).map((key) => `n:${key}`)]) {
      const other = first.get(link);
      if (other === undefined) { first.set(link, place); continue; }
      const [into, from] = [groups.get(other)!, groups.get(place)!];
      if (into === from) continue;
      into.push(...from);
      for (const moved of from) groups.set(moved, into);
    }
  }
  return [...new Set(groups.values())];
}

interface Search { keys: readonly string[]; emails: readonly string[]; messageIds: readonly string[]; partyId?: string }
interface Unit { places: Place[]; others: string[]; reason: EraseDoubtReason | null }

/** As conversas da pessoa (pelos números, pelos e-mails e pelo vínculo) e, de cada uma, se dá para apagar ou por que não. */
async function unitsOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string, phones: readonly string[], emails: readonly string[] = []): Promise<Unit[]> {
  const places = new Map<string, Place>();
  let find: Search = { keys: phones, emails, messageIds: [], partyId };
  for (let first = true; ; first = false) {
    const wanted = new Set(find.messageIds);
    const found = (await placesWith(tx, scope, find)).filter((place) => {
      if (places.has(place.id)) return false;
      if (first && isLinked(place, partyId)) return true;
      if (first && emailsIn([place.email, place.contact]).some((email) => emails.includes(email))) return true;
      const match = comparePhones(place.keys, find.keys);
      return match === 'same' || (first && match === 'maybe') || place.messageIds.some((id) => wanted.has(id));
    });
    if (found.length === 0) break;
    for (const place of found) places.set(place.id, place);
    find = { keys: [...new Set(found.flatMap(provenKeys))], emails: [], messageIds: [...new Set(found.flatMap((place) => place.messageIds))] };
  }
  if (places.size === 0) return [];
  const reach = await reachOf(tx, scope, [...places.values()]);
  const units = joined([...places.values()]).map((group) => ({ places: group, others: [...new Set(group.flatMap((place) => [...(reach.get(place.id) ?? [])]))].filter((other) => other !== lower(partyId)).sort() }));
  const everyone = [...new Set(units.flatMap((unit) => unit.others))];
  const held = await heldAmong(tx, scope, everyone);
  const living = await livingAmong(tx, scope, everyone);
  const former = await formerNumbersOf(tx, scope, partyId);
  const current = phones.filter((key) => !former.includes(key));
  return units.map((unit): Unit => {
    const matches = (declared: boolean) => {
      const keys = unit.places.filter((place) => place.declared === declared).flatMap((place) => place.keys);
      return comparePhones(keys, current) === 'no' && comparePhones(keys, former) !== 'no' ? 'maybe' : comparePhones(keys, current);
    };
    const linked = unit.places.some((place) => isLinked(place, partyId));
    const reason = unit.others.some((other) => held.has(other)) ? 'guarda' : unit.others.some((other) => living.has(other)) ? 'outro_cadastro'
      : linked || matches(false) === 'same' ? null : matches(false) === 'maybe' ? 'numero_parecido' : 'numero_digitado';
    return { ...unit, reason };
  });
}

async function livingAmong(tx: DatabaseTransaction, scope: SubjectScope, partyIds: readonly string[]): Promise<Set<string>> {
  if (partyIds.length === 0) return new Set();
  return new Set(rowsOf(await tx.execute(sql`
    SELECT id::text AS id FROM public.parties WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL AND anonymized_at IS NULL AND id::text IN ${inList(partyIds)}`)).map((row) => String(row.id)));
}

const idsOf = (places: readonly Place[], record: boolean): string[] => places.filter((place) => place.record === record).map((place) => place.id);
const doubtOf = (unit: Unit, reason: EraseDoubtReason): ConversationDoubt => ({
  reason, conversationIds: idsOf(unit.places, false), recordIds: idsOf(unit.places, true), label: unit.places.flatMap((place) => place.keys)[0]?.replace('?', '') ?? null,
});

/**
 * As conversas da pessoa. Chame ANTES de limpar o cadastro: é pelo telefone e pelo e-mail dele que elas são achadas. Processo registrado agora espera
 * esta transação acabar.
 */
export async function conversationsOfParty(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<ConversationTargets> {
  await lockPeopleForErase(tx, scope, [partyId]);
  const allPhones = await phonesOf(tx, scope, partyId);
  const emails = await emailsOf(tx, scope, partyId);
  const units = await unitsOf(tx, scope, partyId, allPhones, emails);
  const erased = units.filter((unit) => unit.reason === null);
  const doubtful = units.filter((unit) => unit.reason !== null);
  // Número que também é de outra pessoa, ou de uma conversa que fica, não serve para apagar registro solto.
  const complete = allPhones.filter((key) => !isUnreadablePhone(key) && key.length > 9);
  const owners = await reachOf(tx, scope, complete.map((key) => ({ id: key, contact: `+${key}` })));
  const [living, held] = [await livingAmong(tx, scope, [...new Set([...owners.values()].flatMap((people) => [...people]))]), await heldAmong(tx, scope, [...owners.values()].flatMap((people) => [...people]).filter((id) => id !== lower(partyId)))];
  const staying = new Set(doubtful.flatMap((unit) => unit.places.flatMap(provenKeys)));
  const former = await formerNumbersOf(tx, scope, partyId);
  const own = complete.filter((key) => !former.includes(key) && ![...(owners.get(key) ?? [])].some((other) => other !== lower(partyId) && (living.has(other) || held.has(other))));
  return {
    conversationIds: erased.flatMap((unit) => idsOf(unit.places, false)), recordIds: erased.flatMap((unit) => idsOf(unit.places, true)), erased: erased.length,
    phones: new Set([...own, ...erased.flatMap((unit) => unit.places.flatMap(provenKeys))].filter((key) => !staying.has(key))), allPhones, emails,
    doubts: doubtful.map((unit) => doubtOf(unit, unit.reason!)), unreadablePhones: allPhones.filter(isUnreadablePhone).map((key) => key.slice(1)),
    customerId: partyId, partyIds: [...new Set(erased.flatMap((unit) => unit.others))],
  };
}

/** As conversas de um número que quem trata o pedido informou no lugar do ilegível: todas entram na lista, para ele conferir uma a uma. */
export async function conversationsOfPhone(tx: DatabaseTransaction, scope: SubjectScope, partyId: string, phone: string): Promise<ConversationDoubt[]> {
  await lockPeopleForErase(tx, scope, [partyId]);
  return (await unitsOf(tx, scope, partyId, readPhones(phone))).map((unit) => doubtOf(unit, unit.reason ?? 'numero_informado'));
}

/** Uma conversa só, pelo identificador da caixa de entrada ou da conversa da Sofia, com as cópias dela. Nada achado: alvo vazio. */
export function conversationById(tx: DatabaseTransaction, scope: SubjectScope, conversationId: string): Promise<ConversationTargets> {
  return withCopies(tx, scope, [conversationId], ['whatsapp']);
}

/** Estes lugares e os outros em que a mesma conversa está guardada (uma mensagem em comum). */
export async function withCopies(tx: DatabaseTransaction, scope: SubjectScope, ids: readonly string[], resources: readonly string[] = ['whatsapp', 'tasks']): Promise<ConversationTargets> {
  const places = new Map<string, { id: string; record: boolean; messageIds: string[] }>();
  let messageIds: string[] = [];
  for (let first = true; ; first = false) {
    const wanted = inList(messageIds);
    const found = rowsOf(await tx.execute(sql`
      SELECT c.id::text AS id, false AS record,
             ARRAY(SELECT m.provider_message_id FROM public.inbox_messages AS m WHERE m.tenant_id = c.tenant_id AND m.company_id = c.company_id AND m.conversation_id = c.id AND m.provider_message_id IS NOT NULL) AS messages
        FROM public.inbox_conversations AS c WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId}
         AND ${first ? sql`c.id::text IN ${inList(ids)}` : sql`c.id IN (SELECT m.conversation_id FROM public.inbox_messages AS m WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.provider_message_id IN ${wanted})`}
      UNION ALL
      SELECT w.id::text, true, ${messagesOfRecord} FROM public.workspace_records AS w WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId}
         AND ${first ? sql`w.resource IN ${inList(resources)} AND w.id::text IN ${inList(ids)}` : sql`w.resource IN ('whatsapp', 'tasks') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(${messagesOfRecord}) AS found(id) WHERE found.id IN ${wanted})`}`))
      .filter((row) => !places.has(String(row.id)));
    for (const row of found) places.set(String(row.id), { id: String(row.id), record: row.record === true, messageIds: row.messages as string[] });
    messageIds = [...new Set(found.flatMap((row) => row.messages as string[]))];
    if (messageIds.length === 0) break;
  }
  const [conversationIds, recordIds] = [false, true].map((record) => [...places.values()].filter((place) => place.record === record).map((place) => place.id));
  return { conversationIds: conversationIds!, recordIds: recordIds!, erased: places.size > 0 ? 1 : 0, phones: new Set(), doubts: [] };
}
