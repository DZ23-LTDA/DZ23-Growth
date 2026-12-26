import { randomUUID } from 'node:crypto';
import { DEFAULT_BUSINESS_TIME_ZONE } from '../companies/business-time-zone.js';
import type { InboxRepository } from './inbox.repository.js';
import type { InboxConversationPatch } from './inbox.repository.js';
import { InboxError } from './inbox.types.js';
import type {
  BusinessWindow,
  InboxAuditEvent,
  InboxChannel,
  InboxConversation,
  InboxConversationRecipient,
  InboxMention,
  InboxMessage,
  InboxPriority,
  InboxScope,
  InboxStatus,
} from './inbox.types.js';
import { attendsQueue } from './inbox-people.js';
import { addBusinessMinutes } from './inbox-sla.js';
import { plainChannelAddress } from './links/contact-match.js';
import type { OutboundMessageEnqueuer } from '../omnichannel/omnichannel.repository.js';
import type { InboxPeople, InboxPerson } from './inbox-people.js';

type ActorInput = InboxScope & { actorId: string };
type Schedule = {
  windows: BusinessWindow[];
  holidays: string[];
  firstResponseMinutes: number;
  resolutionMinutes: number;
};

/** Entrada pública de addMessage (F0-D8e: sem resendOfMessageId; ver createMessage). */
export type AddMessageInput = ActorInput & {
  conversationId: string;
  body: string;
  direction: 'inbound' | 'outbound' | 'internal';
  idempotencyKey: string;
  mentions?: InboxMention[];
  kind?: 'text' | 'audio' | 'image' | 'document';
  mediaAssetId?: string;
  /** F7-B1: modelo aprovado; o texto da conversa é montado no servidor. */
  template?: NonNullable<InboxMessage['template']>;
  category?: NonNullable<InboxMessage['category']>;
  /** F7-B1: quem começou. Ausente = resposta de quem atende. */
  initiative?: NonNullable<InboxMessage['initiative']>;
};

export class InboxService {
  constructor(
    private readonly repository: InboxRepository,
    private readonly now: () => Date = () => new Date(),
    private readonly outbound?: OutboundMessageEnqueuer,
    /** Sem ela (teste de unidade), só vale o cadastro da fila. */
    private readonly people?: InboxPeople,
  ) {}

  async list(scope: InboxScope) {
    validateScope(scope);
    const conversations = await this.repository.listConversations(scope);
    if (conversations.length === 0) return [];
    const conversationIds = conversations.map((conversation) => conversation.id);
    const [messagesByConversationId, recipientsByConversationId] = await Promise.all([
      this.repository.listMessagesByConversationIds(scope, conversationIds),
      this.outbound?.findConversationRecipients(scope, conversationIds) ?? Promise.resolve(new Map()),
    ]);
    return conversations.map((conversation) => ({
      ...conversation,
      ...(recipientsByConversationId.get(conversation.id) ?? {}),
      messages: messagesByConversationId.get(conversation.id) ?? [],
    }));
  }

  async findConversation(scope: InboxScope, id: string) {
    validateScope(scope);
    const conversation = await this.repository.findConversation(scope, id);
    if (!conversation) throw new InboxError('INBOX_CONVERSATION_NOT_FOUND', 'Conversa não encontrada.', 404);
    return conversation;
  }

  async recordAudit(event: InboxAuditEvent) {
    validateScope(event);
    await this.repository.recordAudit(event);
  }

  async findAuditByIdempotency(scope: InboxScope, conversationId: string, action: string, idempotencyHash: string) {
    validateScope(scope);
    return this.repository.findAuditByIdempotency(scope, conversationId, action, idempotencyHash);
  }

