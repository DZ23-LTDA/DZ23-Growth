import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';

import { readPosMirrorMarker } from '../../commissions/pos-commission.bridge.js';
import { channelPhone, derivedIdentities, isStableKind, phoneMatch, phonesOf, planContactResolution, stableOf, strongerLink } from './contact-match.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { PartyRole } from '../../parties/index.js';
import type { InboxAuditEvent, InboxChannel, InboxScope } from '../inbox.types.js';
import type { ChannelIdentityInput, ContactIdentity, ContactState, PartyPhoneCandidate, PartyPhoneFinder, PhoneKeys } from './contact-match.js';

/**
 * F7-A1: guarda dos vínculos do atendimento — a porta, o Postgres e a resolução de identidades do canal (J-3 da A2), que roda
 * na transação de quem recebe o aviso.
 */
export const CONVERSATION_TARGET_KINDS = ['oportunidade', 'orcamento', 'pedido', 'venda', 'cobranca', 'nota'] as const;
export type ConversationTargetKind = (typeof CONVERSATION_TARGET_KINDS)[number];

export type LinkedConversation = { id: string; contactId: string | null; assigneeActorId: string | null };
export type LinkedParty = { id: string; name: string; roles: PartyRole[]; ownerId: string; active: boolean; anonymized: boolean; deleted: boolean };
/** O que o acesso precisa saber do alvo; nunca vai para a resposta. */
export type ConversationTarget = {
  kind: ConversationTargetKind;
  id: string;
  ownerId: string | null;
  /** Veio do caixa: vale a unidade do caixa. `unitId: undefined` = a unidade não está no acesso de quem pede. */
  pdv: boolean;
  unitId: string | null | undefined;
  costCenterIds: Array<string | null>;
  bankAccountId: string | null;
};
export type ConversationLink = {
  id: string; conversationId: string; kind: ConversationTargetKind; targetId: string; idempotencyKey: string;
  createdAt: Date; createdBy: string; unlinkedAt: Date | null; unlinkedBy: string | null;
};
export type ContactPatch = Partial<Pick<ContactState, 'externalId' | 'phone' | 'partyId' | 'partyLinkStatus' | 'partyLinkedBy' | 'partyLinkedAt'> & { mergedIntoId: string }>;
export type IdentitySource = 'derivada' | 'aviso';

export interface LinksStore<Tx = unknown> extends PartyPhoneFinder<Tx> {
  /** Transação no escopo da empresa; `businessUnitIds` são as unidades de quem pede (RLS do caixa). */
  transaction<T>(scope: InboxScope, work: (tx: Tx) => Promise<T>, businessUnitIds?: readonly string[]): Promise<T>;
  /** Uma fila por identidade, em ordem fixa: a mesma chave de trava do omnichannel. */
  lockIdentities(tx: Tx, scope: InboxScope, channel: InboxChannel, values: readonly string[]): Promise<void>;
  /** Contatos ativos com uma destas identidades ou endereços, travados, do mais antigo ao mais novo. */
  contactsFor(tx: Tx, scope: InboxScope, channel: InboxChannel, input: { identities: readonly ChannelIdentityInput[]; externalIds: readonly string[] }): Promise<ContactState[]>;
  contact(tx: Tx, scope: InboxScope, id: string, options?: { lock?: boolean }): Promise<ContactState | undefined>;
  contactPage(tx: Tx, scope: InboxScope, after: string | null, limit: number): Promise<ContactState[]>;
  insertContact(tx: Tx, contact: Omit<ContactState, 'identities'> & { email: string | null }): Promise<void>;
  updateContact(tx: Tx, scope: InboxScope, id: string, patch: ContactPatch, at: Date): Promise<void>;
  externalIdTaken(tx: Tx, scope: InboxScope, channel: InboxChannel, externalId: string): Promise<boolean>;
  identityOwner(tx: Tx, scope: InboxScope, channel: InboxChannel, identity: ChannelIdentityInput): Promise<{ id: string; contactId: string } | undefined>;
  /** Grava a identidade ativa; `undefined` = já é de alguém. */
  addIdentity(tx: Tx, scope: InboxScope, input: { contactId: string; channel: InboxChannel; identity: ChannelIdentityInput; source: IdentitySource; at: Date }): Promise<string | undefined>;
  retireIdentity(tx: Tx, scope: InboxScope, id: string, input: { at?: Date; replacedBy?: string }): Promise<void>;
  /** O telefone já foi de outro contato deste canal. */
  phoneHeldByOther(tx: Tx, scope: InboxScope, channel: InboxChannel, value: string, contactId: string): Promise<boolean>;
  /** Passa identidades, conversas e junções antigas de um contato ao outro; devolve as conversas dos dois. */
  moveContact(tx: Tx, scope: InboxScope, fromId: string, toId: string): Promise<string[]>;
  /** O endereço deixa de levar à conversa deste contato. */
  clearConversationAddress(tx: Tx, scope: InboxScope, contactId: string, addresses: readonly string[]): Promise<void>;
  latestConversationId(tx: Tx, scope: InboxScope, contactId: string): Promise<string | undefined>;
  reviewRecorded(tx: Tx, scope: InboxScope, contactId: string, otherContactId: string): Promise<boolean>;
  audit(tx: Tx, event: InboxAuditEvent): Promise<void>;
  events(tx: Tx, scope: InboxScope, conversationId: string, actions: readonly string[], limit: number): Promise<InboxAuditEvent[]>;
  /** `lock`: segura a conversa até o fim da transação (duas pessoas escolhendo ao mesmo tempo). */
  conversation(tx: Tx, scope: InboxScope, id: string, options?: { lock?: boolean }): Promise<LinkedConversation | undefined>;
  party(tx: Tx, scope: InboxScope, id: string): Promise<LinkedParty | undefined>;
  target(tx: Tx, scope: InboxScope, kind: ConversationTargetKind, id: string): Promise<ConversationTarget | undefined>;
  links(tx: Tx, scope: InboxScope, conversationId: string): Promise<ConversationLink[]>;
  linkByKey(tx: Tx, scope: InboxScope, idempotencyKey: string): Promise<ConversationLink | undefined>;
  /** `undefined` = a chave já foi usada ou o vínculo ativo já existe. */
  insertLink(tx: Tx, scope: InboxScope, link: ConversationLink): Promise<ConversationLink | undefined>;
  /** `false` = já estava desligado. */
  closeLink(tx: Tx, scope: InboxScope, id: string, input: { at: Date; actorId: string }): Promise<boolean>;
}

