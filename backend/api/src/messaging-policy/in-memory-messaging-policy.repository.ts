import { derivedIdentities } from '../inbox/links/contact-match.js';
import { buildSubject, canonicalPhone, partyPhone } from './consent.repository.js';
import { TEMPLATE_REMOVED } from './templates.repository.js';

import type { ConsentEvent, ConsentState, ConsentSubject, InboundMessageRow, MessagingConsentRepository, MessagingScope, NewConsentEvent, RawIdentity } from './consent.repository.js';
import type { MessagingChannel } from './policy.js';
import type { MessagingTemplate, MessagingTemplatesRepository, RemoteTemplate, SnapshotMark } from './templates.repository.js';

export type MemoryContact = MessagingScope & { id: string; channel: MessagingChannel; externalId: string; phone: string | null; partyId: string | null; mergedIntoId: string | null; assignees: string[] };
export type MemoryMessagingTx = { readonly memory: true };

const same = (scope: MessagingScope) => (row: MessagingScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;

/** F7-A3: para os testes. As regras são as do Postgres (`buildSubject`, `consentStatus`, `decideSend`); aqui só mudam as buscas. */
export class InMemoryMessagingPolicyRepository implements MessagingConsentRepository<MemoryMessagingTx>, MessagingTemplatesRepository<MemoryMessagingTx> {
  readonly contacts: MemoryContact[] = [];
  readonly identities: Array<MessagingScope & RawIdentity & { contactId: string; replaced: boolean }> = [];
  readonly parties: Array<MessagingScope & { id: string; phone: string | null; ownerId: string; active: boolean; dunningOptedOut: boolean; dunningChannels: string[] | null }> = [];
  readonly messages: Array<MessagingScope & { id: string; contactId: string; channel: MessagingChannel; direction: string; kind: string; body: string; createdAt: Date }> = [];
  /** `mark`: o microssegundo que a coluna do banco guarda e `syncedAt` corta. */
  readonly templates: Array<MessagingScope & MessagingTemplate & { mark?: SnapshotMark }> = [];
  readonly events: Array<MessagingScope & ConsentEvent & { idempotencyKey: string }> = [];
  clock: () => Date = () => new Date();
  private readonly current = new Map<string, ConsentState>();
  private queue: Promise<unknown> = Promise.resolve();
  private lastMark = { millisecond: '', sequence: 0 };

  /** Uma de cada vez, como a trava do banco. */
  transaction<T>(_scope: MessagingScope, work: (tx: MemoryMessagingTx) => Promise<T>): Promise<T> {
    const result = this.queue.then(() => work({ memory: true }));
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** O que a junção de contatos da A1 faz: identidades e conversas passam ao que fica; o outro aponta para ele. */
  merge(fromId: string, toId: string): void {
    this.contacts.find((row) => row.id === fromId)!.mergedIntoId = toId;
    for (const row of [...this.identities, ...this.messages]) if (row.contactId === fromId) row.contactId = toId;
  }

  /** O número passou a outra pessoa. */
  releaseIdentity(contactId: string, kind: string, value: string): void {
    for (const row of this.identities) if (row.contactId === contactId && row.kind === kind && row.value === value) row.replaced = true;
    const contact = this.contacts.find((row) => row.id === contactId)!;
    if (contact.externalId === value) contact.externalId = this.identities.find((row) => row.contactId === contactId && !row.replaced)?.value ?? contactId;
    contact.phone = null;
  }

  async now(): Promise<Date> {
    return this.clock();
  }

  async contactSubject(_tx: MemoryMessagingTx, scope: MessagingScope, contactId: string): Promise<ConsentSubject | null> {
    let root = this.contacts.filter(same(scope)).find((row) => row.id === contactId);
    while (root?.mergedIntoId) root = this.contacts.find((row) => row.id === root!.mergedIntoId);
    if (!root) return null;
    const contactIds = this.family([root.id]);
    return this.subject(scope, { contactId: root.id, partyId: root.partyId, contactIds, identities: this.identitiesOf(contactIds), ownerId: null });
  }

  async partySubject(_tx: MemoryMessagingTx, scope: MessagingScope, partyId: string, phone?: string): Promise<ConsentSubject | null> {
    const party = this.parties.filter(same(scope)).find((row) => row.id === partyId && row.active);
    if (!party) return null;
    const target = partyPhone(phone ?? party.phone);
    const identities = target ? [{ kind: 'telefone', value: target }] : [];
    const contactIds = this.family(this.holders(scope, identities, []).filter((row) => row.partyId === partyId).map((row) => row.id));
    return this.subject(scope, { contactId: null, partyId, contactIds, identities, ownerId: party.ownerId });
  }

  private subject(scope: MessagingScope, input: { contactId: string | null; partyId: string | null; contactIds: string[]; identities: RawIdentity[]; ownerId: string | null }): ConsentSubject {
    const siblings = input.partyId ? this.family(this.contacts.filter(same(scope)).filter((row) => row.partyId === input.partyId && !input.contactIds.includes(row.id)).map((row) => row.id)) : [];
    return buildSubject(scope, {
      ...input, livingIds: this.contacts.filter((row) => input.contactIds.includes(row.id) && !row.mergedIntoId).map((row) => row.id), holders: this.family(this.holders(scope, input.identities, input.contactIds).map((row) => row.id)), siblings: { contactIds: siblings, identities: this.identitiesOf(siblings) },
      assignees: this.contacts.filter((row) => input.contactIds.includes(row.id)).flatMap((row) => row.assignees),
    });
  }

  private family(ids: string[]): string[] {
    const children = this.contacts.filter((row) => row.mergedIntoId !== null && ids.includes(row.mergedIntoId) && !ids.includes(row.id)).map((row) => row.id);
    return children.length === 0 ? ids : this.family([...ids, ...children]);
  }

  private identitiesOf(contactIds: string[]): RawIdentity[] {
    return [
      ...this.identities.filter((row) => !row.replaced && contactIds.includes(row.contactId)).map(({ kind, value }) => ({ kind, value })),
      ...this.contacts.filter((row) => contactIds.includes(row.id) && !row.mergedIntoId).flatMap((row) => derivedIdentities(row.channel, row.externalId, row.phone)),
    ];
  }

  private holders(scope: MessagingScope, identities: RawIdentity[], except: string[]): MemoryContact[] {
    const keyOf = (row: RawIdentity) => (row.kind === 'telefone' ? `telefone:${canonicalPhone(row.value) ?? row.value}` : `${row.kind}:${row.value}`);
    const wanted = new Set(identities.filter((row) => row.kind === 'telefone' || row.kind === 'bsuid').map(keyOf));
    return this.contacts.filter(same(scope)).filter((row) => !row.mergedIntoId && !except.includes(row.id) && this.identitiesOf([row.id]).some((identity) => wanted.has(keyOf(identity))));
  }

  async lock(): Promise<void> {}

  async findEventByKey(_tx: MemoryMessagingTx, scope: MessagingScope, idempotencyKey: string): Promise<ConsentEvent | null> {
    return this.events.filter(same(scope)).find((row) => row.idempotencyKey === idempotencyKey) ?? null;
  }

  async append(_tx: MemoryMessagingTx, scope: MessagingScope, input: NewConsentEvent): Promise<ConsentEvent> {
    const { subjectHashes, ...event } = input;
    const row = { ...scope, ...event, recordedAt: this.clock() };
    this.events.push(row);
    for (const subjectHash of subjectHashes) {
      this.current.set(`${subjectHash}:${event.purpose}`, { subjectHash, purpose: event.purpose, status: event.action, seq: this.events.length, occurredAt: event.occurredAt, byWord: event.origin === 'palavra' });
    }
    return row;
  }

  async states(_tx: MemoryMessagingTx, _scope: MessagingScope, hashes: readonly string[]): Promise<ConsentState[]> {
    return [...this.current.values()].filter((state) => hashes.includes(state.subjectHash));
  }

  async listEvents(_tx: MemoryMessagingTx, scope: MessagingScope, subject: ConsentSubject, limit: number): Promise<ConsentEvent[]> {
    return this.events.filter(same(scope)).filter((row) => (row.contactId !== null && subject.contactIds.includes(row.contactId)) || (subject.contactId === null && row.partyId === subject.partyId)).reverse().slice(0, limit);
  }

  async lastInboundAt(_tx: MemoryMessagingTx, scope: MessagingScope, contactIds: readonly string[], channel: MessagingChannel): Promise<Date | null> {
    const now = this.clock().getTime();
    const times = this.messages.filter(same(scope)).filter((row) => contactIds.includes(row.contactId) && row.channel === channel && row.direction === 'inbound' && row.kind !== 'system')
      .map((row) => row.createdAt.getTime()).filter((time) => time <= now + 300_000);
    return times.length === 0 ? null : new Date(Math.min(now, Math.max(...times)));
  }

  async dunningOptOut(_tx: MemoryMessagingTx, scope: MessagingScope, subject: ConsentSubject): Promise<boolean> {
    return this.parties.filter(same(scope)).some((row) => (row.id === subject.partyId || subject.phones.includes(partyPhone(row.phone) ?? ''))
      && (row.dunningOptedOut || (row.dunningChannels !== null && !row.dunningChannels.includes('whatsapp'))));
  }

  async message(_tx: MemoryMessagingTx, scope: MessagingScope, messageId: string): Promise<InboundMessageRow | null> {
    return this.messages.filter(same(scope)).find((row) => row.id === messageId) ?? null;
  }

  async findTemplate(_tx: MemoryMessagingTx, scope: MessagingScope, name: string, language: string): Promise<MessagingTemplate | null> {
    return this.templates.filter(same(scope)).find((row) => row.name === name && row.language === language) ?? null;
  }

  async listTemplates(_tx: MemoryMessagingTx, scope: MessagingScope): Promise<MessagingTemplate[]> {
    return this.templates.filter(same(scope)).sort((left, right) => left.name.localeCompare(right.name) || left.language.localeCompare(right.language));
  }

  /** O relógio dos testes só tem milissegundo: a ordem de chegada ocupa o lugar do microssegundo. */
  async snapshotMark(): Promise<SnapshotMark> {
    const millisecond = this.clock().toISOString().slice(0, -1);
    this.lastMark = { millisecond, sequence: this.lastMark.millisecond === millisecond ? this.lastMark.sequence + 1 : 0 };
    if (this.lastMark.sequence > 999) throw new Error('MEMORY_CLOCK_STOPPED');
    return `${millisecond}${String(this.lastMark.sequence).padStart(3, '0')}Z`;
  }

  async replaceTemplates(_tx: MemoryMessagingTx, scope: MessagingScope, templates: readonly RemoteTemplate[], mark: SnapshotMark): Promise<number> {
    const markOf = (row: MessagingTemplate & { mark?: SnapshotMark }) => row.mark ?? `${row.syncedAt.toISOString().slice(0, -1)}000Z`;
    if (this.templates.filter(same(scope)).some((row) => markOf(row) > mark)) return 0;
    const saved = { mark, syncedAt: new Date(mark) };
    let removed = 0;
    for (const row of this.templates.filter(same(scope))) {
      if (row.status === TEMPLATE_REMOVED || templates.some((item) => item.name === row.name && item.language === row.language)) continue;
      Object.assign(row, { status: TEMPLATE_REMOVED, ...saved });
      removed += 1;
    }
    for (const item of templates) {
      const known = this.templates.filter(same(scope)).find((row) => row.name === item.name && row.language === item.language);
      if (!known) this.templates.push({ ...scope, ...item, id: `${item.metaTemplateId}-${scope.companyId}`, ...saved });
      else Object.assign(known, item, saved);
    }
    return removed;
  }
}
