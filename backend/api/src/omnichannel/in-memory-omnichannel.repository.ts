import { createHash, randomUUID } from 'node:crypto';
import type { InMemoryInboxRepository } from '../inbox/in-memory-inbox.repository.js';
import { InboxError } from '../inbox/inbox.types.js';
import { attendsQueue } from '../inbox/inbox-people.js';
import { markQueued } from '../security/leaving-port.js';
import { planReopen } from './conversation-reopen.js';
import { nextDeliveryStatus } from './delivery-status.js';
import { assertTemplateParams, decideSend } from '../messaging-policy/index.js';
import { assertAllowed, parameterNames, renderTemplate } from './outbound-policy.js';
import { reasonFromWebhook, settledReason } from './provider-reasons.js';
import type { ConsentSnapshot, MessagingTemplate, SendDecision } from '../messaging-policy/index.js';
import type { ReopenTrigger } from './conversation-reopen.js';
import type { InboxConversation, InboxMessage } from '../inbox/inbox.types.js';
import type { ChannelDeliveryStatus } from './omnichannel.types.js';
import type { OmnichannelRepository, CanonicalChannelContact, CanonicalChannelConversation, CanonicalChannelMessage, ChannelOutboxLease, ChannelOutboxRecord, OutboundDispatchBegin, OutboundDispatchLeaseStore } from './omnichannel.repository.js';

export class InMemoryOmnichannelRepository implements OmnichannelRepository, OutboundDispatchLeaseStore {
  readonly contacts: CanonicalChannelContact[] = [];
  readonly conversations: CanonicalChannelConversation[] = [];
  readonly messages: CanonicalChannelMessage[] = [];
  readonly outbox: ChannelOutboxRecord[] = [];
  readonly deliveryEvents: Array<{ tenantId: string; companyId: string; channel: string; providerMessageId: string; status: ChannelDeliveryStatus }> = [];
  /** F7-A2: espelho de inbox_channel_events (só ids e códigos). */
  readonly channelEvents: Array<{ tenantId: string; companyId: string; channel: string; providerEventId: string; eventType: string; reasonCode?: string }> = [];

  /**
   * F7-B1: o que a política lê. A decisão é a mesma do banco (`decideSend`), com os dados que o teste puser: sem registro e sem
   * mensagem recebida, a resposta é não.
   */
  readonly consents = new Map<string, 'concedido' | 'revogado'>();
  readonly templates: Array<{ tenantId: string; companyId: string } & Pick<MessagingTemplate, 'name' | 'language' | 'category' | 'bodyText' | 'variables' | 'supported' | 'status'>> = [];
  /** Hora da última mensagem recebida, por contato. */
  readonly inboundAt = new Map<string, Date>();
  private readonly throttles = new Map<string, { until: Date; consecutive: number }>();

