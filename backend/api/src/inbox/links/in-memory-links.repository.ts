import { randomUUID } from 'node:crypto';

import { derivedIdentities, phoneMatch } from './contact-match.js';

import type { PartyDocument } from '../../parties/index.js';
import type { InboxAuditEvent, InboxChannel, InboxScope } from '../inbox.types.js';
import type { ChannelIdentityInput, ContactState, PartyPhoneCandidate, PhoneKeys } from './contact-match.js';
import type { ContactPatch, ConversationLink, ConversationTarget, ConversationTargetKind, IdentitySource, LinkedConversation, LinkedParty, LinksStore } from './links.repository.js';

type StoredContact = Omit<ContactState, 'identities'> & { mergedIntoId: string | null };
type StoredIdentity = InboxScope & ChannelIdentityInput & { id: string; contactId: string; channel: InboxChannel; source: IdentitySource; replacedAt: Date | null; replacedBy: string | null };
type StoredConversation = InboxScope & LinkedConversation & { channel: InboxChannel; providerConversationId: string | null; updatedAt: Date };
type StoredParty = InboxScope & LinkedParty & { phones: string[]; document: PartyDocument | null };
type StoredTarget = InboxScope & Omit<ConversationTarget, 'unitId'> & { unitId: string | null };

/** F7-A1: a mesma porta na memória (testes e app de teste). Uma transação por vez; a que falha desfaz tudo. */
export class InMemoryLinksStore implements LinksStore<undefined> {
  contacts: StoredContact[] = [];
  identities: StoredIdentity[] = [];
  conversations: StoredConversation[] = [];
  parties: StoredParty[] = [];
  targets: StoredTarget[] = [];
  storedLinks: Array<InboxScope & ConversationLink> = [];
  trail: InboxAuditEvent[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  transaction<T>(_scope: InboxScope, work: (tx: undefined) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const before = structuredClone([this.contacts, this.identities, this.conversations, this.storedLinks, this.trail] as const);
      try {
        return await work(undefined);
      } catch (error) {
        [this.contacts, this.identities, this.conversations, this.storedLinks, this.trail] = before;
        throw error;
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async lockIdentities() { /* As transações da memória já rodam em fila. */ }

  async contactsFor(_tx: undefined, scope: InboxScope, channel: InboxChannel, input: { identities: readonly ChannelIdentityInput[]; externalIds: readonly string[] }) {
    return this.active(scope).filter((contact) => contact.channel === channel && (input.externalIds.includes(contact.externalId)
      || input.identities.some((wanted) => this.identities.some((identity) => identity.contactId === contact.id && !identity.replacedAt && identity.kind === wanted.kind && identity.value === wanted.value))))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
  }

  async contact(_tx: undefined, scope: InboxScope, id: string) {
    return this.active(scope).find((contact) => contact.id === id);
  }

  async contactPage(_tx: undefined, scope: InboxScope, after: string | null, limit: number) {
    return this.active(scope).sort((a, b) => (a.id < b.id ? -1 : 1)).filter((contact) => after === null || contact.id > after).slice(0, limit);
  }

  async insertContact(_tx: undefined, { email: _email, ...contact }: Omit<ContactState, 'identities'> & { email: string | null }) {
    this.contacts.push({ ...contact, mergedIntoId: null });
  }

  async updateContact(_tx: undefined, scope: InboxScope, id: string, patch: ContactPatch) {
    Object.assign(this.contacts.find((contact) => same(contact, scope) && contact.id === id)!, patch);
  }

  async externalIdTaken(_tx: undefined, scope: InboxScope, channel: InboxChannel, externalId: string) {
    return this.contacts.some((contact) => same(contact, scope) && contact.channel === channel && contact.externalId === externalId);
  }

  async identityOwner(_tx: undefined, scope: InboxScope, channel: InboxChannel, wanted: ChannelIdentityInput) {
    return this.identities.find((identity) => same(identity, scope) && identity.channel === channel && !identity.replacedAt && identity.kind === wanted.kind && identity.value === wanted.value);
  }

  async addIdentity(tx: undefined, scope: InboxScope, input: { contactId: string; channel: InboxChannel; identity: ChannelIdentityInput; source: IdentitySource }) {
    if (await this.identityOwner(tx, scope, input.channel, input.identity)) return undefined;
    const id = randomUUID();
    this.identities.push({
      tenantId: scope.tenantId, companyId: scope.companyId, id, contactId: input.contactId, channel: input.channel, kind: input.identity.kind, value: input.identity.value,
      source: input.source, replacedAt: null, replacedBy: null,
    });
    return id;
  }

  async retireIdentity(_tx: undefined, scope: InboxScope, id: string, input: { at?: Date; replacedBy?: string }) {
    const identity = this.identities.find((row) => same(row, scope) && row.id === id)!;
    identity.replacedAt ??= input.at ?? null;
    identity.replacedBy = input.replacedBy ?? identity.replacedBy;
  }

  async phoneHeldByOther(_tx: undefined, scope: InboxScope, channel: InboxChannel, value: string, contactId: string) {
    return this.identities.some((row) => same(row, scope) && row.channel === channel && row.kind === 'telefone' && row.value === value && row.replacedAt !== null && row.contactId !== contactId);
  }

  async moveContact(_tx: undefined, scope: InboxScope, fromId: string, toId: string) {
    for (const row of [...this.identities, ...this.conversations]) if (same(row, scope) && row.contactId === fromId) row.contactId = toId;
    for (const contact of this.contacts) if (same(contact, scope) && contact.mergedIntoId === fromId) contact.mergedIntoId = toId;
    return this.conversations.filter((row) => same(row, scope) && row.contactId === toId).map((row) => row.id);
  }

  async clearConversationAddress(_tx: undefined, scope: InboxScope, contactId: string, addresses: readonly string[]) {
    for (const row of this.conversations) {
      if (same(row, scope) && row.contactId === contactId && row.providerConversationId && addresses.includes(row.providerConversationId)) row.providerConversationId = null;
    }
  }

  async latestConversationId(_tx: undefined, scope: InboxScope, contactId: string) {
    return this.conversations.filter((row) => same(row, scope) && row.contactId === contactId).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0]?.id;
  }

  async reviewRecorded(_tx: undefined, scope: InboxScope, contactId: string, otherContactId: string) {
    return this.trail.some((event) => same(event, scope) && event.action === 'contact.identity_review' && event.metadata.contactId === contactId && event.metadata.otherContactId === otherContactId);
  }

  async audit(_tx: undefined, event: InboxAuditEvent) {
    this.trail.push(structuredClone(event));
  }

  async events(_tx: undefined, scope: InboxScope, conversationId: string, actions: readonly string[], limit: number) {
    return structuredClone(this.trail.filter((event) => same(event, scope) && event.conversationId === conversationId && actions.includes(event.action))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit));
  }

  async conversation(_tx: undefined, scope: InboxScope, id: string) {
    return this.conversations.find((row) => same(row, scope) && row.id === id);
  }

  async party(_tx: undefined, scope: InboxScope, id: string) {
    return this.parties.find((row) => same(row, scope) && row.id === id);
  }

  async partiesByPhone(_tx: undefined, scope: InboxScope, keys: PhoneKeys): Promise<PartyPhoneCandidate[]> {
    return this.parties.filter((row) => same(row, scope) && !row.deleted && !row.anonymized).flatMap((row) => {
      const match = phoneMatch(keys, row.phones);
      return match ? [{ partyId: row.id, name: row.name, roles: row.roles, ownerId: row.ownerId, active: row.active, document: row.document, match }] : [];
    }).sort((a, b) => (a.name + a.partyId < b.name + b.partyId ? -1 : 1));
  }

  async target(_tx: undefined, scope: InboxScope, kind: ConversationTargetKind, id: string) {
    return this.targets.find((row) => same(row, scope) && row.kind === kind && row.id === id);
  }

  async links(_tx: undefined, scope: InboxScope, conversationId: string) {
    return structuredClone(this.storedLinks.filter((row) => same(row, scope) && row.conversationId === conversationId));
  }

  async linkByKey(_tx: undefined, scope: InboxScope, idempotencyKey: string) {
    return structuredClone(this.storedLinks.find((row) => same(row, scope) && row.idempotencyKey === idempotencyKey));
  }

  async insertLink(_tx: undefined, scope: InboxScope, link: ConversationLink) {
    if (this.storedLinks.some((row) => same(row, scope) && (row.idempotencyKey === link.idempotencyKey
      || (!row.unlinkedAt && row.conversationId === link.conversationId && row.kind === link.kind && row.targetId === link.targetId)))) return undefined;
    this.storedLinks.push({ ...link, tenantId: scope.tenantId, companyId: scope.companyId });
    return structuredClone(link);
  }

  async closeLink(_tx: undefined, scope: InboxScope, id: string, input: { at: Date; actorId: string }) {
    const row = this.storedLinks.find((link) => same(link, scope) && link.id === id && !link.unlinkedAt);
    if (row) Object.assign(row, { unlinkedAt: input.at, unlinkedBy: input.actorId });
    return row !== undefined;
  }

  private active(scope: InboxScope): ContactState[] {
    return this.contacts.filter((contact) => same(contact, scope) && !contact.mergedIntoId).map(({ mergedIntoId: _merged, ...contact }) => {
      const own = this.identities.filter((identity) => identity.contactId === contact.id);
      return {
        ...contact,
        identities: own.length === 0 ? derivedIdentities(contact.channel, contact.externalId, contact.phone)
          : own.filter((identity) => !identity.replacedAt).map(({ id, kind, value }) => ({ id, kind, value })),
      };
    });
  }
}

const same = (left: InboxScope, right: InboxScope) => left.tenantId === right.tenantId && left.companyId === right.companyId;
