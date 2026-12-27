import { createHash, randomUUID } from 'node:crypto';
import type { InMemoryInboxRepository } from '../inbox/in-memory-inbox.repository.js';
import { InboxError } from '../inbox/inbox.types.js';
import { UNDO_CHANGED_AGAIN, UNDO_DAYS, UNDO_EXPIRED, UNDO_NOT_CHANGED, archivedPhone, numberAlreadyChanged, numberRequired, numbersOf, undoUnavailable } from './number-changed.js';
import { NUMBER_CHANGED_ACTION, NUMBER_CHANGE_UNDONE_ACTION, archivedAddress, changeIdOf, isArchivedAddress } from './previous-owner.js';
import type { OmnichannelRepository, CanonicalChannelContact, CanonicalChannelConversation, CanonicalChannelMessage, ChannelOutboxLease, ChannelOutboxRecord, OutboundDispatchBegin, OutboundDispatchLeaseStore } from './omnichannel.repository.js';

const DAY_MS = 24 * 60 * 60_000;

export class InMemoryOmnichannelRepository implements OmnichannelRepository, OutboundDispatchLeaseStore {
  readonly contacts: CanonicalChannelContact[] = [];
  readonly conversations: CanonicalChannelConversation[] = [];
  readonly messages: CanonicalChannelMessage[] = [];
  readonly outbox: ChannelOutboxRecord[] = [];
  readonly deliveryEvents: Array<{ tenantId: string; companyId: string; channel: string; providerMessageId: string; status: string }> = [];

  private readonly numberChanges = new Map<string, { scope: { tenantId: string; companyId: string }; at: Date; from: Date; conversationId: string; actorId: string; numbers: string[]; count: number; undo: (now: Date) => void }>();

  constructor(private readonly inbox?: InMemoryInboxRepository) {}

  async createOutboundConversation(input: Parameters<OmnichannelRepository['createOutboundConversation']>[0]) {
    const scoped = <T extends { tenantId: string; companyId: string }>(value: T) =>
      value.tenantId === input.conversation.tenantId && value.companyId === input.conversation.companyId;
    let contact = this.contacts.find((value) => scoped(value)
      && value.channel === input.conversation.channel && value.externalId === input.recipient.externalId);
    if (!contact) {
      contact = {
        tenantId: input.conversation.tenantId,
        companyId: input.conversation.companyId,
        id: input.contactId,
        channel: input.conversation.channel,
        ...input.recipient,
      };
      this.contacts.push(contact);
    }
    const existing = this.conversations.find((value) => scoped(value)
      && value.channel === input.conversation.channel && value.contactId === contact.id
      && this.inbox?.conversations.some((conversation) => scoped(conversation)
        && conversation.id === value.id && conversation.status !== 'resolved'));
    if (existing) {
      const conversation = this.inbox?.conversations.find((value) => scoped(value) && value.id === existing.id);
      if (conversation) return structuredClone({ ...conversation, recipient: recipient(contact), providerConversationId: existing.providerConversationId });
    }
    this.conversations.push({
      ...input.conversation,
      contactId: contact.id,
      providerConversationId: input.providerConversationId,
    });
    this.inbox?.conversations.push(structuredClone(input.conversation));
    this.inbox?.audit.push(structuredClone(input.audit));
    return structuredClone({ ...input.conversation, recipient: recipient(contact), providerConversationId: input.providerConversationId });
  }

