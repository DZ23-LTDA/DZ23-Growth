import { sql } from 'drizzle-orm';

import { isUnreadablePhone, readPhones } from '../../../../shared/src/phone-numbers.js';
import { decideEraseDoubt, insertEraseDoubts, lockEraseDoubt, openEraseDoubts } from './erase-doubts.store.js';
import { holdReached, inList, reachItems, reachOf } from './legal-hold-reach.js';
import { holdsInForce } from './legal-holds.js';
import { eraseConversations, eraseSofiaRows, messagesIn, sofiaRowsById, sofiaRowsOf } from './party-conversations.eraser.js';
import { conversationsOfPhone, unreadablePhonesOf, withCopies } from './party-conversations.finder.js';
import { sofiaMediaOfMessages } from './sofia-media.js';
import { drizzlePrivacySubjectsStore } from './subject-requests.repository.js';
import { privacyErrors } from './subject-requests.types.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { PrivacyEraseJobs } from './erase-jobs.js';
import type { StoredEraseDoubt } from './erase-doubts.store.js';
import type { ReachItem } from './legal-hold-reach.js';
import type { PrivacyContext } from './subject-requests.service.js';
import type { EraseDoubt, EraseDoubtDecision, SubjectRequest, SubjectScope } from './subject-requests.types.js';

/*
 * SEG-13: o que pode ser do titular, mas não dá para ter certeza, espera a decisão de quem trata o pedido: "é desta pessoa" apaga, "não é"
 * mantém. O pedido só é concluído quando não resta nenhum item. Conversa ligada a processo aberto fica na lista e só pode ser apagada depois
 * que ele for encerrado.
 */
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

export class PrivacyEraseDoubts {
  private readonly store;

  constructor(private readonly database: DatabaseService, private readonly jobs: PrivacyEraseJobs) {
    this.store = drizzlePrivacySubjectsStore(database);
  }

  async list(context: PrivacyContext, requestId: string): Promise<EraseDoubt[]> {
    return this.database.withTenantScope(context.scope, async (tx) => {
      const request = await this.authorized(tx, context, requestId, false);
      const doubts = await openEraseDoubts(tx, context.scope, request.id);
      const waiting = await this.waiting(tx, context.scope, request, doubts);
      const details = await detailsOf(tx, context.scope, doubts);
      return doubts.map(({ id, kind, reason, label }) => ({ id, kind, reason, phone: label, ...details.get(id)!, waiting: waiting.has(id) }));
    });
  }

  /** Para avisar no cadastro, antes de um processo ou de um pedido, que um telefone precisa ser corrigido. */
  async unreadablePhones(context: PrivacyContext, partyId: string): Promise<string[]> {
    return this.database.withTenantScope(context.scope, (tx) => unreadablePhonesOf(tx, context.scope, partyId));
  }

  async decide(context: PrivacyContext, requestId: string, doubtId: string, input: { decision: EraseDoubtDecision; phone?: string }): Promise<{ request: SubjectRequest; items: EraseDoubt[] }> {
    const { scope, actorId } = context;
    await this.database.withTenantScope(scope, async (tx) => {
      const request = await this.authorized(tx, context, requestId, true);
      const doubt = UUID.test(doubtId) ? await lockEraseDoubt(tx, scope, request.id, doubtId) : null;
      if (doubt === null) throw privacyErrors.doubtNotFound();
      if (doubt.decision !== null) {
        // O mesmo clique de novo: já está feito.
        if (doubt.decision === input.decision) return;
        throw privacyErrors.doubtDecided();
      }
      const found = input.decision === 'apagar' ? await this.erase(tx, context, request, doubt, input.phone) : 0;
      await decideEraseDoubt(tx, scope, request.id, doubt.id, { decision: input.decision, actorId });
      await this.jobs.wake(tx, scope, request.id);
      await context.audit({
        action: 'privacy.subject.doubt_decided', resource: 'privacy_requests', recordId: request.id,
        summary: doubt.kind === 'telefone' ? `Telefone ilegível do pedido ${request.protocol}: ${input.decision === 'apagar' ? `número informado, ${found} item(ns) novo(s) para decidir` : 'número não informado, segue sem procurar as conversas dele'}`
          : `Item em dúvida do pedido ${request.protocol}: ${input.decision === 'apagar' ? 'é da pessoa, apagar' : 'não é da pessoa, manter'}`,
        after: { item: doubt.id, tipo: doubt.kind, motivo: doubt.reason, decisao: input.decision }, scope,
      }, tx);
    });
    await this.jobs.resume(scope, requestId);
    const request = await this.store.getRequest(undefined, scope, requestId);
    if (!request) throw privacyErrors.requestNotFound();
    return { request, items: request.pendingDoubts === undefined ? [] : await this.list(context, requestId) };
  }