  constructor(private readonly inbox?: InMemoryInboxRepository, private readonly options: {
    now?: () => Date;
    /** Vínculo ativo com a empresa. Sem esta conferência ninguém é dado como ativo (fecha em falha). */
    isActiveMember?: (scope: { tenantId: string; companyId: string }, actorId: string) => boolean;
  } = {}) {}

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
    const candidates = this.conversations.filter((value) => scoped(value)
      && value.channel === input.conversation.channel && value.contactId === contact.id)
      .flatMap((canonical) => {
        const conversation = this.inboxConversation(canonical);
        return conversation ? [{ canonical, conversation }] : [];
      });
    // F7-B1: a conversa que só a entrada criou (o ingest em memória não a mostra na caixa) passa a aparecer, com o mesmo id.
    const hidden = candidates.length === 0 && this.inbox ? this.conversations.find((value) => scoped(value) && value.channel === input.conversation.channel && value.contactId === contact.id) : undefined;
    if (hidden) {
      const conversation = structuredClone({ ...input.conversation, id: hidden.id });
      this.inbox!.conversations.push(conversation);
      this.inbox!.audit.push(structuredClone({ ...input.audit, conversationId: hidden.id }));
      return structuredClone({ ...conversation, recipient: recipient(contact), providerConversationId: hidden.providerConversationId });
    }
    const existing = candidates.find(({ conversation }) => conversation.status !== 'resolved') ?? candidates[0];
    if (existing) {
      // F7-A2 (D-4): a conversa é única por contato no canal; a resolvida volta a abrir.
      if (existing.conversation.status === 'resolved') this.reopen(existing.conversation, input.audit.actorId, 'outbound_started', input.conversation.createdAt);
      return structuredClone({ ...existing.conversation, recipient: recipient(contact), providerConversationId: existing.canonical.providerConversationId });
    }
    if (this.conversations.some((value) => scoped(value) && value.channel === input.conversation.channel && value.providerConversationId === input.providerConversationId))
      throw new InboxError('INBOX_PROVIDER_CONVERSATION_TAKEN', 'This channel address already belongs to another conversation.', 409);
    this.conversations.push({
      ...input.conversation,
      contactId: contact.id,
      providerConversationId: input.providerConversationId,
    });
    this.inbox?.conversations.push(structuredClone(input.conversation));
    this.inbox?.audit.push(structuredClone(input.audit));
    return structuredClone({ ...input.conversation, recipient: recipient(contact), providerConversationId: input.providerConversationId });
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
    const existing = this.inbox?.messages.find((value) => scoped(value) && value.conversationId === input.message.conversationId && value.idempotencyKey === input.message.idempotencyKey);
    if (existing) {
      if ((!input.message.template && existing.body !== input.message.body) || JSON.stringify(existing.template) !== JSON.stringify(input.message.template) || existing.direction !== 'outbound'
        || existing.kind !== input.message.kind || existing.mediaAssetId !== input.message.mediaAssetId
        || existing.resendOfMessageId !== input.message.resendOfMessageId)
        throw new InboxError('INBOX_IDEMPOTENCY_CONFLICT', 'Idempotency-Key was used with another request.', 409);
      return structuredClone(existing);
    }
    // F0-D8d: igual ao índice único do banco: um reenvio por mensagem original.
    if (input.message.resendOfMessageId && this.inbox?.messages.some((value) => scoped(value) && value.resendOfMessageId === input.message.resendOfMessageId))
      throw new InboxError('INBOX_MESSAGE_ALREADY_RESENT', 'This message was already resent.', 409);
    const template = input.message.template;
    const content = template && this.templates.find((value) => scoped(value) && value.name === template.name && value.language === template.language);
    assertAllowed(this.decide(input.message, contact));
    const category = input.message.category === 'marketing' ? 'marketing' as const : content?.category ?? input.message.category;
    const message = { ...input.message, ...(category ? { category } : {}), ...(template && content ? { body: renderTemplate(content, template.params) } : {}), deliveryStatus: 'queued' as const };
    markQueued('mensagem');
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

  private decide(message: InboxMessage, contact: CanonicalChannelContact): SendDecision {
    const now = this.options.now?.() ?? new Date();
    const template = message.template ? this.templates.find((value) => value.tenantId === message.tenantId && value.companyId === message.companyId
      && value.name === message.template!.name && value.language === message.template!.language) ?? null : null;
    const status = this.consents.get(contact.id) ?? 'sem_registro';
    const consent: ConsentSnapshot = { status, revokedAt: status === 'revogado' ? now : null, revokedByWord: status === 'revogado' };
    const decision = decideSend({ now, lastInboundAt: this.inboundAt.get(contact.id) ?? null, channel: contact.channel, kind: message.template ? 'modelo' : 'livre',
      initiative: message.initiative ?? 'resposta', category: message.category ?? 'utilidade', consent: { utilidade: consent, marketing: consent }, dunningOptOut: false, template });
    if (decision.allowed && template) assertTemplateParams(template, message.template!.params);
    return decision;
  }

  async checkOutboundPolicy(input: Parameters<OmnichannelRepository['checkOutboundPolicy']>[0]) {
    const scoped = (value: { tenantId: string; companyId: string }) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId;
    const message = this.inbox?.messages.find((value) => scoped(value) && value.id === input.messageId);
    const conversation = message && this.conversations.find((value) => scoped(value) && value.id === message.conversationId);
    const contact = conversation && this.contacts.find((value) => scoped(value) && value.id === conversation.contactId);
    if (!message || !contact) throw new InboxError('INBOX_OUTBOUND_RECIPIENT_MISSING', 'Conversation has no channel recipient.', 409);
    return this.decide(message, contact);
  }