/* ------------------------------------------------------------------------------------------------
 * Identidades do canal → um contato
 * ---------------------------------------------------------------------------------------------- */

export type ResolveChannelContactInput = {
  scope: InboxScope;
  channel: InboxChannel;
  externalId: string;
  displayName: string;
  email?: string | null;
  phone?: string | null;
  identities: readonly ChannelIdentityInput[];
  newContactId: string;
  at: Date;
};
export type ResolveChannelContactResult = {
  contact: ContactState;
  /** `revisar` = o aviso contradiz o que se sabe; nada foi juntado e a conferência ficou na trilha. */
  outcome: 'novo' | 'existente' | 'unido' | 'numero_reatribuido' | 'revisar';
};

const IDENTITY_ACTOR = 'sistema:identidade-canal';
const auditEvent = (scope: InboxScope, action: string, conversationId: string | undefined, metadata: Record<string, unknown>, at: Date): InboxAuditEvent => ({
  tenantId: scope.tenantId, companyId: scope.companyId, id: randomUUID(), ...(conversationId ? { conversationId } : {}), actorId: IDENTITY_ACTOR, action, metadata, createdAt: at,
});

/**
 * Acha (ou cria) o contato dono das identidades do aviso e guarda as que faltam. Quando telefone e BSUID chegam juntos e estavam
 * em contatos separados, junta os dois: as conversas passam ao contato que fica, cada uma com as suas etiquetas, responsável,
 * mensagens e trilha. A trilha leva só ids; telefone e BSUID nunca.
 */
export async function resolveChannelContact<Tx>(store: LinksStore<Tx>, tx: Tx, input: ResolveChannelContactInput): Promise<ResolveChannelContactResult> {
  const { scope, channel, at } = input;
  const given = input.identities.length > 0 ? input.identities : derivedIdentities(channel, input.externalId, input.phone);
  const phone = channelPhone(given.find((identity) => identity.kind === 'telefone')?.value) ?? undefined;
  const stable = given.find((identity) => isStableKind(identity.kind) && identity.value.trim() !== '');
  const strong: ChannelIdentityInput[] = [...(phone ? [{ kind: 'telefone' as const, value: phone }] : []), ...(stable ? [stable] : [])];
  const externalIds = [...new Set([input.externalId, ...(phone ? [phone, `+${phone}`] : []), ...(stable ? [stable.value] : [])])];
  await store.lockIdentities(tx, scope, channel, externalIds);
  const contacts = await settledContacts(store, tx, scope, channel, { identities: strong, externalIds });
  const plan = planContactResolution(contacts, { ...(phone ? { phone } : {}), ...(stable ? { stable: stable.value } : {}) });
  const byId = (id: string) => contacts.find((contact) => contact.id === id)!;

  const releasedPhones: string[] = [];
  for (const id of plan.release) releasedPhones.push(...await releasePhone(store, tx, byId(id), phone!, at));

  // Endereço que não é telefone nem BSUID conhecido: vale só o próprio endereço.
  let home = plan.homeId ? byId(plan.homeId) : strong.length === 0 ? contacts.find((contact) => contact.externalId === input.externalId) : undefined;
  const created = !home;
  if (!home) {
    const externalId = await store.externalIdTaken(tx, scope, channel, input.externalId) && stable ? stable.value : input.externalId;
    home = {
      ...scope, id: input.newContactId, channel, externalId, displayName: input.displayName.trim() || 'Contato',
      phone: phone && !plan.takePhone ? null : input.phone ?? null, partyId: null, partyLinkStatus: 'sem_vinculo', partyLinkedBy: null, partyLinkedAt: null, createdAt: at, identities: [],
    };
    const { identities: _none, ...row } = home;
    await store.insertContact(tx, { ...row, email: input.email ?? null });
  }
  for (const id of plan.merge) home = await mergeContacts(store, tx, home, byId(id), at);
  await persistDerived(store, tx, home, at);
  if (stable) await setIdentity(store, tx, home, stable, at);
  if (phone && plan.takePhone) await takePhone(store, tx, home, phone, input.phone ?? phone, at);
  if (releasedPhones.length > 0) {
    const owner = await store.identityOwner(tx, scope, channel, { kind: 'telefone', value: phone! });
    if (owner) for (const id of releasedPhones) await store.retireIdentity(tx, scope, id, { replacedBy: owner.id });
  }
  for (const otherId of plan.review) {
    if (await store.reviewRecorded(tx, scope, home.id, otherId)) continue;
    await store.audit(tx, auditEvent(scope, 'contact.identity_review', await store.latestConversationId(tx, scope, home.id), { channel, contactId: home.id, otherContactId: otherId }, at));
  }
  for (const username of given.filter((identity) => identity.kind === 'usuario' && identity.value.trim() !== '')) {
    // Nome de usuário muda de dono: serve para mostrar, nunca para achar a pessoa.
    const owner = await store.identityOwner(tx, scope, channel, username);
    if (owner && owner.contactId !== home.id) await store.retireIdentity(tx, scope, owner.id, { at });
    await setIdentity(store, tx, home, username, at);
  }
  const outcome = plan.review.length > 0 ? 'revisar' : plan.release.length > 0 ? 'numero_reatribuido' : plan.merge.length > 0 ? 'unido' : created ? 'novo' : 'existente';
  return { contact: (await store.contact(tx, scope, home.id))!, outcome };
}