  /** O pedido, de quem vê a pessoa. */
  private async authorized(tx: DatabaseTransaction, context: PrivacyContext, requestId: string, lock: boolean): Promise<SubjectRequest & { partyId: string }> {
    const request = await this.store.getRequest(tx, context.scope, requestId, lock);
    if (!request) throw privacyErrors.requestNotFound();
    if (request.partyId === null) throw privacyErrors.doubtNotFound();
    const party = await this.store.getParty(tx, context.scope, request.partyId, lock);
    if (!party) throw privacyErrors.partyNotFound();
    context.authorizeParty(party);
    return { ...request, partyId: request.partyId };
  }

  /** Quantos itens novos a decisão trouxe para a lista. */
  private async erase(tx: DatabaseTransaction, context: PrivacyContext, request: SubjectRequest & { partyId: string }, doubt: StoredEraseDoubt, phone: string | undefined): Promise<number> {
    const { scope, actorId } = context;
    if (doubt.kind === 'telefone') {
      const keys = readPhones(phone);
      if (phone === undefined || keys.length === 0 || keys.some((key) => isUnreadablePhone(key) || key.length <= 9)) throw privacyErrors.doubtPhoneRequired();
      return this.addConversationsOf(tx, scope, request, phone, keys);
    }
    if (doubt.kind === 'registro') {
      const rows = await sofiaRowsById(tx, scope, doubt.sofiaIds);
      const people = await this.free(tx, scope, request, rows.map((row) => ({ id: row.id, contact: row.contact, messageIds: [row.messageId] })));
      await eraseSofiaRows(tx, scope, rows.map((row) => row.id));
      await this.jobs.create(tx, { scope, requestId: request.id, messageIds: rows.map((row) => row.messageId), partyIds: people, fileIds: await sofiaMediaOfMessages(tx, scope, rows.map((row) => row.messageId)), hasDoubts: true, actorId });
      return 0;
    }
    const targets = await withCopies(tx, scope, [...doubt.conversationIds, ...doubt.recordIds]);
    const people = await this.free(tx, scope, request, await reachItems(tx, scope, targets));
    return (await eraseConversations(tx, this.jobs, { scope, targets: { ...targets, customerId: request.partyId, partyIds: people }, actorId, requestId: request.id })).doubtful;
  }

  /** As pessoas que estes itens alcançam, sem processo aberto de nenhuma; senão, 409 e nada muda. */
  private async free(tx: DatabaseTransaction, scope: SubjectScope, request: SubjectRequest & { partyId: string }, items: readonly ReachItem[]): Promise<string[]> {
    const { people } = await holdReached(tx, scope, items);
    const holds = await holdsInForce(this.store, tx, { scope, partyId: request.partyId, suspension: await this.store.suspensionOf(tx, scope, request.id), others: people });
    if (holds.length > 0) throw privacyErrors.doubtHeld();
    return people.filter((person) => person !== request.partyId);
  }

  private async addConversationsOf(tx: DatabaseTransaction, scope: SubjectScope, request: SubjectRequest & { partyId: string }, phone: string, keys: readonly string[]): Promise<number> {
    const listed = await openEraseDoubts(tx, scope, request.id);
    const known = new Set(listed.flatMap((doubt) => [...doubt.conversationIds, ...doubt.recordIds, ...doubt.sofiaIds]));
    const found = await conversationsOfPhone(tx, scope, request.partyId, phone);
    const messages = new Set(await messagesIn(tx, scope, { conversationIds: found.flatMap((doubt) => doubt.conversationIds), recordIds: found.flatMap((doubt) => doubt.recordIds) }));
    const loose = (await sofiaRowsOf(tx, scope, { messageIds: [], phones: keys })).filter((row) => !messages.has(row.messageId) && !known.has(row.id));
    const doubts = [
      ...found.filter((doubt) => ![...doubt.conversationIds, ...doubt.recordIds].some((id) => known.has(id))).map((doubt) => ({ kind: 'conversa' as const, ...doubt })),
      ...(loose.length === 0 ? [] : [{ kind: 'registro' as const, reason: 'numero_informado' as const, sofiaIds: loose.map((row) => row.id) }]),
    ];
    await insertEraseDoubts(tx, scope, { requestId: request.id, partyId: request.partyId, doubts });
    return doubts.length;
  }