  async recordOutboundReason(input: Parameters<OmnichannelRepository['recordOutboundReason']>[0]) {
    const scoped = (value: { tenantId: string; companyId: string; id: string }) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.messageId;
    const message = this.inbox?.messages.find(scoped);
    if (message && !this.messages.find(scoped)?.providerMessageId) message.reasonCode = input.reasonCode;
  }

  /** O motivo público acompanha o status: só fica quando a mensagem falhou. */
  private show(message: InboxMessage, status: ChannelDeliveryStatus, reasonCode?: string) {
    message.deliveryStatus = status;
    if (status === 'failed') message.reasonCode = reasonFromWebhook(reasonCode); else delete message.reasonCode;
  }

  async loadOutboundDispatch(input: Parameters<OmnichannelRepository['loadOutboundDispatch']>[0]) {
    const outbox = this.outbox.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.id && value.messageId === input.messageId && value.effect === 'outbound_send');
    const message = outbox && this.inbox?.messages.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.messageId && value.direction === 'outbound');
    const conversation = message && this.conversations.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === message.conversationId);
    const contact = conversation && this.contacts.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === conversation.contactId && value.channel === conversation.channel);
    const canonical = message && this.messages.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.messageId);
    const template = message?.template;
    const content = template && this.templates.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.name === template.name && value.language === template.language);
    return message && conversation && contact ? { ...(template ? { template: { ...structuredClone(template), parameterNames: parameterNames(content?.variables ?? []) } } : {}), scope: input.scope, channel: conversation.channel, recipient: { externalId: contact.externalId, ...(contact.displayName ? { displayName: contact.displayName } : {}), ...(contact.email ? { email: contact.email } : {}), ...(contact.phone ? { phone: contact.phone } : {}) }, kind: message.kind as 'text' | 'audio' | 'image' | 'document', body: message.body, ...(message.mediaAssetId ? { media: { externalId: message.mediaAssetId } } : {}), ...(canonical?.providerMessageId ? { providerMessageId: canonical.providerMessageId } : {}) } : undefined;
  }

  async recordOutboundDispatch(input: Parameters<OmnichannelRepository['recordOutboundDispatch']>[0]) {
    const dispatch = await this.loadOutboundDispatch(input);
    const message = dispatch && this.inbox?.messages.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.messageId);
    const canonical = dispatch && this.messages.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.id === input.messageId);
    if (input.onlyIfUncorrelated && canonical?.providerMessageId) return false;
    if (!message || !canonical || (canonical.providerMessageId && canonical.providerMessageId !== input.providerMessageId) || dispatch.channel !== input.channel) return false;
    // F7-A2: o aviso do provedor pode ter chegado antes deste registro; nada rebaixa o que já se sabe.
    const known = canonical.providerMessageId ? nextDeliveryStatus(canonical.deliveryStatus, input.status) : input.status;
    canonical.providerMessageId = input.providerMessageId;
    const status = this.applyStoredDeliveries(input, known);
    const failure = this.channelEvents.find((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId && value.channel === input.channel
      && value.providerEventId === `falha:${input.providerMessageId}`)?.reasonCode;
    this.show(message, status, failure); canonical.deliveryStatus = status;
    if (status === 'failed' && known !== 'failed') this.auditDeliveryFailure({ ...input, ...(failure ? { reasonCode: failure } : {}) }, canonical.conversationId);
    this.storeDelivery(input);
    return true;
  }

  private storeDelivery(input: { scope: { tenantId: string; companyId: string }; channel: string; providerMessageId: string; status: ChannelDeliveryStatus }) {
    if (input.status !== 'uncertain' && !this.deliveriesOf(input).some((value) => value.status === input.status))
      this.deliveryEvents.push({ ...input.scope, channel: input.channel, providerMessageId: input.providerMessageId, status: input.status });
  }

  private deliveriesOf(input: { scope: { tenantId: string; companyId: string }; channel: string; providerMessageId: string }) {
    return this.deliveryEvents.filter((value) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId
      && value.channel === input.channel && value.providerMessageId === input.providerMessageId);
  }

  private applyStoredDeliveries(input: Parameters<InMemoryOmnichannelRepository['deliveriesOf']>[0], start: ChannelDeliveryStatus) {
    return this.deliveriesOf(input).reduce((status, event) => nextDeliveryStatus(status, event.status), start);
  }

  private auditDeliveryFailure(input: { scope: { tenantId: string; companyId: string }; channel: string; providerMessageId: string; reasonCode?: string }, conversationId: string) {
    this.inbox?.audit.push({
      ...input.scope, id: randomUUID(), conversationId, actorId: `${input.channel}-webhook`, action: 'channel.message.failed',
      metadata: { channel: input.channel, deliveryStatus: 'failed', reasonCode: input.reasonCode ?? 'CHANNEL_DELIVERY_FAILED',
        providerMessageIdHash: createHash('sha256').update(input.providerMessageId).digest('hex') },
      createdAt: new Date(),
    });
  }

  private inboxConversation(canonical: CanonicalChannelConversation): InboxConversation | undefined {
    return this.inbox?.conversations.find((value) => value.tenantId === canonical.tenantId && value.companyId === canonical.companyId && value.id === canonical.id);
  }

  /** F7-A2 (D-4): resolvida → aberta, com a versão e a trilha que a tela e a qualidade já leem. */
  private reopen(conversation: InboxConversation, actorId: string, trigger: ReopenTrigger, now: Date) {
    const sameQueue = (value: { tenantId: string; companyId: string; queueId: string }) => value.tenantId === conversation.tenantId
      && value.companyId === conversation.companyId && value.queueId === conversation.queueId;
    const queue = this.inbox?.queues.find((value) => value.tenantId === conversation.tenantId && value.companyId === conversation.companyId && value.id === conversation.queueId);
    const assignee = conversation.assigneeActorId;
    const closed = new Set(this.inbox?.teams.filter((team) => sameQueue(team) && !team.active).map((team) => team.id));
    const staff = this.inbox?.members.filter((member) => sameQueue(member) && !closed.has(member.teamId)) ?? [];
    const last = this.inbox?.audit.filter((value) => value.conversationId === conversation.id && value.action === 'conversation.reopened').at(-1);
    const plan = planReopen({
      conversation, trigger, startsAt: now, receivedAt: this.options.now?.() ?? new Date(),
      schedule: {
        timezone: queue?.timezone ?? 'UTC', windows: this.inbox?.businessHours.filter(sameQueue) ?? [],
        holidays: (this.inbox?.holidays.filter(sameQueue) ?? []).map((holiday) => holiday.holidayDate),
      },
      keepAssignee: !!assignee && attendsQueue(assignee, new Set([assignee, ...staff.map((member) => member.actorId)].filter((id) => this.options.isActiveMember?.(conversation, id) === true)), staff),
      ...(last ? { lastReopen: last.metadata } : {}),
    });
    conversation.status = 'open'; conversation.version += 1; conversation.updatedAt = now;
    delete conversation.resolvedAt; delete conversation.firstRespondedAt;
    if (plan.firstResponseDueAt) conversation.firstResponseDueAt = plan.firstResponseDueAt;
    if (plan.resolutionDueAt) conversation.resolutionDueAt = plan.resolutionDueAt;
    if (!plan.assigneeActorId) delete conversation.assigneeActorId;
    this.inbox?.audit.push({
      tenantId: conversation.tenantId, companyId: conversation.companyId, id: randomUUID(), conversationId: conversation.id, actorId,
      action: 'conversation.reopened', expectedVersion: conversation.version - 1, resultingVersion: conversation.version,
      metadata: plan.metadata, createdAt: now,
    });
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
        ...(input.message.sender.identities ? { identities: structuredClone(input.message.sender.identities) } : {}),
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
    const last = this.inboundAt.get(contact.id);
    if (!last || last < input.message.occurredAt) this.inboundAt.set(contact.id, input.message.occurredAt);
    const shown = this.inboxConversation(conversation);
    if (shown) {
      shown.unreadCount += 1; shown.updatedAt = input.message.occurredAt;
      // F7-A2 (D-4): o cliente voltou; a conversa resolvida volta a aparecer para quem atende.
      if (shown.status === 'resolved') this.reopen(shown, `${input.channel}-webhook`, 'inbound_message', input.message.occurredAt);
    }
    return { duplicate: false, contact, conversation, message, outbox };
  }

  async updateDelivery(input: Parameters<OmnichannelRepository['updateDelivery']>[0]) {
    this.storeDelivery(input);
    const scoped = (value: { tenantId: string; companyId: string }) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId;
    const message = this.messages.find((value) => scoped(value) && value.channel === input.channel
      && value.providerMessageId === input.providerMessageId) ?? this.claimByCorrelation(input);
    if (!message) {
      const providerEventId = `falha:${input.providerMessageId}`;
      if (input.status === 'failed' && input.reasonCode && !this.channelEvents.some((value) => scoped(value) && value.channel === input.channel && value.providerEventId === providerEventId))
        this.channelEvents.push({ ...input.scope, channel: input.channel, providerEventId, eventType: 'message_failed', reasonCode: input.reasonCode });
      return false;
    }
    const status = this.applyStoredDeliveries(input, nextDeliveryStatus(message.deliveryStatus, input.status));
    if (status !== message.deliveryStatus && status === 'failed') this.auditDeliveryFailure(input, message.conversationId);
    message.deliveryStatus = status;
    const shown = this.inbox?.messages.find((value) => scoped(value) && value.id === message.id);
    if (shown && shown.deliveryStatus !== status) this.show(shown, status, input.reasonCode);
    return true;
  }

  /** F7-A2: mesmo contrato do repositório do banco: o aviso devolve a chave de um envio sem resultado. */
  private claimByCorrelation(input: Parameters<OmnichannelRepository['updateDelivery']>[0]): CanonicalChannelMessage | undefined {
    if (!input.correlationId) return undefined;
    const scoped = (value: { tenantId: string; companyId: string }) => value.tenantId === input.scope.tenantId && value.companyId === input.scope.companyId;
    const record = this.outbox.find((value) => scoped(value) && value.correlationId === input.correlationId && value.effect === 'outbound_send'
      && !!value.dispatchToken && !value.providerMessageId
      && (value.status === 'processing' || (value.status === 'dead_letter' && value.reasonCode === 'OMNICHANNEL_DISPATCH_UNCERTAIN')));
    const message = record && this.messages.find((value) => scoped(value) && value.id === record.messageId && value.channel === input.channel && !value.providerMessageId);
    if (!record || !message) return undefined;
    record.providerMessageId = input.providerMessageId;
    if (record.status === 'dead_letter') { record.status = 'completed'; delete record.reasonCode; }
    message.providerMessageId = input.providerMessageId;
    return message;
  }

  async recordIdentityChange(input: Parameters<OmnichannelRepository['recordIdentityChange']>[0]) {
    const scoped = (value: { tenantId: string; companyId: string; channel: string }) => value.tenantId === input.scope.tenantId
      && value.companyId === input.scope.companyId && value.channel === input.channel;
    if (this.channelEvents.some((value) => scoped(value) && value.providerEventId === input.providerEventId)) return 'duplicate' as const;
    const next = input.phone ?? input.userId;
    const contact = input.previousUserId ? this.contacts.find((value) => scoped(value) && value.externalId === input.previousUserId) : undefined;
    const taken = this.contacts.some((value) => scoped(value) && value.externalId === next)
      || this.conversations.some((value) => scoped(value) && value.providerConversationId === next);
    const updated = !!contact && !!next && !taken;
    if (updated) {
      contact.externalId = next;
      if (input.phone) contact.phone = input.phone;
      for (const conversation of this.conversations) {
        if (scoped(conversation) && conversation.providerConversationId === input.previousUserId) conversation.providerConversationId = next;
      }
    }
    this.channelEvents.push({ ...input.scope, channel: input.channel, providerEventId: input.providerEventId, eventType: input.eventType,
      ...(updated ? {} : { reasonCode: 'CHANNEL_IDENTITY_REVIEW_REQUIRED' }) });
    return updated ? 'updated' as const : 'review' as const;
  }

  async claimOutbox(input: Parameters<OmnichannelRepository['claimOutbox']>[0]) {
    const claimed = this.outbox.filter((record) => record.tenantId === input.scope.tenantId
      && record.companyId === input.scope.companyId
      && (!input.effects || input.effects.includes(record.effect)) && (record.effect !== 'outbound_send' || this.canGo(record, input.now))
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

  /** F7-B1: mesmo contrato do claim do banco: a frente da conversa e fora da espera do provedor. */
  private canGo(record: ChannelOutboxRecord, now: Date): boolean {
    return this.heldBy(record, now) === undefined;
  }

  async waitingReasons(input: Parameters<OmnichannelRepository['waitingReasons']>[0]) {
    return new Map(this.outbox.flatMap((record): Array<[string, string]> => (record.tenantId === input.scope.tenantId && record.companyId === input.scope.companyId
      && record.effect === 'outbound_send' && (record.status === 'pending' || record.status === 'processing') && input.messageIds.includes(record.messageId)
      ? [[record.messageId, this.heldBy(record, input.now) ?? (record.status === 'pending' && record.attempts > 0 && record.nextAttemptAt > input.now ? 'MESSAGE_RETRY_SCHEDULED' : 'MESSAGE_WAITING_TURN')]]
      : [])));
  }

  private heldBy(record: ChannelOutboxRecord, now: Date): 'WHATSAPP_RATE_LIMITED' | 'MESSAGE_WAITING_PREVIOUS' | undefined {
    const messageOf = (value: ChannelOutboxRecord) => this.messages.find((item) => item.tenantId === value.tenantId && item.companyId === value.companyId && item.id === value.messageId);
    const message = messageOf(record);
    if (!message) return undefined;
    const paused = this.throttles.get(`${record.tenantId}:${record.companyId}:${message.channel}`);
    if (paused && paused.until > now) return 'WHATSAPP_RATE_LIMITED';
    const ahead = this.outbox.slice(0, this.outbox.indexOf(record)).some((ahead) => ahead.effect === 'outbound_send' && ahead.tenantId === record.tenantId && ahead.companyId === record.companyId
      && (ahead.status === 'pending' || ahead.status === 'processing') && messageOf(ahead)?.conversationId === message.conversationId);
    return ahead ? 'MESSAGE_WAITING_PREVIOUS' : undefined;
  }

  /** F7-B1: mesmo contrato de defer_omnichannel_dispatch (migração 20270101000400). */
  async deferOutboundDispatch(input: Parameters<OutboundDispatchLeaseStore['deferOutboundDispatch']>[0]): Promise<'deferred' | 'expired' | undefined> {
    const record = this.outbox.find((value) => value.id === input.id && value.effect === 'outbound_send' && value.status === 'processing'
      && value.leaseToken === input.leaseToken && value.dispatchToken === input.leaseToken && !value.providerMessageId);
    if (!record) return undefined;
    const message = this.inbox?.messages.find((value) => value.tenantId === record.tenantId && value.companyId === record.companyId && value.id === record.messageId);
    if (message && input.now.getTime() - message.createdAt.getTime() > 24 * 60 * 60_000) return 'expired';
    const wait = (times: number) => Math.min(15 * 60_000, 1000 * 4 ** Math.min(times, 6));
    let delay = wait(record.throttledCount ?? 0);
    const channel = this.messages.find((value) => value.tenantId === record.tenantId && value.companyId === record.companyId && value.id === record.messageId)?.channel;
    if (input.target === 'numero' && channel) {
      const key = `${record.tenantId}:${record.companyId}:${channel}`;
      const consecutive = (this.throttles.get(key)?.consecutive ?? 0) + 1;
      delay = wait(consecutive - 1);
      this.throttles.set(key, { consecutive, until: new Date(input.now.getTime() + delay) });
    }
    record.status = 'pending'; record.nextAttemptAt = new Date(input.now.getTime() + delay); record.reasonCode = input.reasonCode;
    record.throttledCount = (record.throttledCount ?? 0) + 1;
    delete record.leaseOwner; delete record.leaseToken; delete record.leaseExpiresAt; delete record.dispatchToken;
    return 'deferred';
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
    const conversation = this.conversations.find((value) => value.tenantId === record.tenantId && value.companyId === record.companyId && value.id === message.conversationId);
    // F7-A2: um aviso guardado antes desta correlação vale mais que o "aceito".
    const delivery = { scope: { tenantId: record.tenantId, companyId: record.companyId }, channel: conversation?.channel ?? '', providerMessageId: record.providerMessageId };
    const status = this.applyStoredDeliveries(delivery, 'accepted');
    this.show(message, status);
    if (canonical) { canonical.deliveryStatus = status; canonical.providerMessageId = record.providerMessageId; }
    if (status === 'failed') this.auditDeliveryFailure(delivery, message.conversationId);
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
    message.reasonCode = settledReason(message.reasonCode, reasonCode);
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
    ...(value.phone ? { phone: value.phone } : {}),
  };
}