  async numberChanged({ scope, conversationId, actorId, now }: Parameters<OmnichannelRepository['numberChanged']>[0]) {
    const scoped = <T extends { tenantId: string; companyId: string }>(value: T) => value.tenantId === scope.tenantId && value.companyId === scope.companyId;
    const conversation = this.conversations.find((value) => scoped(value) && value.id === conversationId);
    const contact = conversation && this.contacts.find((value) => scoped(value) && value.id === conversation.contactId);
    if (isArchivedAddress(contact?.externalId)) throw numberAlreadyChanged();
    const numbers = contact === undefined || contact.channel === 'web_chat' ? [] : numbersOf(contact.externalId, contact.phone);
    if (numbers.length === 0) throw numberRequired();
    const changeId = randomUUID();
    const contacts = this.contacts.filter((value) => scoped(value) && value.channel !== 'web_chat' && !isArchivedAddress(value.externalId) && numbersOf(value.externalId, value.phone).some((key) => numbers.includes(key)));
    const conversations = this.conversations.filter((value) => scoped(value) && contacts.some((item) => item.id === value.contactId));
    const shownOf = (id: string) => this.inbox?.conversations.find((value) => scoped(value) && value.id === id);
    const before = {
      contacts: contacts.map((item) => ({ item, externalId: item.externalId, phone: item.phone })),
      conversations: conversations.map((item) => ({ item, address: item.providerConversationId, status: shownOf(item.id)?.status, resolvedAt: shownOf(item.id)?.resolvedAt })),
    };
    this.numberChanges.set(changeId, {
      scope, at: now, conversationId, actorId, numbers, count: conversations.length,
      from: conversations.reduce((first, item) => { const created = shownOf(item.id)?.createdAt; return created && created < first ? created : first; }, now),
      undo: (at) => {
        for (const old of before.contacts) {
          const active = this.contacts.find((value) => scoped(value) && value.channel === old.item.channel && value.externalId === old.externalId);
          if (active) {
            for (const value of this.conversations) if (scoped(value) && value.contactId === old.item.id) value.contactId = active.id;
            this.contacts.splice(this.contacts.indexOf(old.item), 1);
          } else Object.assign(old.item, { externalId: old.externalId, phone: old.phone });
        }
        for (const old of before.conversations) {
          if (this.conversations.some((value) => scoped(value) && value.channel === old.item.channel && value.providerConversationId === old.address)) continue;
          old.item.providerConversationId = old.address;
          const shown = shownOf(old.item.id);
          if (shown) Object.assign(shown, { status: old.status, resolvedAt: old.resolvedAt, version: shown.version + 1, updatedAt: at });
        }
      },
    });
    for (const item of contacts) Object.assign(item, { externalId: archivedAddress(changeId, item.id), phone: archivedPhone(item.externalId, item.phone, numbers) });
    for (const item of conversations) {
      item.providerConversationId = archivedAddress(changeId, item.id);
      const shown = this.inbox?.conversations.find((value) => scoped(value) && value.id === item.id);
      if (shown) Object.assign(shown, { status: 'resolved', resolvedAt: shown.resolvedAt ?? now, version: shown.version + 1, updatedAt: now });
    }
    const messages = this.messages.filter((value) => scoped(value) && conversations.some((item) => item.id === value.conversationId));
    const unsent = this.outbox.filter((value) => scoped(value) && value.effect === 'outbound_send' && value.status === 'pending' && messages.some((item) => item.id === value.messageId));
    for (const item of unsent) Object.assign(item, { status: 'dead_letter', reasonCode: 'INBOX_NUMBER_CHANGED' });
    this.inbox?.audit.push({ ...scope, id: randomUUID(), conversationId, actorId, action: NUMBER_CHANGED_ACTION, createdAt: now,
      metadata: { changeId, partyIds: [], conversations: conversations.length, records: 0, unsent: unsent.length } });
    return { conversations: conversations.length, unsentMessages: unsent.length, partiesWithNumber: [], undoUntil: new Date(now.getTime() + UNDO_DAYS * DAY_MS).toISOString() };
  }