/**
 * Troca avisada pelo provedor (número ou BSUID novo) para um contato já escolhido: a identidade antiga do mesmo tipo passa a
 * apontar a nova. `previous` cobre o contato que ainda não tinha identidade gravada.
 */
export async function replaceChannelIdentity<Tx>(store: LinksStore<Tx>, tx: Tx, input: {
  scope: InboxScope; channel: InboxChannel; contactId: string; previous?: readonly ChannelIdentityInput[]; next: readonly ChannelIdentityInput[]; at: Date;
}): Promise<void> {
  const contact = await store.contact(tx, input.scope, input.contactId, { lock: true });
  if (!contact) return;
  if (contact.identities.every((identity) => identity.id === undefined)) {
    contact.identities = [...(input.previous ?? [])];
    await persistDerived(store, tx, contact, input.at);
  }
  for (const identity of input.next) await setIdentity(store, tx, contact, identity, input.at);
}

/** Enquanto esperava a trava, outra transação pode ter juntado contatos: relê até o conjunto parar de mudar. */
async function settledContacts<Tx>(store: LinksStore<Tx>, tx: Tx, scope: InboxScope, channel: InboxChannel, input: Parameters<LinksStore<Tx>['contactsFor']>[3]): Promise<ContactState[]> {
  let seen = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const contacts = await store.contactsFor(tx, scope, channel, input);
    const ids = contacts.map((contact) => contact.id).join(',');
    if (attempt > 0 && ids === seen) return contacts;
    seen = ids;
  }
  throw new Error('INBOX_CONTACT_IDENTITY_UNSETTLED');
}

async function persistDerived<Tx>(store: LinksStore<Tx>, tx: Tx, contact: ContactState, at: Date): Promise<void> {
  for (const identity of contact.identities) {
    if (identity.id !== undefined) continue;
    const id = await store.addIdentity(tx, contact, { contactId: contact.id, channel: contact.channel, identity, source: 'derivada', at });
    if (id) identity.id = id;
  }
  contact.identities = contact.identities.filter((identity) => identity.id !== undefined);
}

/** Uma identidade ativa por tipo: a anterior do mesmo tipo vira histórico e aponta a nova. A que é de outro contato não é tomada. */
async function setIdentity<Tx>(store: LinksStore<Tx>, tx: Tx, contact: ContactState, identity: ChannelIdentityInput, at: Date): Promise<boolean> {
  if (contact.identities.some((known) => known.kind === identity.kind && known.value === identity.value)) return true;
  const id = await store.addIdentity(tx, contact, { contactId: contact.id, channel: contact.channel, identity, source: 'aviso', at });
  if (!id) return false;
  for (const old of contact.identities.filter((known) => known.kind === identity.kind)) await store.retireIdentity(tx, contact, old.id!, { at, replacedBy: id });
  contact.identities = [...contact.identities.filter((known) => known.kind !== identity.kind), { ...identity, id }];
  return true;
}

/** Como este telefone pode estar escrito no endereço do contato (o antigo pode ter máscara). */
const addressesOf = (contact: ContactState, phone: string) => [phone, `+${phone}`, ...(channelPhone(contact.externalId) === phone ? [contact.externalId] : [])];

async function takePhone<Tx>(store: LinksStore<Tx>, tx: Tx, contact: ContactState, phone: string, shown: string, at: Date): Promise<void> {
  const previous = phonesOf(contact).filter((value) => value !== phone);
  if (!await setIdentity(store, tx, contact, { kind: 'telefone', value: phone }, at)) return;
  const old = previous.flatMap((value) => addressesOf(contact, value));
  const patch: ContactPatch = {
    ...(channelPhone(contact.phone) === phone ? {} : { phone: shown }),
    // A mensagem sai para `external_id`: sem isto a resposta iria ao número antigo.
    ...(old.includes(contact.externalId) ? { externalId: phone } : {}),
  };
  if (Object.keys(patch).length > 0) await store.updateContact(tx, contact, contact.id, patch, at);
  if (old.length > 0) await store.clearConversationAddress(tx, contact, contact.id, old);
}