  /** Os itens que um processo aberto agora impede de apagar. */
  private async waiting(tx: DatabaseTransaction, scope: SubjectScope, request: SubjectRequest & { partyId: string }, doubts: readonly StoredEraseDoubt[]): Promise<Set<string>> {
    const erasable = doubts.filter((doubt) => doubt.kind !== 'telefone');
    if (erasable.length === 0) return new Set();
    const suspension = await this.store.suspensionOf(tx, scope, request.id);
    const held = async (partyId: string): Promise<boolean> => (await holdsInForce(this.store, tx, { scope, partyId, suspension })).length > 0;
    if (await held(request.partyId)) return new Set(erasable.map((doubt) => doubt.id));
    const items = await reachItems(tx, scope, { conversationIds: erasable.flatMap((doubt) => doubt.conversationIds), recordIds: erasable.flatMap((doubt) => doubt.recordIds) });
    const rows = await sofiaRowsById(tx, scope, erasable.flatMap((doubt) => doubt.sofiaIds));
    const reach = await reachOf(tx, scope, [...items, ...rows.map((row) => ({ id: row.id, contact: row.contact, messageIds: [row.messageId] }))]);
    const people = new Map<string, boolean>();
    for (const person of new Set([...reach.values()].flatMap((found) => [...found]))) people.set(person, await held(person));
    return new Set(erasable.filter((doubt) => [...doubt.conversationIds, ...doubt.recordIds, ...doubt.sofiaIds].some((id) => [...(reach.get(id) ?? [])].some((person) => people.get(person)))).map((doubt) => doubt.id));
  }
}

type Details = Pick<EraseDoubt, 'name' | 'channel' | 'lastMessageAt' | 'count'>;

/** O que ajuda a reconhecer cada item: de quem parece ser, por onde veio, quando e quantas mensagens. */
async function detailsOf(tx: DatabaseTransaction, scope: SubjectScope, doubts: readonly StoredEraseDoubt[]): Promise<Map<string, Details>> {
  const read = async (query: ReturnType<typeof sql>): Promise<Map<string, Details>> => new Map((await tx.execute(query)).rows.map((row) => [String(row.id), {
    name: typeof row.name === 'string' && row.name !== '' ? row.name.slice(0, 200) : null, channel: typeof row.channel === 'string' ? row.channel : null,
    lastMessageAt: row.last === null ? null : new Date(row.last as string | Date).toISOString(), count: Number(row.count),
  }]));
  const conversationIds = doubts.flatMap((doubt) => doubt.conversationIds);
  const recordIds = doubts.flatMap((doubt) => doubt.recordIds);
  const sofiaIds = doubts.flatMap((doubt) => doubt.sofiaIds);
  const places = new Map([
    ...(recordIds.length === 0 ? [] : await read(sql`
      SELECT w.id::text AS id, COALESCE(w.data ->> 'contactName', w.data ->> 'customerName', w.data ->> 'title') AS name, COALESCE(w.data ->> 'provider', w.data ->> 'channel') AS channel, w.updated_at AS last,
             CASE WHEN pg_catalog.jsonb_typeof(w.data -> 'messages') = 'array' THEN pg_catalog.jsonb_array_length(w.data -> 'messages') ELSE 0 END AS count
        FROM public.workspace_records AS w WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.id::text IN ${inList(recordIds)}`)),
    ...(conversationIds.length === 0 ? [] : await read(sql`
      SELECT c.id::text AS id, c.customer_name AS name, c.channel, COALESCE(pg_catalog.max(m.created_at), c.updated_at) AS last, pg_catalog.count(m.id) AS count
        FROM public.inbox_conversations AS c LEFT JOIN public.inbox_messages AS m ON m.tenant_id = c.tenant_id AND m.company_id = c.company_id AND m.conversation_id = c.id
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id::text IN ${inList(conversationIds)} GROUP BY c.id, c.customer_name, c.channel, c.updated_at`)),
    ...(sofiaIds.length === 0 ? [] : (await sofiaRowsById(tx, scope, sofiaIds)).map((row): [string, Details] => [row.id, { name: null, channel: null, lastMessageAt: row.at, count: 1 }])),
  ]);
  return new Map(doubts.map((doubt) => {
    const found = [...doubt.conversationIds, ...doubt.recordIds, ...doubt.sofiaIds].map((id) => places.get(id)).filter((place) => place !== undefined);
    const counts = found.map((place) => place.count);
    return [doubt.id, {
      name: found.find((place) => place.name !== null)?.name ?? null, channel: found.find((place) => place.channel !== null)?.channel ?? null,
      lastMessageAt: found.map((place) => place.lastMessageAt).filter((at) => at !== null).sort().at(-1) ?? null,
      // A mesma conversa em dois lugares tem as mesmas mensagens: vale a maior conta.
      count: doubt.kind === 'registro' ? counts.length : Math.max(0, ...counts),
    }];
  }));
}