  async undoNumberChange({ scope, conversationId, actorId, now }: Parameters<OmnichannelRepository['undoNumberChange']>[0]) {
    const scoped = (value: { tenantId: string; companyId: string }) => value.tenantId === scope.tenantId && value.companyId === scope.companyId;
    const conversation = this.conversations.find((value) => scoped(value) && value.id === conversationId);
    const changeId = changeIdOf(this.contacts.find((value) => scoped(value) && value.id === conversation?.contactId)?.externalId);
    const change = changeId === undefined ? undefined : this.numberChanges.get(changeId);
    if (changeId === undefined || !change) throw undoUnavailable(UNDO_NOT_CHANGED);
    if (now.getTime() > change.at.getTime() + UNDO_DAYS * DAY_MS) throw undoUnavailable(UNDO_EXPIRED);
    if ([...this.numberChanges.values()].some((other) => scoped(other.scope) && other.at > change.at && other.numbers.some((number) => change.numbers.includes(number)))) throw undoUnavailable(UNDO_CHANGED_AGAIN);
    change.undo(now);
    this.numberChanges.delete(changeId);
    this.inbox?.audit.push({ ...scope, id: randomUUID(), conversationId, actorId, action: NUMBER_CHANGE_UNDONE_ACTION, createdAt: now, metadata: { changeId, conversations: change.count, records: 0 } });
    return { conversations: change.count };
  }

  async listNumberChanges({ scope, now }: Parameters<OmnichannelRepository['listNumberChanges']>[0]) {
    const items = [...this.numberChanges].filter(([, change]) => change.scope.tenantId === scope.tenantId && change.scope.companyId === scope.companyId && now.getTime() <= change.at.getTime() + UNDO_DAYS * DAY_MS)
      .sort(([, left], [, right]) => right.at.getTime() - left.at.getTime())
      .map(([id, change]) => ({ id, conversationId: change.conversationId, changedBy: change.actorId, changedAt: change.at.toISOString(), periodFrom: change.from.toISOString(),
        undoUntil: new Date(change.at.getTime() + UNDO_DAYS * DAY_MS).toISOString(), conversations: change.count, canUndo: true }));
    return { recent: items.filter((item) => now.getTime() - Date.parse(item.changedAt) <= 7 * DAY_MS).length, items };
  }

  async findConversationRecipient(scope: Parameters<OmnichannelRepository['findConversationRecipient']>[0], conversationId: string) {
    const conversation = this.conversations.find((value) => value.tenantId === scope.tenantId
      && value.companyId === scope.companyId && value.id === conversationId);
    const contact = conversation && this.contacts.find((value) => value.tenantId === scope.tenantId
      && value.companyId === scope.companyId && value.id === conversation.contactId && value.channel === conversation.channel);
    return conversation && contact
      ? { recipient: structuredClone(recipient(contact)), providerConversationId: conversation.providerConversationId }
      : undefined;
  }

  async findConversationRecipients(scope: Parameters<OmnichannelRepository['findConversationRecipients']>[0], conversationIds: readonly string[]) {
    const wanted = new Set(conversationIds);
    const result = new Map<string, { recipient: ReturnType<typeof recipient>; providerConversationId: string }>();
    for (const conversation of this.conversations) {
      if (conversation.tenantId !== scope.tenantId || conversation.companyId !== scope.companyId || !wanted.has(conversation.id)) continue;
      const contact = this.contacts.find((value) => value.tenantId === scope.tenantId
        && value.companyId === scope.companyId && value.id === conversation.contactId && value.channel === conversation.channel);
      if (!contact) continue;
      result.set(conversation.id, {
        recipient: structuredClone(recipient(contact)),
        providerConversationId: conversation.providerConversationId,
      });
    }
    return result;
  }