  async listQueues(scope: InboxScope) {
    validateScope(scope);
    return this.repository.listQueues(scope);
  }
  async updateQueue(
    input: ActorInput & {
      id: string;
      name?: string | undefined;
      routingMode?: 'manual' | 'round_robin' | 'least_loaded' | 'sla' | undefined;
      maxConcurrentPerAgent?: number | undefined;
      timezone?: string | undefined;
      active?: boolean | undefined;
    },
  ) {
    validateScope(input);
    if (input.timezone) assertTimezone(input.timezone);
    const patch = {
      ...(input.name === undefined ? {} : { name: required(input.name, 'INBOX_QUEUE_NAME_REQUIRED') }),
      ...(input.routingMode === undefined ? {} : { routingMode: input.routingMode }),
      ...(input.maxConcurrentPerAgent === undefined ? {} : { maxConcurrentPerAgent: input.maxConcurrentPerAgent }),
      ...(input.timezone === undefined ? {} : { timezone: input.timezone }),
      ...(input.active === undefined ? {} : { active: input.active }),
    };
    const updated = await this.repository.updateQueue(
      input,
      input.id,
      patch,
      // FIX-F6-FINAL: qual fila; o repositório acrescenta o fuso de antes e o de depois quando ele muda.
      { ...event(input, undefined, 'queue.updated', this.now()), metadata: { queueId: input.id } },
    );
    if (!updated) throw new InboxError('INBOX_QUEUE_NOT_FOUND', 'Queue was not found.', 404);
    return updated;
  }
  async deleteQueue(input: ActorInput & { id: string }) {
    validateScope(input);
    const changed = await this.repository.deleteQueue(
      input,
      input.id,
      event(input, undefined, 'queue.deactivated', this.now()),
    );
    return { deleted: true, changed };
  }
  async listTeams(scope: InboxScope) {
    validateScope(scope);
    return this.repository.listTeams(scope);
  }
  async createTeam(input: ActorInput & { queueId: string; name: string }) {
    validateScope(input);
    await this.requireQueue(input, input.queueId);
    const value = {
      ...input,
      id: randomUUID(),
      name: required(input.name, 'INBOX_TEAM_NAME_REQUIRED'),
      active: true,
    };
    return this.repository.saveTeam(value, event(input, undefined, 'team.created', this.now()));
  }
  async updateTeam(
    input: ActorInput & { id: string; name?: string | undefined; active?: boolean | undefined },
  ) {
    validateScope(input);
    const updated = await this.repository.updateTeam(
      input,
      input.id,
      {
        ...(input.name === undefined ? {} : { name: required(input.name, 'INBOX_TEAM_NAME_REQUIRED') }),
        ...(input.active === undefined ? {} : { active: input.active }),
      },
      event(input, undefined, 'team.updated', this.now()),
    );
    if (!updated) throw new InboxError('INBOX_TEAM_NOT_FOUND', 'Team was not found.', 404);
    return updated;
  }
  async deleteTeam(input: ActorInput & { id: string }) {
    validateScope(input);
    const changed = await this.repository.deleteTeam(
      input,
      input.id,
      event(input, undefined, 'team.deactivated', this.now()),
    );
    return { deleted: true, changed };
  }
  async listMembers(scope: InboxScope, queueId: string) {
    validateScope(scope);
    return this.repository.listMembers(scope, queueId);
  }
  async saveMember(
    input: ActorInput & {
      teamId: string;
      queueId: string;
      actorIdMember: string;
      capacity: number;
      availability: 'online' | 'busy' | 'offline';
    },
  ) {
    validateScope(input);
    await this.requireQueue(input, input.queueId);
    const team = (await this.repository.listTeams(input)).find(
      (item) => item.id === input.teamId && item.queueId === input.queueId,
    );
    if (!team) throw new InboxError('INBOX_TEAM_NOT_FOUND', 'Team was not found.', 404);
    const actorId = required(input.actorIdMember, 'INBOX_MEMBER_ACTOR_REQUIRED');
    // FIX-F7-W2C: só entra pessoa da empresa que pode atender. De outra empresa e inexistente: a mesma recusa.
    if (this.people && (await this.people.attendants(input, [actorId])).length === 0)
      throw new InboxError('INBOX_ASSIGNEE_UNAVAILABLE', 'Esta pessoa não pode atender pela empresa. Escolha alguém da lista.', 409);
    const value = {
      tenantId: input.tenantId,
      companyId: input.companyId,
      id: randomUUID(),
      teamId: input.teamId,
      queueId: input.queueId,
      actorId,
      capacity: input.capacity,
      availability: input.availability,
    };
    return this.repository.saveMember(value, event(input, undefined, 'member.saved', this.now()));
  }
  async deleteMember(input: ActorInput & { id: string }) {
    return this.deleted(
      await this.repository.deleteMember(
        input,
        input.id,
        event(input, undefined, 'member.deleted', this.now()),
      ),
    );
  }
  async listBusinessHours(scope: InboxScope, queueId: string) {
    validateScope(scope);
    return this.repository.listBusinessHours(scope, queueId);
  }
  async replaceBusinessHours(input: ActorInput & { queueId: string; windows: BusinessWindow[] }) {
    validateScope(input);
    await this.requireQueue(input, input.queueId);
    const seen = new Set<string>();
    const values = input.windows.map((window) => {
      if (
        window.weekday < 0 ||
        window.weekday > 6 ||
        !/^\d{2}:\d{2}$/u.test(window.opensAt) ||
        !/^\d{2}:\d{2}$/u.test(window.closesAt) ||
        window.opensAt >= window.closesAt
      )
        throw new InboxError('INBOX_BUSINESS_HOURS_INVALID', 'Business hours are invalid.', 400);
      const key = `${window.weekday}:${window.opensAt}`;
      if (seen.has(key))
        throw new InboxError('INBOX_BUSINESS_HOURS_DUPLICATE', 'Business hours overlap.', 409);
      seen.add(key);
      return { ...input, ...window, id: randomUUID() };
    });
    return this.repository.replaceBusinessHours(
      input,
      input.queueId,
      values,
      event(input, undefined, 'business_hours.replaced', this.now()),
    );
  }
  async listHolidays(scope: InboxScope, queueId: string) {
    validateScope(scope);
    return this.repository.listHolidays(scope, queueId);
  }
  async createHoliday(input: ActorInput & { queueId: string; holidayDate: string; name: string }) {
    validateScope(input);
    await this.requireQueue(input, input.queueId);
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(input.holidayDate))
      throw new InboxError('INBOX_HOLIDAY_DATE_INVALID', 'Holiday date is invalid.', 400);
    return this.repository.saveHoliday(
      { ...input, id: randomUUID(), name: required(input.name, 'INBOX_HOLIDAY_NAME_REQUIRED') },
      event(input, undefined, 'holiday.created', this.now()),
    );
  }
  async updateHoliday(input: ActorInput & { id: string; holidayDate?: string | undefined; name?: string | undefined }) {
    validateScope(input);
    if (input.holidayDate && !/^\d{4}-\d{2}-\d{2}$/u.test(input.holidayDate))
      throw new InboxError('INBOX_HOLIDAY_DATE_INVALID', 'Holiday date is invalid.', 400);
    const updated = await this.repository.updateHoliday(
      input,
      input.id,
      {
        ...(input.holidayDate ? { holidayDate: input.holidayDate } : {}),
        ...(input.name ? { name: required(input.name, 'INBOX_HOLIDAY_NAME_REQUIRED') } : {}),
      },
      event(input, undefined, 'holiday.updated', this.now()),
    );
    if (!updated) throw new InboxError('INBOX_HOLIDAY_NOT_FOUND', 'Holiday was not found.', 404);
    return updated;
  }
  async deleteHoliday(input: ActorInput & { id: string }) {
    return this.deleted(
      await this.repository.deleteHoliday(
        input,
        input.id,
        event(input, undefined, 'holiday.deleted', this.now()),
      ),
    );
  }
  async listLabels(scope: InboxScope) {
    validateScope(scope);
    return this.repository.listLabels(scope);
  }
  async createLabel(input: ActorInput & { name: string; color: string }) {
    validateScope(input);
    if (!/^#[0-9a-f]{6}$/iu.test(input.color))
      throw new InboxError('INBOX_LABEL_COLOR_INVALID', 'Label color must be hexadecimal.', 400);
    return this.repository.saveLabel(
      { ...input, id: randomUUID(), name: required(input.name, 'INBOX_LABEL_NAME_REQUIRED') },
      event(input, undefined, 'label.created', this.now()),
    );
  }
  async updateLabel(input: ActorInput & { id: string; name?: string | undefined; color?: string | undefined }) {
    validateScope(input);
    if (input.color && !/^#[0-9a-f]{6}$/iu.test(input.color))
      throw new InboxError('INBOX_LABEL_COLOR_INVALID', 'Label color must be hexadecimal.', 400);
    const updated = await this.repository.updateLabel(
      input,
      input.id,
      {
        ...(input.name ? { name: required(input.name, 'INBOX_LABEL_NAME_REQUIRED') } : {}),
        ...(input.color ? { color: input.color } : {}),
      },
      event(input, undefined, 'label.updated', this.now()),
    );
    if (!updated) throw new InboxError('INBOX_LABEL_NOT_FOUND', 'Label was not found.', 404);
    return updated;
  }
  async deleteLabel(input: ActorInput & { id: string }) {
    return this.deleted(
      await this.repository.deleteLabel(
        input,
        input.id,
        event(input, undefined, 'label.deleted', this.now()),
      ),
    );
  }
  async listMacros(scope: InboxScope) {
    validateScope(scope);
    return this.repository.listMacros(scope);
  }
  async createMacro(input: ActorInput & { title: string; body: string }) {
    validateScope(input);
    const body = required(input.body, 'INBOX_MACRO_BODY_REQUIRED');
    if (body.length > 10_000)
      throw new InboxError('INBOX_MACRO_BODY_INVALID', 'Macro is too long.', 400);
    return this.repository.saveMacro(
      {
        ...input,
        id: randomUUID(),
        title: required(input.title, 'INBOX_MACRO_TITLE_REQUIRED'),
        body,
        active: true,
        createdBy: input.actorId,
      },
      event(input, undefined, 'macro.created', this.now()),
    );
  }
  async updateMacro(
    input: ActorInput & { id: string; title?: string | undefined; body?: string | undefined; active?: boolean | undefined },
  ) {
    validateScope(input);
    if (input.body && input.body.length > 10_000)
      throw new InboxError('INBOX_MACRO_BODY_INVALID', 'Macro is too long.', 400);
    const updated = await this.repository.updateMacro(
      input,
      input.id,
      {
        ...(input.title ? { title: required(input.title, 'INBOX_MACRO_TITLE_REQUIRED') } : {}),
        ...(input.body ? { body: required(input.body, 'INBOX_MACRO_BODY_REQUIRED') } : {}),
        ...(input.active === undefined ? {} : { active: input.active }),
      },
      event(input, undefined, 'macro.updated', this.now()),
    );
    if (!updated) throw new InboxError('INBOX_MACRO_NOT_FOUND', 'Macro was not found.', 404);
    return updated;
  }
  async deleteMacro(input: ActorInput & { id: string }) {
    return this.deleted(
      await this.repository.deleteMacro(
        input,
        input.id,
        event(input, undefined, 'macro.deleted', this.now()),
      ),
    );
  }
  async createQueue(
    input: ActorInput & {
      name: string;
      routingMode: 'manual' | 'round_robin' | 'least_loaded' | 'sla';
      maxConcurrentPerAgent: number;
      /** Fuso do horário de atendimento da fila; ausente = o da empresa. */
      timezone?: string | undefined;
    },
  ) {
    validateScope(input);
    const name = input.name.trim();
    if (!name) throw new InboxError('INBOX_QUEUE_NAME_REQUIRED', 'Queue name is required.', 400);
    const timezone = input.timezone ?? (this.repository.businessTimeZone ? await this.repository.businessTimeZone(input) : DEFAULT_BUSINESS_TIME_ZONE);
    assertTimezone(timezone);
    const createdAt = this.now();
    const queue = { ...input, id: randomUUID(), name, timezone, active: true };
    return this.repository.createQueue(queue, {
      ...event(input, undefined, 'queue.created', createdAt),
      metadata: { queueId: queue.id },
    });
  }

  async create(
    input: ActorInput & {
      queueId: string;
      customerName: string;
      channel: InboxChannel;
      priority?: InboxPriority;
      schedule?: Schedule;
      recipient?: InboxConversationRecipient;
      providerConversationId?: string;
    },
  ) {
    validateScope(input);
    const queue = await this.repository.findQueue(input, input.queueId);
    if (!queue?.active) throw new InboxError('INBOX_QUEUE_NOT_FOUND', 'Queue was not found.', 404);
    const now = this.now();
    const schedule = input.schedule;
    const due = schedule
      ? {
          firstResponseDueAt: addBusinessMinutes({
            start: now,
            minutes: schedule.firstResponseMinutes,
            timezone: queue.timezone,
            windows: schedule.windows,
            holidays: schedule.holidays,
          }),
          resolutionDueAt: addBusinessMinutes({
            start: now,
            minutes: schedule.resolutionMinutes,
            timezone: queue.timezone,
            windows: schedule.windows,
            holidays: schedule.holidays,
          }),
        }
      : {};
    const assignment =
      queue.routingMode === 'manual'
        ? undefined
        : await this.chooseAssignee(input, queue.id, queue.maxConcurrentPerAgent);
    const conversation: InboxConversation = {
      ...input,
      id: randomUUID(),
      customerName: input.customerName.trim(),
      status: assignment ? 'assigned' : 'open',
      priority: input.priority ?? 'normal',
      version: 1,
      unreadCount: 0,
      createdAt: now,
      updatedAt: now,
      ...due,
      ...(assignment ? { assigneeActorId: assignment } : {}),
    };
    if (!conversation.customerName)
      throw new InboxError('INBOX_CUSTOMER_NAME_REQUIRED', 'Customer name is required.', 400);
    const audit = event(input, conversation.id, 'conversation.created', now, undefined, 1);
    if (!input.recipient) return this.repository.createConversation(conversation, audit);
    if (!this.outbound)
      throw new InboxError('INBOX_OUTBOUND_UNAVAILABLE', 'Outbound delivery is unavailable.', 503);
    // FIX-F7-W1: com máscara, o mesmo número virava outro contato, sem o pedido de sair nem o histórico da pessoa.
    const plain = (value: string) => (input.channel === 'web_chat' ? value.trim() : plainChannelAddress(value.trim()));
    const externalId = plain(input.recipient.externalId);
    if (!externalId)
      throw new InboxError('INBOX_RECIPIENT_REQUIRED', 'A channel recipient is required.', 400);
    const recipient = {
      ...input.recipient,
      externalId,
      ...(input.recipient.phone ? { phone: plain(input.recipient.phone) } : {}),
      displayName: input.recipient.displayName?.trim() || conversation.customerName,
    };
    return this.outbound.createOutboundConversation({
      conversation,
      audit,
      contactId: randomUUID(),
      recipient,
      providerConversationId: (input.providerConversationId && plain(input.providerConversationId)) || externalId,
    });
  }

  async update(
    input: ActorInput & {
      id: string;
      expectedVersion: number;
      status?: InboxStatus;
      priority?: InboxPriority;
      assigneeActorId?: string | null;
      unreadCount?: number;
    },
  ) {
    validateScope(input);
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)
      throw new InboxError('INBOX_VERSION_INVALID', 'A positive expectedVersion is required.', 400);
    const current = await this.requireConversation(input, input.id);
    // Quem perdeu a disputa precisa saber que a conversa mudou, não que está sem vaga.
    if (current.version !== input.expectedVersion) throw versionConflict();
    const patch: InboxConversationPatch = { updatedAt: this.now() };
    if (input.status) {
      patch.status = input.status;
      if (input.status === 'resolved') patch.resolvedAt = this.now();
    }
    if (input.priority) patch.priority = input.priority;
    if (input.unreadCount !== undefined) patch.unreadCount = input.unreadCount;
    if (input.assigneeActorId !== undefined) {
      // Só confere quem ENTRA: conversa antiga, com responsável que saiu, continua podendo ser resolvida.
      if (input.assigneeActorId && input.assigneeActorId !== current.assigneeActorId)
        await this.assertCanReceive(input, current.queueId, input.assigneeActorId);
      patch.assigneeActorId = input.assigneeActorId;
      if (input.assigneeActorId && !input.status) patch.status = 'assigned';
    }
    const updated = await this.repository.compareAndSwapConversation({
      scope: input,
      id: input.id,
      expectedVersion: input.expectedVersion,
      patch,
      audit: {
        ...event(input, input.id, 'conversation.updated', this.now(), input.expectedVersion),
        metadata: {
          fromStatus: current.status,
          toStatus: patch.status ?? current.status,
          fromAssigneeActorId: current.assigneeActorId ?? null,
          toAssigneeActorId: patch.assigneeActorId === undefined ? current.assigneeActorId ?? null : patch.assigneeActorId,
        },
      },
    });
    if (!updated) throw versionConflict();
    return updated;
  }

  async addMessage(input: AddMessageInput) {
    return this.createMessage(input);
  }

  /**
   * F0-D8e: a mensagem é montada por LISTA BRANCA (antes `...input` levava qualquer campo extra
   * ao registro). `resendOfMessageId` não faz parte da entrada pública: só
   * resendUncertainMessage o passa, pelo segundo argumento.
   */
  private async createMessage(input: AddMessageInput, resendOfMessageId?: string) {
    if (input.template && (input.direction !== 'outbound' || input.mediaAssetId || (input.kind && input.kind !== 'text')))
      throw new InboxError('INBOX_TEMPLATE_MESSAGE_INVALID', 'Modelo de mensagem só vale para envio de texto, sem anexo.', 400);
    validateScope(input);
    await this.requireConversation(input, input.conversationId);
    if (!/^[A-Za-z0-9._:-]{16,128}$/u.test(input.idempotencyKey))
      throw new InboxError(
        'INBOX_IDEMPOTENCY_KEY_INVALID',
        'A valid Idempotency-Key is required.',
        400,
      );
    const body = input.body.trim();
    if ((!body && !input.mediaAssetId && !input.template) || body.length > 10_000)
      throw new InboxError(
        'INBOX_MESSAGE_INVALID',
        'Message must contain text or a stored attachment.',
        400,
      );
    if (input.mediaAssetId && (input.direction !== 'outbound' || !input.kind || input.kind === 'text'))
      throw new InboxError('INBOX_MEDIA_MESSAGE_INVALID', 'Stored attachments require an outbound media kind.', 400);
    if (!input.mediaAssetId && input.kind && input.kind !== 'text')
      throw new InboxError('INBOX_MEDIA_ASSET_REQUIRED', 'Media messages require a stored attachment.', 400);
    const existing = await this.repository.findMessageByIdempotency(
      input,
      input.conversationId,
      input.idempotencyKey,
    );
    if (existing) {
      if (
        // F7-B1: o texto do modelo é montado no servidor; o que identifica o pedido é o modelo.
        (!input.template && existing.body !== body) ||
        JSON.stringify(templateKey(existing.template)) !== JSON.stringify(templateKey(input.template)) ||
        existing.direction !== input.direction ||
        existing.kind !== (input.kind ?? 'text') ||
        existing.mediaAssetId !== input.mediaAssetId ||
        JSON.stringify(existing.mentions) !== JSON.stringify(input.mentions ?? [])
      )
        throw new InboxError(
          'INBOX_IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was used with another request.',
          409,
        );
      return existing;
    }
    const now = this.now();
    const mentions = input.mentions ?? [];
    for (const mention of mentions)
      if (
        !mention.actorId.trim() ||
        mention.offset < 0 ||
        mention.length < 1 ||
        body.slice(mention.offset, mention.offset + mention.length).length !== mention.length
      )
        throw new InboxError(
          'INBOX_MENTION_INVALID',
          'Mention ranges must point inside the message.',
          400,
        );
    const message: InboxMessage = {
        tenantId: input.tenantId,
        companyId: input.companyId,
        id: randomUUID(),
        conversationId: input.conversationId,
        direction: input.direction,
        body,
        mentions,
        kind: input.kind ?? 'text',
        ...(input.mediaAssetId ? { mediaAssetId: input.mediaAssetId } : {}),
        deliveryStatus: 'accepted',
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        authorActorId: input.actorId,
        ...(resendOfMessageId ? { resendOfMessageId } : {}),
        ...(input.direction === 'outbound' ? {
          ...(input.initiative ? { initiative: input.initiative } : {}),
          ...(input.template ? { template: { name: input.template.name, language: input.template.language, params: [...input.template.params] } } : {}),
          ...(input.category ? { category: input.category } : {}),
        } : {}),
      };
    const audit = {
        ...event(
          input,
          input.conversationId,
          input.direction === 'internal' ? 'note.created' : resendOfMessageId ? 'message.resent' : 'message.created',
          now,
        ),
        metadata: {
          mentionedActorIds: mentions.map(({ actorId }) => actorId),
          ...(resendOfMessageId ? { resendOfMessageId } : {}),
        },
      };
    if (input.direction === 'outbound') {
      if (!this.outbound)
        throw new InboxError('INBOX_OUTBOUND_UNAVAILABLE', 'Outbound delivery is unavailable.', 503);
      const outboxId = randomUUID();
      return this.outbound.enqueueOutbound({ message, audit, outboxId, correlationId: outboxId });
    }
    return this.repository.createMessage(message, audit);
  }

  /**
   * F0-D8c (DEC-52): reenvio EXPLÍCITO de quem atende para uma mensagem de saída com envio
   * incerto. Cria uma NOVA mensagem com o mesmo conteúdo (nova linha na fila); a original fica
   * como está. Idempotente pelo Idempotency-Key do pedido.
   * F0-D8d: no máximo UM reenvio por original (a nova mensagem guarda resendOfMessageId; o
   * banco tem índice único). O replay pela chave só devolve o reenvio DESTA original.
   */
  async resendUncertainMessage(input: ActorInput & { conversationId: string; messageId: string; idempotencyKey: string }) {
    validateScope(input);
    await this.requireConversation(input, input.conversationId);
    const replay = await this.repository.findMessageByIdempotency(input, input.conversationId, input.idempotencyKey);
    if (replay) {
      if (replay.direction !== 'outbound' || replay.resendOfMessageId !== input.messageId)
        throw new InboxError('INBOX_IDEMPOTENCY_CONFLICT', 'Idempotency-Key was used with another request.', 409);
      return replay;
    }
    const messages = await this.repository.listMessages(input, input.conversationId);
    const original = messages.find((item) => item.id === input.messageId);
    if (!original || original.direction !== 'outbound')
      throw new InboxError('INBOX_MESSAGE_NOT_FOUND', 'Outbound message not found in this conversation.', 404);
    if (original.deliveryStatus !== 'uncertain')
      throw new InboxError('INBOX_MESSAGE_NOT_UNCERTAIN', 'Only a message with an uncertain send can be resent.', 409);
    if (messages.some((item) => item.resendOfMessageId === original.id))
      throw new InboxError('INBOX_MESSAGE_ALREADY_RESENT', 'This message was already resent.', 409);
    return this.createMessage({
      tenantId: input.tenantId, companyId: input.companyId, actorId: input.actorId,
      conversationId: input.conversationId, body: original.body, direction: 'outbound', idempotencyKey: input.idempotencyKey,
      ...(original.kind !== 'text' && original.kind !== 'system' ? { kind: original.kind } : {}),
      ...(original.mediaAssetId ? { mediaAssetId: original.mediaAssetId } : {}),
      ...(original.mentions.length > 0 ? { mentions: original.mentions } : {}),
      ...(original.template ? { template: original.template } : {}),
      ...(original.category ? { category: original.category } : {}),
      ...(original.initiative ? { initiative: original.initiative } : {}),
    }, original.id);
  }

  async listAudit(
    scope: InboxScope,
    filters?: { conversationId?: string; action?: string; limit?: number },
  ) {
    validateScope(scope);
    return this.repository.listAudit(scope, filters);
  }

  private async chooseAssignee(scope: InboxScope, queueId: string, queueCapacity: number) {
    const online = (await this.repository.listMembers(scope, queueId)).filter(
      (member) => member.availability === 'online',
    );
    const known = this.people && new Set((await this.people.attendants(scope, online.map((member) => member.actorId))).map((person) => person.id));
    const members = known ? online.filter((member) => known.has(member.actorId)) : online;
    const loads = await Promise.all(
      members.map(async (member) => ({
        member,
        load: await this.repository.activeAssignments(scope, member.actorId),
      })),
    );
    return loads
      .filter(({ member, load }) => load < Math.min(member.capacity, queueCapacity))
      .sort((a, b) => a.load - b.load || a.member.actorId.localeCompare(b.member.actorId))[0]
      ?.member.actorId;
  }
  /** FIX-F7-W2B: quem pode receber uma conversa desta fila agora, menos quem já está no limite (isso só se sabe na hora de gravar). */
  async listAssignees(scope: InboxScope, queueId: string): Promise<InboxPerson[]> {
    validateScope(scope);
    if (!this.people) return [];
    const [people, members] = await Promise.all([this.people.attendants(scope), this.repository.listMembers(scope, queueId)]);
    const known = new Set(people.map((person) => person.id));
    return people.filter((person) => attendsQueue(person.id, known, members));
  }

  /** FIX-F7-W2C: as pessoas da empresa que podem atender, para escolher quem entra numa fila. */
  async listAttendants(scope: InboxScope): Promise<InboxPerson[]> {
    validateScope(scope);
    return this.people ? this.people.attendants(scope) : [];
  }

  /**
   * Fila com pessoas cadastradas: só elas, presentes, no limite de cada uma. Fila sem nenhuma: qualquer pessoa da empresa que possa
   * atender, no limite da fila. Cadastro com nome digitado não é pessoa. Quem não é da empresa, não existe, saiu ou não tem acesso
   * recebe a MESMA recusa.
   */
  private async assertCanReceive(scope: InboxScope, queueId: string, actorId: string) {
    const queue = await this.repository.findQueue(scope, queueId);
    let members = await this.repository.listMembers(scope, queueId);
    if (this.people) {
      const known = new Set((await this.people.attendants(scope, [actorId, ...members.map((member) => member.actorId)])).map((person) => person.id));
      if (!known.has(actorId))
        throw new InboxError('INBOX_ASSIGNEE_UNAVAILABLE', 'Esta pessoa não pode atender esta conversa.', 409);
      members = members.filter((member) => known.has(member.actorId));
    }
    const member = members.find((item) => item.actorId === actorId && item.availability !== 'offline');
    const openQueue = this.people !== undefined && members.length === 0;
    if (!queue || (!member && !openQueue))
      throw new InboxError('INBOX_ASSIGNEE_UNAVAILABLE', 'Esta pessoa não atende nesta fila ou está ausente.', 409);
    if (
      (await this.repository.activeAssignments(scope, actorId)) >=
      Math.min(queue.maxConcurrentPerAgent, member?.capacity ?? queue.maxConcurrentPerAgent)
    )
      throw new InboxError('INBOX_ASSIGNEE_AT_CAPACITY', 'Esta pessoa já está com o máximo de conversas abertas.', 409);
  }
  private async requireConversation(scope: InboxScope, id: string) {
    const value = await this.repository.findConversation(scope, id);
    if (!value)
      throw new InboxError('INBOX_CONVERSATION_NOT_FOUND', 'Conversa não encontrada.', 404);
    return value;
  }
  private async requireQueue(scope: InboxScope, id: string) {
    const value = await this.repository.findQueue(scope, id);
    if (!value) throw new InboxError('INBOX_QUEUE_NOT_FOUND', 'Queue was not found.', 404);
    return value;
  }
  private deleted(changed: boolean) {
    return { deleted: true, changed };
  }
}