/**
 * O número agora é de outra pessoa. O contato antigo guarda conversa, cadastro e histórico, mas passa a responder só pelo próprio
 * BSUID: uma resposta na conversa antiga não chega a quem recebeu o número.
 */
async function releasePhone<Tx>(store: LinksStore<Tx>, tx: Tx, contact: ContactState, phone: string, at: Date): Promise<string[]> {
  await persistDerived(store, tx, contact, at);
  const released = contact.identities.filter((identity) => identity.kind === 'telefone' && identity.value === phone).map((identity) => identity.id!);
  for (const id of released) await store.retireIdentity(tx, contact, id, { at });
  const addresses = addressesOf(contact, phone);
  const own = stableOf(contact)[0]!;
  const patch: ContactPatch = {
    ...(channelPhone(contact.phone) === phone ? { phone: null } : {}),
    ...(addresses.includes(contact.externalId) ? { externalId: await store.externalIdTaken(tx, contact, contact.channel, own) ? `sem-numero:${contact.id}` : own } : {}),
  };
  if (Object.keys(patch).length > 0) await store.updateContact(tx, contact, contact.id, patch, at);
  await store.clearConversationAddress(tx, contact, contact.id, addresses);
  await store.audit(tx, auditEvent(contact, 'contact.phone_released', await store.latestConversationId(tx, contact, contact.id), { channel: contact.channel, contactId: contact.id }, at));
  return released;
}