  async enqueueOutbound(input: Parameters<OmnichannelRepository['enqueueOutbound']>[0]) {
    const scoped = <T extends { tenantId: string; companyId: string }>(value: T) => value.tenantId === input.message.tenantId && value.companyId === input.message.companyId;
    const conversation = this.conversations.find((value) => scoped(value) && value.id === input.message.conversationId);
    const contact = conversation && this.contacts.find((value) => scoped(value) && value.id === conversation.contactId && value.channel === conversation.channel);
    if (!conversation || !contact) throw new InboxError('INBOX_OUTBOUND_RECIPIENT_MISSING', 'Conversation has no channel recipient.', 409);
    if (isArchivedAddress(contact.externalId)) throw numberAlreadyChanged();
    const existing = this.inbox?.messages.find((value) => scoped(value) && value.conversationId === input.message.conversationId && value.idempotencyKey === input.message.idempotencyKey);
    if (existing) {
      if (existing.body !== input.message.body || existing.direction !== 'outbound'
        || existing.kind !== input.message.kind || existing.mediaAssetId !== input.message.mediaAssetId
        || existing.resendOfMessageId !== input.message.resendOfMessageId)
        throw new InboxError('INBOX_IDEMPOTENCY_CONFLICT', 'Idempotency-Key was used with another request.', 409);
      return structuredClone(existing);
    }
    // F0-D8d: igual ao índice único do banco: um reenvio por mensagem original.
    if (input.message.resendOfMessageId && this.inbox?.messages.some((value) => scoped(value) && value.resendOfMessageId === input.message.resendOfMessageId))
      throw new InboxError('INBOX_MESSAGE_ALREADY_RESENT', 'This message was already resent.', 409);
    const message = { ...input.message, deliveryStatus: 'queued' as const };
    this.inbox?.messages.push(structuredClone(message));
    this.inbox?.audit.push(structuredClone({ ...input.audit, metadata: { ...input.audit.metadata, channel: conversation.channel, outboxId: input.outboxId, deliveryStatus: 'queued' } }));
    this.messages.push({
      tenantId: input.message.tenantId, companyId: input.message.companyId, id: input.message.id,
      conversationId: input.message.conversationId, channel: conversation.channel, providerMessageId: '',
      idempotencyKey: input.message.idempotencyKey, deliveryStatus: 'queued',
    });
    this.outbox.push({
      tenantId: input.message.tenantId, companyId: input.message.companyId, id: input.outboxId,
      messageId: input.message.id, effect: 'outbound_send', status: 'pending', attempts: 0,
      nextAttemptAt: input.message.createdAt, correlationId: input.correlationId,
    });
    return structuredClone(message);
  }