const templateKey = (template: InboxMessage['template']) => (template ? [template.name, template.language, template.params] : null);

const versionConflict = () =>
  new InboxError('INBOX_VERSION_CONFLICT', 'Outra pessoa mudou esta conversa agora. Veja como ela ficou e tente de novo.', 409);

function validateScope(scope: InboxScope) {
  if (!scope.tenantId.trim() || !scope.companyId.trim())
    throw new InboxError('INBOX_SCOPE_REQUIRED', 'Tenant and company are required.', 400);
}
function assertTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
  } catch {
    throw new InboxError('INBOX_TIMEZONE_INVALID', 'Queue timezone is invalid.', 400);
  }
}
function required(value: string, code: string) {
  const trimmed = value.trim();
  if (!trimmed) throw new InboxError(code, 'A required value is empty.', 400);
  return trimmed;
}
function event(
  input: ActorInput,
  conversationId: string | undefined,
  action: string,
  createdAt: Date,
  expectedVersion?: number,
  resultingVersion?: number,
) {
  return {
    id: randomUUID(),
    tenantId: input.tenantId,
    companyId: input.companyId,
    ...(conversationId ? { conversationId } : {}),
    actorId: input.actorId,
    action,
    metadata: {},
    createdAt,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
    ...(resultingVersion === undefined ? {} : { resultingVersion }),
  };
}