/** Fica o contato que já tem telefone (é o endereço de resposta mais antigo e legível); empate, o mais antigo. */
async function mergeContacts<Tx>(store: LinksStore<Tx>, tx: Tx, left: ContactState, right: ContactState, at: Date): Promise<ContactState> {
  await persistDerived(store, tx, left, at);
  await persistDerived(store, tx, right, at);
  const rank = (contact: ContactState) => [phonesOf(contact).length > 0 ? 0 : 1, contact.createdAt.getTime()] as const;
  const [a, b] = [rank(left), rank(right)];
  const leftStays = a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : left.id < right.id;
  const [kept, absorbed] = leftStays ? [left, right] : [right, left];
  const link = strongerLink(kept, absorbed);
  const conversations = await store.moveContact(tx, kept, absorbed.id, kept.id);
  // O endereço do absorvido fica livre; ele continua guardado em inbox_contact_identities.
  await store.updateContact(tx, kept, absorbed.id, { mergedIntoId: kept.id, externalId: `unido:${absorbed.id}` }, at);
  if (link.partyLinkStatus !== kept.partyLinkStatus) await store.updateContact(tx, kept, kept.id, link, at);
  const metadata = { channel: kept.channel, contactId: kept.id, absorbedContactId: absorbed.id, reason: 'identidades_no_mesmo_aviso', partyLinkStatus: link.partyLinkStatus };
  for (const conversationId of conversations.length > 0 ? conversations : [undefined]) await store.audit(tx, auditEvent(kept, 'contact.merged', conversationId, metadata, at));
  return { ...kept, ...link, identities: [...kept.identities, ...absorbed.identities] };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const rowsOf = async (tx: DatabaseTransaction, query: SQL) => (await tx.execute(query)).rows as Row[];
const text = (value: unknown) => (typeof value === 'string' ? value : null);
const date = (value: unknown) => new Date(value as string | Date);
const dateOrNull = (value: unknown) => (value === null || value === undefined ? null : date(value));
const list = (values: readonly string[]) => sql.join(values.map((value) => sql`${value}`), sql`, `);
const inScope = (scope: InboxScope, alias?: string) => {
  const prefix = sql.raw(alias ? `${alias}.` : '');
  return sql`${prefix}tenant_id = ${scope.tenantId} AND ${prefix}company_id = ${scope.companyId}`;
};
const CONTACT = sql.raw(`c.id::text AS id, c.tenant_id, c.company_id, c.channel, c.external_id, c.display_name, c.phone, c.party_id::text AS party_id,
  c.party_link_status, c.party_linked_by, c.party_linked_at, c.created_at`);
const LINK = sql.raw('id::text AS id, conversation_id::text AS conversation_id, kind, target_id::text AS target_id, idempotency_key, created_at, created_by, unlinked_at, unlinked_by');

export class PostgresLinksStore implements LinksStore<DatabaseTransaction> {
  constructor(private readonly database?: Pick<DatabaseService, 'withTenantScope'>) {}

  transaction<T>(scope: InboxScope, work: (tx: DatabaseTransaction) => Promise<T>, businessUnitIds: readonly string[] = []): Promise<T> {
    if (!this.database) throw new Error('INBOX_LINKS_DATABASE_REQUIRED');
    return this.database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: [...businessUnitIds] }, work);
  }

  async lockIdentities(tx: DatabaseTransaction, scope: InboxScope, channel: InboxChannel, values: readonly string[]) {
    for (const value of [...new Set(values)].sort()) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope.tenantId}:${scope.companyId}:${channel}:${value}`}, 0))`);
    }
  }

  async contactsFor(tx: DatabaseTransaction, scope: InboxScope, channel: InboxChannel, input: { identities: readonly ChannelIdentityInput[]; externalIds: readonly string[] }) {
    const byIdentity = input.identities.map((identity) => sql`UNION SELECT i.contact_id FROM public.inbox_contact_identities AS i
      WHERE ${inScope(scope, 'i')} AND i.channel = ${channel} AND i.kind = ${identity.kind} AND i.value = ${identity.value} AND i.replaced_at IS NULL`);
    return this.withIdentities(tx, scope, await rowsOf(tx, sql`SELECT ${CONTACT} FROM public.inbox_contacts AS c
      WHERE ${inScope(scope, 'c')} AND c.channel = ${channel} AND c.merged_into_id IS NULL
        AND c.id IN (SELECT e.id FROM public.inbox_contacts AS e WHERE ${inScope(scope, 'e')} AND e.channel = ${channel} AND e.external_id IN (${list(input.externalIds)})
          ${sql.join(byIdentity, sql` `)})
      ORDER BY c.created_at, c.id FOR UPDATE OF c`));
  }

  async contact(tx: DatabaseTransaction, scope: InboxScope, id: string, options: { lock?: boolean } = {}) {
    if (!UUID.test(id)) return undefined;
    return (await this.withIdentities(tx, scope, await rowsOf(tx, sql`SELECT ${CONTACT} FROM public.inbox_contacts AS c
      WHERE ${inScope(scope, 'c')} AND c.id = ${id}::uuid AND c.merged_into_id IS NULL${options.lock ? sql` FOR UPDATE OF c` : sql``}`)))[0];
  }

  async contactPage(tx: DatabaseTransaction, scope: InboxScope, after: string | null, limit: number) {
    return this.withIdentities(tx, scope, await rowsOf(tx, sql`SELECT ${CONTACT} FROM public.inbox_contacts AS c
      WHERE ${inScope(scope, 'c')} AND c.merged_into_id IS NULL${after ? sql` AND c.id > ${after}::uuid` : sql``} ORDER BY c.id LIMIT ${limit}`));
  }

  async insertContact(tx: DatabaseTransaction, contact: Omit<ContactState, 'identities'> & { email: string | null }) {
    await tx.execute(sql`INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, email, phone, created_at, updated_at)
      VALUES (${contact.id}::uuid, ${contact.tenantId}, ${contact.companyId}, ${contact.channel}, ${contact.externalId}, ${contact.displayName}, ${contact.email}, ${contact.phone},
        ${contact.createdAt.toISOString()}, ${contact.createdAt.toISOString()})`);
  }

  async updateContact(tx: DatabaseTransaction, scope: InboxScope, id: string, patch: ContactPatch, at: Date) {
    const stamp = at.toISOString();
    const sets: SQL[] = [sql`updated_at = ${stamp}`];
    if (patch.externalId !== undefined) sets.push(sql`external_id = ${patch.externalId}`);
    if (patch.phone !== undefined) sets.push(sql`phone = ${patch.phone}`);
    if (patch.partyId !== undefined) sets.push(sql`party_id = ${patch.partyId}::uuid`);
    if (patch.partyLinkStatus !== undefined) sets.push(sql`party_link_status = ${patch.partyLinkStatus}`);
    if (patch.partyLinkedBy !== undefined) sets.push(sql`party_linked_by = ${patch.partyLinkedBy}`);
    if (patch.partyLinkedAt !== undefined) sets.push(sql`party_linked_at = ${patch.partyLinkedAt?.toISOString() ?? null}`);
    if (patch.mergedIntoId !== undefined) sets.push(sql`merged_into_id = ${patch.mergedIntoId}::uuid`, sql`merged_at = ${stamp}`);
    await tx.execute(sql`UPDATE public.inbox_contacts SET ${sql.join(sets, sql`, `)} WHERE ${inScope(scope)} AND id = ${id}::uuid`);
  }

  async externalIdTaken(tx: DatabaseTransaction, scope: InboxScope, channel: InboxChannel, externalId: string) {
    return (await rowsOf(tx, sql`SELECT 1 AS taken FROM public.inbox_contacts WHERE ${inScope(scope)} AND channel = ${channel} AND external_id = ${externalId}`)).length > 0;
  }

  async identityOwner(tx: DatabaseTransaction, scope: InboxScope, channel: InboxChannel, identity: ChannelIdentityInput) {
    const row = (await rowsOf(tx, sql`SELECT id::text AS id, contact_id::text AS contact_id FROM public.inbox_contact_identities
      WHERE ${inScope(scope)} AND channel = ${channel} AND kind = ${identity.kind} AND value = ${identity.value} AND replaced_at IS NULL`))[0];
    return row ? { id: String(row.id), contactId: String(row.contact_id) } : undefined;
  }

  async addIdentity(tx: DatabaseTransaction, scope: InboxScope, input: { contactId: string; channel: InboxChannel; identity: ChannelIdentityInput; source: IdentitySource; at: Date }) {
    return text((await rowsOf(tx, sql`INSERT INTO public.inbox_contact_identities (tenant_id, company_id, contact_id, channel, kind, value, source, created_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.contactId}::uuid, ${input.channel}, ${input.identity.kind}, ${input.identity.value}, ${input.source}, ${input.at.toISOString()})
      ON CONFLICT DO NOTHING RETURNING id::text AS id`))[0]?.id) ?? undefined;
  }

  async retireIdentity(tx: DatabaseTransaction, scope: InboxScope, id: string, input: { at?: Date; replacedBy?: string }) {
    await tx.execute(sql`UPDATE public.inbox_contact_identities SET replaced_at = COALESCE(replaced_at, ${input.at?.toISOString() ?? null}::timestamptz),
      replaced_by = COALESCE(${input.replacedBy ?? null}::uuid, replaced_by) WHERE ${inScope(scope)} AND id = ${id}::uuid`);
  }

  async phoneHeldByOther(tx: DatabaseTransaction, scope: InboxScope, channel: InboxChannel, value: string, contactId: string) {
    return (await rowsOf(tx, sql`SELECT 1 AS held FROM public.inbox_contact_identities
      WHERE ${inScope(scope)} AND channel = ${channel} AND kind = 'telefone' AND value = ${value} AND replaced_at IS NOT NULL AND contact_id <> ${contactId}::uuid LIMIT 1`)).length > 0;
  }

  async moveContact(tx: DatabaseTransaction, scope: InboxScope, fromId: string, toId: string) {
    await tx.execute(sql`UPDATE public.inbox_contact_identities SET contact_id = ${toId}::uuid WHERE ${inScope(scope)} AND contact_id = ${fromId}::uuid`);
    await tx.execute(sql`UPDATE public.inbox_contacts SET merged_into_id = ${toId}::uuid WHERE ${inScope(scope)} AND merged_into_id = ${fromId}::uuid`);
    const conversations = await rowsOf(tx, sql`SELECT id::text AS id FROM public.inbox_conversations
      WHERE ${inScope(scope)} AND contact_id IN (${fromId}::uuid, ${toId}::uuid) ORDER BY id FOR NO KEY UPDATE`);
    await tx.execute(sql`UPDATE public.inbox_conversations SET contact_id = ${toId}::uuid WHERE ${inScope(scope)} AND contact_id = ${fromId}::uuid`);
    return conversations.map((row) => String(row.id));
  }

  async clearConversationAddress(tx: DatabaseTransaction, scope: InboxScope, contactId: string, addresses: readonly string[]) {
    await tx.execute(sql`UPDATE public.inbox_conversations SET provider_conversation_id = NULL
      WHERE ${inScope(scope)} AND contact_id = ${contactId}::uuid AND provider_conversation_id IN (${list(addresses)})`);
  }

  async latestConversationId(tx: DatabaseTransaction, scope: InboxScope, contactId: string) {
    return text((await rowsOf(tx, sql`SELECT id::text AS id FROM public.inbox_conversations WHERE ${inScope(scope)} AND contact_id = ${contactId}::uuid
      ORDER BY (status = 'resolved'), updated_at DESC, id LIMIT 1`))[0]?.id) ?? undefined;
  }

  async reviewRecorded(tx: DatabaseTransaction, scope: InboxScope, contactId: string, otherContactId: string) {
    return (await rowsOf(tx, sql`SELECT 1 AS seen FROM public.inbox_audit_events WHERE ${inScope(scope)} AND action = 'contact.identity_review'
      AND metadata->>'contactId' = ${contactId} AND metadata->>'otherContactId' = ${otherContactId} LIMIT 1`)).length > 0;
  }

  async audit(tx: DatabaseTransaction, event: InboxAuditEvent) {
    await tx.execute(sql`INSERT INTO public.inbox_audit_events (id, tenant_id, company_id, conversation_id, actor_id, action, metadata, created_at)
      VALUES (${event.id}::uuid, ${event.tenantId}, ${event.companyId}, ${event.conversationId ?? null}::uuid, ${event.actorId}, ${event.action}, ${JSON.stringify(event.metadata)}::jsonb, ${event.createdAt.toISOString()})`);
  }

  async events(tx: DatabaseTransaction, scope: InboxScope, conversationId: string, actions: readonly string[], limit: number): Promise<InboxAuditEvent[]> {
    return (await rowsOf(tx, sql`SELECT id::text AS id, actor_id, action, metadata, created_at FROM public.inbox_audit_events
      WHERE ${inScope(scope)} AND conversation_id = ${conversationId}::uuid AND action IN (${list(actions)}) ORDER BY created_at DESC, id LIMIT ${limit}`)).map((row) => ({
      tenantId: scope.tenantId, companyId: scope.companyId, id: String(row.id), conversationId, actorId: String(row.actor_id), action: String(row.action),
      metadata: (row.metadata ?? {}) as Record<string, unknown>, createdAt: date(row.created_at),
    }));
  }

  async conversation(tx: DatabaseTransaction, scope: InboxScope, id: string, options: { lock?: boolean } = {}) {
    if (!UUID.test(id)) return undefined;
    const row = (await rowsOf(tx, sql`SELECT id::text AS id, contact_id::text AS contact_id, assignee_actor_id FROM public.inbox_conversations
      WHERE ${inScope(scope)} AND id = ${id}::uuid${options.lock ? sql` FOR UPDATE` : sql``}`))[0];
    return row ? { id: String(row.id), contactId: text(row.contact_id), assigneeActorId: text(row.assignee_actor_id) } : undefined;
  }

  async party(tx: DatabaseTransaction, scope: InboxScope, id: string) {
    if (!UUID.test(id)) return undefined;
    const row = (await rowsOf(tx, sql`SELECT id::text AS id, name, roles, owner_id, active, anonymized_at IS NOT NULL AS anonymized, deleted_at IS NOT NULL AS deleted
      FROM public.parties WHERE ${inScope(scope)} AND id = ${id}::uuid`))[0];
    return row ? {
      id: String(row.id), name: String(row.name), roles: row.roles as PartyRole[], ownerId: String(row.owner_id), active: row.active === true,
      anonymized: row.anonymized === true, deleted: row.deleted === true,
    } : undefined;
  }

  /** Acha pelos 8 dígitos finais (com índice) e confere o número inteiro com a mesma regra do contato. */
  async partiesByPhone(tx: DatabaseTransaction, scope: InboxScope, keys: PhoneKeys): Promise<PartyPhoneCandidate[]> {
    if (!keys.exact) return [];
    const tail = keys.exact.slice(-8);
    const rows = await rowsOf(tx, sql`SELECT p.id::text AS id, p.name, p.roles, p.owner_id, p.active, p.document_kind, p.document_value,
        pg_catalog.jsonb_build_array(p.phone, p.mobile) || COALESCE((SELECT pg_catalog.jsonb_agg(pc.phone) FROM public.party_contacts AS pc
          WHERE pc.tenant_id = p.tenant_id AND pc.company_id = p.company_id AND pc.party_id = p.id AND pc.deleted_at IS NULL AND pc.phone IS NOT NULL), '[]'::jsonb) AS phones
      FROM public.parties AS p
      WHERE ${inScope(scope, 'p')} AND p.deleted_at IS NULL AND p.anonymized_at IS NULL AND p.id IN (
        SELECT s.id FROM public.parties AS s WHERE ${inScope(scope, 's')} AND s.deleted_at IS NULL AND s.search_text LIKE ${`%${tail}%`}
        UNION SELECT t.party_id FROM public.party_contacts AS t WHERE ${inScope(scope, 't')} AND t.deleted_at IS NULL AND t.phone IS NOT NULL
          AND pg_catalog."right"(pg_catalog.regexp_replace(t.phone, '[^0-9]'::text, ''::text, 'g'::text), 8) = ${tail})
      ORDER BY p.name, p.id`);
    return rows.flatMap((row) => {
      const match = phoneMatch(keys, row.phones as Array<string | null>);
      const kind = row.document_kind;
      return match ? [{
        partyId: String(row.id), name: String(row.name), roles: row.roles as PartyRole[], ownerId: String(row.owner_id), active: row.active === true, match,
        document: (kind === 'cpf' || kind === 'cnpj') && text(row.document_value) ? { kind, value: String(row.document_value) } : null,
      }] : [];
    });
  }

  async target(tx: DatabaseTransaction, scope: InboxScope, kind: ConversationTargetKind, id: string): Promise<ConversationTarget | undefined> {
    if (!UUID.test(id)) return undefined;
    const base = { kind, id: id.toLowerCase(), pdv: false, unitId: null, costCenterIds: [], bankAccountId: null };
    if (kind === 'oportunidade') {
      const row = (await rowsOf(tx, sql`SELECT owner_id FROM public.crm_opportunities WHERE ${inScope(scope)} AND id = ${id}::uuid AND deleted_at IS NULL`))[0];
      return row && { ...base, ownerId: text(row.owner_id) };
    }
    if (kind === 'cobranca') {
      const row = (await rowsOf(tx, sql`SELECT i.owner_id, i.expected_bank_account_id::text AS bank_account_id, d.origin, d.origin_ref,
          ARRAY(SELECT a.cost_center_id::text FROM public.fin_allocations AS a WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id ORDER BY a.line) AS cost_center_ids
        FROM public.fin_charges AS c
        JOIN public.fin_installments AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
        WHERE ${inScope(scope, 'c')} AND c.id = ${id}::uuid`))[0];
      return row && {
        ...base, ownerId: text(row.owner_id), bankAccountId: text(row.bank_account_id), costCenterIds: row.cost_center_ids as Array<string | null>,
        // Convenção do caixa: origin_ref = <venda> ou <venda>:<pagamento>.
        ...(row.origin === 'pdv' ? await this.posUnit(tx, scope, text(row.origin_ref)?.split(':')[0] ?? null) : {}),
      };
    }
    if (kind === 'nota') {
      const row = (await rowsOf(tx, sql`SELECT f.origin_owner_id, (SELECT o.pos_sale_id::text FROM public.fiscal_document_origins AS o
          WHERE o.tenant_id = f.tenant_id AND o.company_id = f.company_id AND o.fiscal_document_id = f.id) AS pos_sale_id, f.origin_kind, f.origin_id
        FROM public.fiscal_documents AS f WHERE f.tenant_id::text = ${scope.tenantId} AND f.company_id::text = ${scope.companyId} AND f.id = ${id}::uuid`))[0];
      if (!row) return undefined;
      const posSaleId = text(row.pos_sale_id) ?? (row.origin_kind === 'pdv' ? text(row.origin_id) : null);
      return { ...base, ownerId: text(row.origin_owner_id), ...(posSaleId ? await this.posUnit(tx, scope, posSaleId) : {}) };
    }
    const row = (await rowsOf(tx, sql`SELECT owner_id, origin, internal_notes FROM public.sales_documents WHERE ${inScope(scope)} AND id = ${id}::uuid AND kind = ${kind} AND deleted_at IS NULL`))[0];
    return row && { ...base, ownerId: text(row.owner_id), ...(row.origin === 'pdv' ? await this.posUnit(tx, scope, readPosMirrorMarker(text(row.internal_notes))) : {}) };
  }

  /** Unidade da venda do caixa. O RLS de pos_sales esconde a unidade fora do acesso: sem linha, `undefined` (falha fechada). */
  private async posUnit(tx: DatabaseTransaction, scope: InboxScope, posSaleId: string | null): Promise<Pick<ConversationTarget, 'pdv' | 'unitId'>> {
    const row = posSaleId && UUID.test(posSaleId)
      ? (await rowsOf(tx, sql`SELECT business_unit_id::text AS unit_id FROM public.pos_sales WHERE ${inScope(scope)} AND id = ${posSaleId}::uuid`))[0]
      : undefined;
    return { pdv: true, unitId: row ? text(row.unit_id) : undefined };
  }

  async links(tx: DatabaseTransaction, scope: InboxScope, conversationId: string) {
    return (await rowsOf(tx, sql`SELECT ${LINK} FROM public.inbox_conversation_links WHERE ${inScope(scope)} AND conversation_id = ${conversationId}::uuid ORDER BY created_at, id`)).map(toLink);
  }

  async linkByKey(tx: DatabaseTransaction, scope: InboxScope, idempotencyKey: string) {
    return (await rowsOf(tx, sql`SELECT ${LINK} FROM public.inbox_conversation_links WHERE ${inScope(scope)} AND idempotency_key = ${idempotencyKey}`)).map(toLink)[0];
  }

  async insertLink(tx: DatabaseTransaction, scope: InboxScope, link: ConversationLink) {
    return (await rowsOf(tx, sql`INSERT INTO public.inbox_conversation_links (id, tenant_id, company_id, conversation_id, kind, target_id, idempotency_key, created_at, created_by)
      VALUES (${link.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${link.conversationId}::uuid, ${link.kind}, ${link.targetId}::uuid, ${link.idempotencyKey}, ${link.createdAt.toISOString()}, ${link.createdBy})
      ON CONFLICT DO NOTHING RETURNING ${LINK}`)).map(toLink)[0];
  }

  async closeLink(tx: DatabaseTransaction, scope: InboxScope, id: string, input: { at: Date; actorId: string }) {
    return (await rowsOf(tx, sql`UPDATE public.inbox_conversation_links SET unlinked_at = ${input.at.toISOString()}, unlinked_by = ${input.actorId}
      WHERE ${inScope(scope)} AND id = ${id}::uuid AND unlinked_at IS NULL RETURNING id`)).length === 1;
  }

  /** Contato sem nenhuma identidade gravada (código antigo): valem as do endereço. Com histórico, valem só as ativas. */
  private async withIdentities(tx: DatabaseTransaction, scope: InboxScope, contacts: Row[]): Promise<ContactState[]> {
    if (contacts.length === 0) return [];
    const found = await rowsOf(tx, sql`SELECT id::text AS id, contact_id::text AS contact_id, kind, value, replaced_at IS NULL AS active FROM public.inbox_contact_identities
      WHERE ${inScope(scope)} AND contact_id IN (${sql.join(contacts.map((row) => sql`${row.id}::uuid`), sql`, `)}) ORDER BY created_at, id`);
    return contacts.map((row) => {
      const own = found.filter((identity) => identity.contact_id === row.id);
      const channel = row.channel as InboxChannel;
      const identities: ContactIdentity[] = own.length === 0
        ? derivedIdentities(channel, String(row.external_id), text(row.phone))
        : own.filter((identity) => identity.active === true).map((identity) => ({ id: String(identity.id), kind: identity.kind as ContactIdentity['kind'], value: String(identity.value) }));
      return {
        tenantId: String(row.tenant_id), companyId: String(row.company_id), id: String(row.id), channel, externalId: String(row.external_id), displayName: String(row.display_name),
        phone: text(row.phone), partyId: text(row.party_id), partyLinkStatus: row.party_link_status as ContactState['partyLinkStatus'], partyLinkedBy: text(row.party_linked_by),
        partyLinkedAt: dateOrNull(row.party_linked_at), createdAt: date(row.created_at), identities,
      };
    });
  }
}

function toLink(row: Row): ConversationLink {
  return {
    id: String(row.id), conversationId: String(row.conversation_id), kind: row.kind as ConversationTargetKind, targetId: String(row.target_id), idempotencyKey: String(row.idempotency_key),
    createdAt: date(row.created_at), createdBy: String(row.created_by), unlinkedAt: dateOrNull(row.unlinked_at), unlinkedBy: text(row.unlinked_by),
  };
}