  async loadOutboundDispatch(input: Parameters<OmnichannelRepository['loadOutboundDispatch']>[0]) {
    const outbox = this.outbox.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.id && value.messageId === input.messageId && value.effect === 'outbound_send');
    const message = outbox && this.inbox?.messages.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.messageId && value.direction === 'outbound');
    const conversation = message && this.conversations.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === message.conversationId);
    const contact = conversation && this.contacts.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === conversation.contactId && value.channel === conversation.channel);
    const canonical = message && this.messages.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.messageId);
    return message && conversation && contact && !isArchivedAddress(contact.externalId) ? { scope: input.scope, channel: conversation.channel, recipient: { externalId: contact.externalId, ...(contact.displayName ? { displayName: contact.displayName } : {}), ...(contact.email ? { email: contact.email } : {}), ...(contact.phone ? { phone: contact.phone } : {}) }, kind: message.kind as 'text' | 'audio' | 'image' | 'document', body: message.body, ...(message.mediaAssetId ? { media: { externalId: message.mediaAssetId } } : {}), ...(canonical?.providerMessageId ? { providerMessageId: canonical.providerMessageId } : {}) } : undefined;
  }

  async recordOutboundDispatch(input: Parameters<OmnichannelRepository['recordOutboundDispatch']>[0]) {
    const dispatch = await this.loadOutboundDispatch(input);
    const message = dispatch && this.inbox?.messages.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.messageId);
    const canonical = dispatch && this.messages.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.messageId);
    if (input.onlyIfUncorrelated && canonical?.providerMessageId) return false;
    if (!message || !canonical || (canonical.providerMessageId && canonical.providerMessageId !== input.providerMessageId) || dispatch.channel !== input.channel) return false;
    message.deliveryStatus = input.status; canonical.deliveryStatus = input.status; canonical.providerMessageId = input.providerMessageId;
    if (!this.deliveryEvents.some((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.channel === input.channel && value.providerMessageId === input.providerMessageId && value.status === input.status))
      this.deliveryEvents.push({ ...input.scope, channel: input.channel, providerMessageId: input.providerMessageId, status: input.status });
    return true;
  }

  async ingest(input: Parameters<OmnichannelRepository['ingest']>[0]) {
    const scoped = <T extends { tenantId: string; companyId: string }>(value: T) =>
      value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId;
    const existingMessage = this.messages.find((value) => scoped(value)
      && value.channel === input.channel
      && value.providerMessageId === input.message.providerMessageId);
    const existingByKey = this.messages.find((value) => scoped(value)
      && value.idempotencyKey === input.message.idempotencyKey);
    const duplicate = existingMessage ?? existingByKey;
    if (duplicate) {
      const conversation = this.conversations.find((value) => scoped(value) && value.id === duplicate.conversationId)!;
      const contact = this.contacts.find((value) => scoped(value) && value.id === conversation.contactId)!;
      return { duplicate: true, contact, conversation, message: duplicate };
    }

    let contact = this.contacts.find((value) => scoped(value)
      && value.channel === input.channel && value.externalId === input.message.sender.externalId);
    if (!contact) {
      contact = {
        ...input.scope, id: input.contactId, channel: input.channel,
        externalId: input.message.sender.externalId,
        displayName: input.message.sender.displayName?.trim() || 'Contato',
        ...(input.message.sender.email ? { email: input.message.sender.email } : {}),
        ...(input.message.sender.phone ? { phone: input.message.sender.phone } : {}),
      };
      this.contacts.push(contact);
    }
    const providerConversationId = input.message.providerConversationId ?? input.message.sender.externalId;
    let conversation = this.conversations.find((value) => scoped(value)
      && value.channel === input.channel && value.providerConversationId === providerConversationId);
    if (!conversation) {
      conversation = { ...input.scope, id: input.conversationId, queueId: input.queueId, contactId: contact.id, channel: input.channel, providerConversationId };
      this.conversations.push(conversation);
    }
    const message: CanonicalChannelMessage = {
      ...input.scope, id: input.canonicalMessageId, conversationId: conversation.id,
      channel: input.channel,
      providerMessageId: input.message.providerMessageId,
      idempotencyKey: input.message.idempotencyKey, deliveryStatus: 'accepted',
    };
    const outbox: ChannelOutboxRecord = {
      ...input.scope, id: input.outboxId, messageId: message.id, effect: 'inbound_received',
      status: 'pending', attempts: 0, nextAttemptAt: input.message.occurredAt, correlationId: input.outboxId,
    };
    this.messages.push(message);
    this.outbox.push(outbox);
    return { duplicate: false, contact, conversation, message, outbox };
  }

  async updateDelivery(input: Parameters<OmnichannelRepository['updateDelivery']>[0]) {
    const message = this.messages.find((value) => value.tenantId === input.scope.tenantId
      && value.companyId === input.scope.companyId && value.channel === input.channel
      && value.providerMessageId === input.providerMessageId);
    if (!message) return false;
    message.deliveryStatus = input.status;
    return true;
  }

  async claimOutbox(input: Parameters<OmnichannelRepository['claimOutbox']>[0]) {
    const claimed = this.outbox.filter((record) => record.tenantId === input.scope.tenantId
      && record.companyId === input.scope.companyId
      && (!input.effects || input.effects.includes(record.effect))
      && ((record.status === 'pending' && record.nextAttemptAt <= input.now)
        || (record.status === 'processing' && !!record.leaseExpiresAt && record.leaseExpiresAt <= input.now)))
      .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime()).slice(0, input.limit);
    return claimed.flatMap((record) => {
      if (record.status === 'processing') record.attempts += 1;
      if (record.attempts >= input.maxAttempts) {
        this.exhaust(record, input.now);
        return [];
      }
      // F0-D8b: o claim normal não apaga o motivo da falha anterior.
      record.status = 'processing'; record.leaseOwner = input.workerId;
      record.leaseToken = randomUUID(); record.leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
      return [record as ChannelOutboxLease];
    });
  }

  async settleExhaustedOutbox(input: Parameters<OmnichannelRepository['settleExhaustedOutbox']>[0]) {
    const exhausted = this.outbox.filter((record) => record.tenantId === input.scope.tenantId
      && record.companyId === input.scope.companyId && input.effects.includes(record.effect)
      && record.status === 'processing' && !!record.leaseExpiresAt && record.leaseExpiresAt <= input.now
      && record.attempts + 1 >= input.maxAttempts)
      .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime()).slice(0, input.limit);
    for (const record of exhausted) {
      record.attempts += 1;
      this.exhaust(record, input.now);
    }
    return exhausted.length;
  }

  /** Lease esgotado (F0-D8c/F0-D8e): mesmo desfecho no claim e na liquidação avulsa (F0-D8f). */
  private exhaust(record: ChannelOutboxRecord, now: Date): void {
    if (record.effect === 'outbound_send' && record.providerMessageId) {
      // F0-D8e: o id do provedor prova que saiu: conclui como enviado, sem reenviar.
      record.status = 'completed'; delete record.reasonCode; delete record.dispatchToken;
      delete record.leaseOwner; delete record.leaseToken; delete record.leaseExpiresAt;
      this.correlateSent(record, now);
      return;
    }
    // F0-D8c: lease esgotado marca a mensagem e audita (incerta se o envio começou).
    const uncertain = record.effect === 'outbound_send' && !!record.dispatchToken && !record.providerMessageId;
    record.status = 'dead_letter'; record.reasonCode = uncertain ? 'OMNICHANNEL_DISPATCH_UNCERTAIN' : 'OUTBOX_LEASE_EXHAUSTED';
    delete record.leaseOwner; delete record.leaseToken; delete record.leaseExpiresAt;
    if (record.effect === 'outbound_send' && !record.providerMessageId)
      this.settleMessage(record, uncertain ? 'uncertain' : 'failed', record.reasonCode, 'OUTBOX_LEASE_EXHAUSTED', now);
  }

  async completeOutbox(input: Parameters<OmnichannelRepository['completeOutbox']>[0]) {
    const record = this.outbox.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId
      && value.id === input.id && value.status === 'processing' && value.leaseToken === input.leaseToken && !!value.leaseExpiresAt && value.leaseExpiresAt > input.now);
    if (!record) return false;
    record.status = 'completed'; delete record.reasonCode; delete record.leaseOwner; delete record.leaseToken; delete record.leaseExpiresAt;
    return true;
  }

  async renewOutbox(input: Parameters<OmnichannelRepository['renewOutbox']>[0]) {
    const record = this.outbox.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId
      && value.id === input.id && value.status === 'processing' && value.leaseToken === input.leaseToken && !!value.leaseExpiresAt && value.leaseExpiresAt > input.now);
    if (!record) return false;
    record.leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
    return true;
  }

  async failClaimedOutbox(input: Parameters<OmnichannelRepository['failClaimedOutbox']>[0]) {
    const record = this.outbox.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId
      && value.id === input.id && value.status === 'processing' && value.leaseToken === input.leaseToken && !!value.leaseExpiresAt && value.leaseExpiresAt > input.now
      && !value.providerMessageId);
    if (!record) return undefined;
    // F0-D8c: envio iniciado nunca volta para a fila; o token fica.
    const uncertain = !!record.dispatchToken;
    record.attempts += 1; record.reasonCode = uncertain ? 'OMNICHANNEL_DISPATCH_UNCERTAIN' : input.reasonCode;
    record.status = uncertain || input.permanent || record.attempts >= input.maxAttempts ? 'dead_letter' : 'pending';
    record.nextAttemptAt = new Date(input.now.getTime() + Math.min(300_000, 1000 * 2 ** record.attempts));
    if (record.status === 'dead_letter' && record.effect === 'outbound_send')
      this.settleMessage(record, uncertain ? 'uncertain' : 'failed', record.reasonCode, uncertain ? input.reasonCode : undefined, input.now);
    delete record.leaseOwner; delete record.leaseToken; delete record.leaseExpiresAt;
    return record;
  }

  /** F0-D8e: mesmo contrato do ramo "enviado" do claim (migração 20261128210000). */
  private correlateSent(record: ChannelOutboxRecord, now: Date) {
    const scoped = (value: { tenantId: string; companyId: string; id: string }) => value.tenantId === record.tenantId && value.companyId === record.companyId && value.id === record.messageId;
    const message = this.inbox?.messages.find((value) => scoped(value) && value.direction === 'outbound');
    const canonical = this.messages.find(scoped);
    if (!message || canonical?.providerMessageId || !record.providerMessageId) return;
    message.deliveryStatus = 'accepted';
    if (canonical) { canonical.deliveryStatus = 'accepted'; canonical.providerMessageId = record.providerMessageId; }
    const conversation = this.conversations.find((value) => value.tenantId === record.tenantId && value.companyId === record.companyId && value.id === message.conversationId);
    this.inbox?.audit.push({
      tenantId: record.tenantId, companyId: record.companyId, id: randomUUID(), conversationId: message.conversationId,
      actorId: 'omnichannel-outbox', action: 'channel.message.dispatched',
      metadata: { ...(conversation ? { channel: conversation.channel } : {}), status: 'accepted', outboxId: record.id,
        providerMessageIdHash: createHash('sha256').update(record.providerMessageId).digest('hex'), cause: 'OUTBOX_LEASE_EXHAUSTED' },
      createdAt: now,
    });
  }

  /** F0-D8c: mesmo contrato de omnichannel_outbox_settle_message (migração 20261128160000). */
  private settleMessage(record: ChannelOutboxRecord, status: 'failed' | 'uncertain', reasonCode: string, cause: string | undefined, now: Date) {
    const scoped = (value: { tenantId: string; companyId: string; id: string }) => value.tenantId === record.tenantId && value.companyId === record.companyId && value.id === record.messageId;
    const message = this.inbox?.messages.find((value) => scoped(value) && value.direction === 'outbound');
    const canonical = this.messages.find(scoped);
    if (!message || canonical?.providerMessageId) return;
    message.deliveryStatus = status;
    if (canonical) canonical.deliveryStatus = status;
    this.inbox?.audit.push({
      tenantId: record.tenantId, companyId: record.companyId, id: randomUUID(), conversationId: message.conversationId,
      actorId: 'omnichannel-outbox', action: status === 'uncertain' ? 'channel.message.uncertain' : 'channel.message.failed',
      metadata: { deliveryStatus: status, outboxId: record.id, reasonCode, ...(cause ? { cause } : {}) },
      createdAt: now,
    });
  }

  /** F0-D8c: mesmo contrato de release_omnichannel_outbox (worker, erro de configuração). */
  async releaseClaimedOutbox(input: { scope: { tenantId: string; companyId: string }; id: string; leaseToken: string; reasonCode: string; now: Date }) {
    const record = this.outbox.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId
      && value.id === input.id && value.status === 'processing' && value.leaseToken === input.leaseToken && !!value.leaseExpiresAt && value.leaseExpiresAt > input.now
      && !value.dispatchToken && !value.providerMessageId);
    if (!record) return false;
    record.status = 'pending'; record.reasonCode = input.reasonCode; record.nextAttemptAt = new Date(input.now.getTime() + 30_000);
    delete record.leaseOwner; delete record.leaseToken; delete record.leaseExpiresAt;
    return true;
  }

  /** Mesmo contrato de begin_omnichannel_outbox_dispatch (migração 20261128140000). */
  async beginOutboundDispatch(input: Parameters<OutboundDispatchLeaseStore['beginOutboundDispatch']>[0]): Promise<OutboundDispatchBegin | undefined> {
    const record = this.outbox.find((value) => value.id === input.id && value.effect === 'outbound_send' && value.status === 'processing'
      && value.leaseToken === input.leaseToken && !!value.leaseExpiresAt && value.leaseExpiresAt > input.now);
    if (!record) return undefined;
    const base = { scope: { tenantId: record.tenantId, companyId: record.companyId }, messageId: record.messageId, correlationId: record.correlationId };
    if (record.providerMessageId) return { ...base, outcome: 'already_sent', providerMessageId: record.providerMessageId };
    if (record.dispatchToken === input.leaseToken) return { ...base, outcome: 'in_progress' };
    if (record.dispatchToken) {
      // F0-D8c: envio de um lease anterior sem resultado: incerto, não envia.
      record.status = 'dead_letter'; record.reasonCode = 'OMNICHANNEL_DISPATCH_UNCERTAIN';
      delete record.leaseOwner; delete record.leaseToken; delete record.leaseExpiresAt;
      this.settleMessage(record, 'uncertain', 'OMNICHANNEL_DISPATCH_UNCERTAIN', 'OUTBOX_DISPATCH_RECOVERED', input.now);
      return { ...base, outcome: 'uncertain' };
    }
    record.dispatchToken = input.leaseToken;
    return { ...base, outcome: 'dispatch' };
  }

  /** Mesmo contrato de finish_omnichannel_outbox_dispatch. */
  async finishOutboundDispatch(input: Parameters<OutboundDispatchLeaseStore['finishOutboundDispatch']>[0]): Promise<boolean> {
    const record = this.outbox.find((value) => value.id === input.id && value.effect === 'outbound_send' && value.dispatchToken === input.leaseToken
      && (!value.providerMessageId || value.providerMessageId === input.providerMessageId));
    if (!record) return false;
    record.providerMessageId = input.providerMessageId;
    // F0-D8c: o envio "incerto" terminou com o id do provedor: a linha conclui.
    if (record.status === 'dead_letter' && record.reasonCode === 'OMNICHANNEL_DISPATCH_UNCERTAIN') { record.status = 'completed'; delete record.reasonCode; }
    return true;
  }

  /** Mesmo contrato de release_omnichannel_outbox_dispatch (F0-D8c). */
  async releaseOutboundDispatch(input: Parameters<OutboundDispatchLeaseStore['releaseOutboundDispatch']>[0]): Promise<boolean> {
    const record = this.outbox.find((value) => value.id === input.id && value.effect === 'outbound_send' && value.status === 'processing'
      && value.leaseToken === input.leaseToken && value.dispatchToken === input.leaseToken && !value.providerMessageId);
    if (!record) return false;
    delete record.dispatchToken;
    return true;
  }

  /** Mesmo contrato de mark_omnichannel_outbox_dispatch_uncertain (F0-D8c). */
  async markOutboundDispatchUncertain(input: Parameters<OutboundDispatchLeaseStore['markOutboundDispatchUncertain']>[0]): Promise<boolean> {
    const record = this.outbox.find((value) => value.id === input.id && value.effect === 'outbound_send' && value.dispatchToken === input.leaseToken && !value.providerMessageId);
    if (!record) return false;
    if (record.status === 'dead_letter' && record.reasonCode === 'OMNICHANNEL_DISPATCH_UNCERTAIN') return true;
    if (record.status !== 'processing') return false;
    record.status = 'dead_letter'; record.reasonCode = 'OMNICHANNEL_DISPATCH_UNCERTAIN';
    delete record.leaseOwner; delete record.leaseToken; delete record.leaseExpiresAt;
    this.settleMessage(record, 'uncertain', 'OMNICHANNEL_DISPATCH_UNCERTAIN', input.cause, new Date());
    return true;
  }
}

function recipient(value: CanonicalChannelContact) {
  return {
    externalId: value.externalId,
    displayName: value.displayName,
    ...(value.email ? { email: value.email } : {}),
    ...(value.phone && !isArchivedAddress(value.externalId) ? { phone: value.phone } : {}),
  };
}
