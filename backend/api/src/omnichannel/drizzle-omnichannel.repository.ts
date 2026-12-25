import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { DatabaseService } from '../database/index.js';
import { attendantsIn, attendsQueue } from '../inbox/inbox-people.js';
import { inboxAuditEvents, inboxBusinessHours, inboxConversations, inboxHolidays, inboxMessages, inboxQueues, inboxTeamMembers, inboxTeams } from '../inbox/inbox.schema.js';
import { InboxError } from '../inbox/inbox.types.js';
import { firstResponseDue } from '../inbox/links/conversation-list.repository.js';
import { PostgresLinksStore, replaceChannelIdentity, resolveChannelContact } from '../inbox/links/links.repository.js';
import { markQueued } from '../security/leaving-port.js';
import { planReopen } from './conversation-reopen.js';
import { nextDeliveryStatus } from './delivery-status.js';
import { assertAllowed, messagingOutboundPolicy, parameterNames, renderTemplate } from './outbound-policy.js';
import { reasonFromWebhook } from './provider-reasons.js';
import type { ReopenTrigger } from './conversation-reopen.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { InboxMessage } from '../inbox/inbox.types.js';
import type { ChannelDeliveryStatus } from './omnichannel.types.js';
import type { OutboundPolicy } from './outbound-policy.js';
import type { OmnichannelRepository, OutboundDispatchBegin, OutboundDispatchLeaseStore } from './omnichannel.repository.js';
import { inboxChannelDeliveryEvents, inboxChannelOutbox, inboxContacts } from './omnichannel.schema.js';

/** F7-A1 (J-3): identidades do contato; roda sempre na transação de quem chama. */
const channelLinks = new PostgresLinksStore();

/**
 * JUNCAO-W1 (F7): qual das conversas do contato recebe a mensagem. Depois de uma junção há duas, e a Meta manda a hora em segundos
 * inteiros: o empate precisa cair sempre na mesma, senão a pessoa troca de conversa a cada mensagem.
 */
const currentConversationFirst = [sql`(${inboxConversations.status} = 'resolved')`, desc(inboxConversations.updatedAt), desc(inboxConversations.createdAt), inboxConversations.id];

export class DrizzleOmnichannelRepository implements OmnichannelRepository, OutboundDispatchLeaseStore {
  /** F7-B1: a política de mensagens é a de verdade por padrão. */
  constructor(private readonly database: DatabaseService, private readonly now: () => Date = () => new Date(),
    private readonly policy: OutboundPolicy<DatabaseTransaction> = messagingOutboundPolicy()) {}

  async createOutboundConversation(input: Parameters<OmnichannelRepository['createOutboundConversation']>[0]) {
    return this.database.withTenantScope(input.conversation, async (tx) => (await this.createOutboundConversationIn(tx, input)).conversation);
  }

  /** F7-B7: o mesmo, na transação de quem chama (a régua reserva o dia e enfileira juntos). */
  async createOutboundConversationIn(tx: DatabaseTransaction, input: Parameters<OmnichannelRepository['createOutboundConversation']>[0]) {
    const now = input.conversation.createdAt;
    const scope = { tenantId: input.conversation.tenantId, companyId: input.conversation.companyId };
    // F7-A1 (J-3): o contato é achado por qualquer identidade; a trava por identidade está dentro da resolução.
    const resolved = await resolveChannelContact(channelLinks, tx, {
      scope, channel: input.conversation.channel, externalId: input.recipient.externalId, displayName: input.recipient.displayName,
      email: input.recipient.email ?? null, phone: input.recipient.phone ?? null, identities: [], newContactId: input.contactId, at: now,
    });
    const contact = await contactRow(tx, scope, resolved.contact.id);
    const existing = await tx.select().from(inboxConversations).where(and(
      eq(inboxConversations.tenantId, input.conversation.tenantId),
      eq(inboxConversations.companyId, input.conversation.companyId),
      eq(inboxConversations.contactId, contact.id),
      eq(inboxConversations.channel, input.conversation.channel),
    )).orderBy(...currentConversationFirst).limit(1).for('update');
    if (existing[0]) {
      // F7-A2 (D-4): a conversa é única por contato no canal; a resolvida volta a abrir.
      const conversation = existing[0].status === 'resolved'
        ? await reopenConversation(tx, existing[0], { actorId: input.audit.actorId, trigger: 'outbound_started', now, receivedAt: this.now() })
        : existing[0];
      return { conversation: conversationWithRecipient(conversation, contact), contactId: contact.id };
    }
    const rows = await tx.insert(inboxConversations).values({
      id: input.conversation.id,
      tenantId: input.conversation.tenantId,
      companyId: input.conversation.companyId,
      contactId: contact.id,
      queueId: input.conversation.queueId,
      customerName: input.conversation.customerName,
      channel: input.conversation.channel,
      providerConversationId: input.providerConversationId,
      status: input.conversation.status,
      priority: input.conversation.priority,
      assigneeActorId: input.conversation.assigneeActorId ?? null,
      assigneeTeamId: input.conversation.assigneeTeamId ?? null,
      version: input.conversation.version,
      unreadCount: input.conversation.unreadCount,
      firstResponseDueAt: input.conversation.firstResponseDueAt ?? null,
      resolutionDueAt: input.conversation.resolutionDueAt ?? null,
      firstRespondedAt: input.conversation.firstRespondedAt ?? null,
      resolvedAt: input.conversation.resolvedAt ?? null,
      createdAt: input.conversation.createdAt,
      updatedAt: input.conversation.updatedAt,
    }).onConflictDoNothing().returning();
    // F7-A2: o endereço já é de outro contato. Nunca devolve a conversa dele: a mensagem iria para outra pessoa.
    if (!rows[0]) throw new InboxError('INBOX_PROVIDER_CONVERSATION_TAKEN', 'This channel address already belongs to another conversation.', 409);
    await tx.insert(inboxAuditEvents).values({
      ...input.audit,
      conversationId: input.audit.conversationId ?? null,
      expectedVersion: input.audit.expectedVersion ?? null,
      resultingVersion: input.audit.resultingVersion ?? null,
    });
    return { conversation: conversationWithRecipient(rows[0], contact), contactId: contact.id };
  }

  async findConversationRecipient(scope: Parameters<OmnichannelRepository['findConversationRecipient']>[0], conversationId: string) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx.select({ conversation: inboxConversations, contact: inboxContacts })
        .from(inboxConversations)
        .innerJoin(inboxContacts, and(
          eq(inboxContacts.tenantId, inboxConversations.tenantId),
          eq(inboxContacts.companyId, inboxConversations.companyId),
          eq(inboxContacts.id, inboxConversations.contactId),
          eq(inboxContacts.channel, inboxConversations.channel),
        ))
        .where(and(
          eq(inboxConversations.tenantId, scope.tenantId),
          eq(inboxConversations.companyId, scope.companyId),
          eq(inboxConversations.id, conversationId),
        )).limit(1);
      const row = rows[0];
      return row ? {
        recipient: contact(row.contact),
        providerConversationId: row.conversation.providerConversationId ?? row.contact.externalId,
      } : undefined;
    });
  }

  async findConversationRecipients(scope: Parameters<OmnichannelRepository['findConversationRecipients']>[0], conversationIds: readonly string[]) {
    if (conversationIds.length === 0) return new Map<string, { recipient: ReturnType<typeof contact>; providerConversationId: string }>();
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx.select({ conversation: inboxConversations, contact: inboxContacts })
        .from(inboxConversations)
        .innerJoin(inboxContacts, and(
          eq(inboxContacts.tenantId, inboxConversations.tenantId),
          eq(inboxContacts.companyId, inboxConversations.companyId),
          eq(inboxContacts.id, inboxConversations.contactId),
          eq(inboxContacts.channel, inboxConversations.channel),
        ))
        .where(and(
          eq(inboxConversations.tenantId, scope.tenantId),
          eq(inboxConversations.companyId, scope.companyId),
          inArray(inboxConversations.id, [...conversationIds]),
        ));
      return new Map(rows.map((row) => [row.conversation.id, {
        recipient: contact(row.contact),
        providerConversationId: row.conversation.providerConversationId ?? row.contact.externalId,
      }]));
    });
  }

  async enqueueOutbound(input: Parameters<OmnichannelRepository['enqueueOutbound']>[0]) {
    return this.database.withTenantScope(input.message, (tx) => this.enqueueOutboundIn(tx, input));
  }

  /** F7-B7: o mesmo, na transação de quem chama (a régua reserva o dia e enfileira juntos). */
  async enqueueOutboundIn(tx: DatabaseTransaction, input: Parameters<OmnichannelRepository['enqueueOutbound']>[0]) {
    const conversations = await tx.select().from(inboxConversations).where(and(
      eq(inboxConversations.tenantId, input.message.tenantId), eq(inboxConversations.companyId, input.message.companyId),
      eq(inboxConversations.id, input.message.conversationId),
      // F7-B1: a trava faz a ordem na fila ser a ordem de gravação, mesmo com dois envios ao mesmo tempo.
    )).limit(1).for('update');
    const conversation = conversations[0];
    if (!conversation?.contactId) throw new InboxError('INBOX_OUTBOUND_RECIPIENT_MISSING', 'Conversation has no channel recipient.', 409);
    const recipients = await tx.select({ id: inboxContacts.id }).from(inboxContacts).where(and(
      eq(inboxContacts.tenantId, input.message.tenantId), eq(inboxContacts.companyId, input.message.companyId),
      eq(inboxContacts.id, conversation.contactId), eq(inboxContacts.channel, conversation.channel),
    )).limit(1);
    if (!recipients[0]) throw new InboxError('INBOX_OUTBOUND_RECIPIENT_MISSING', 'Conversation has no channel recipient.', 409);
    const existing = await tx.select().from(inboxMessages).where(and(
      eq(inboxMessages.tenantId, input.message.tenantId), eq(inboxMessages.companyId, input.message.companyId),
      eq(inboxMessages.conversationId, input.message.conversationId), eq(inboxMessages.idempotencyKey, input.message.idempotencyKey),
    )).limit(1);
    if (existing[0]) {
      assertSameRequest(existing[0], input.message);
      return inboxMessage(existing[0]);
    }
    const { tenantId, companyId, template } = input.message;
    const content = template ? await this.policy.template(tx, { tenantId, companyId }, template.name, template.language) : null;
    // F7-B1: a política decide agora e de novo no despacho. Recusou: nada é gravado.
    assertAllowed(await this.policy.decide(tx, { tenantId, companyId }, {
      contactId: conversation.contactId, channel: conversation.channel as Parameters<OmnichannelRepository['updateDelivery']>[0]['channel'], message: input.message,
    }));
    const category = input.message.category === 'marketing' ? 'marketing' as const : content?.category ?? input.message.category;
    const message = { ...input.message, ...(category ? { category } : {}), ...(template && content ? { body: renderTemplate(content, template.params) } : {}) };
    markQueued('mensagem');
    // F0-D8d: o índice único uq_inbox_messages_resend_of garante um reenvio por original.
    const rows = await tx.insert(inboxMessages).values({ ...message, deliveryStatus: 'queued' }).onConflictDoNothing().returning();
    if (!rows[0]) {
      const raced = await tx.select().from(inboxMessages).where(and(
        eq(inboxMessages.tenantId, input.message.tenantId), eq(inboxMessages.companyId, input.message.companyId),
        eq(inboxMessages.conversationId, input.message.conversationId), eq(inboxMessages.idempotencyKey, input.message.idempotencyKey),
      )).limit(1);
      if (!raced[0]) {
        if (input.message.resendOfMessageId) throw new InboxError('INBOX_MESSAGE_ALREADY_RESENT', 'This message was already resent.', 409);
        throw new Error('INBOX_MESSAGE_WRITE_FAILED');
      }
      assertSameRequest(raced[0], input.message);
      return inboxMessage(raced[0]);
    }
    await tx.insert(inboxChannelOutbox).values({
      tenantId: input.message.tenantId, companyId: input.message.companyId, id: input.outboxId,
      messageId: rows[0].id, effect: 'outbound_send', status: 'pending', attempts: 0, conversationId: conversation.id, channel: conversation.channel,
      // F0-B8: vencida já nos dois relógios (o claim do worker dedicado compara com now() do
      // banco; o claim na API, com o relógio da API). Só o relógio da API deixava a linha "no
      // futuro" para o worker quando o servidor do banco estava atrás.
      nextAttemptAt: dueInBothClocks(input.message.createdAt), correlationId: input.correlationId,
      createdAt: input.message.createdAt, updatedAt: input.message.createdAt,
    });
    await tx.insert(inboxAuditEvents).values({
      ...input.audit,
      metadata: { ...input.audit.metadata, channel: conversation.channel, outboxId: input.outboxId, deliveryStatus: 'queued' },
    });
    return inboxMessage(rows[0]);
  }

  async checkOutboundPolicy(input: Parameters<OmnichannelRepository['checkOutboundPolicy']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const [row] = await tx.select({ message: inboxMessages, contactId: inboxConversations.contactId, channel: inboxConversations.channel }).from(inboxMessages)
        .innerJoin(inboxConversations, and(eq(inboxConversations.tenantId, inboxMessages.tenantId), eq(inboxConversations.companyId, inboxMessages.companyId), eq(inboxConversations.id, inboxMessages.conversationId)))
        .where(and(eq(inboxMessages.tenantId, input.scope.tenantId), eq(inboxMessages.companyId, input.scope.companyId), eq(inboxMessages.id, input.messageId))).limit(1);
      if (!row?.contactId) throw new InboxError('INBOX_OUTBOUND_RECIPIENT_MISSING', 'Conversation has no channel recipient.', 409);
      return this.policy.decide(tx, input.scope, { contactId: row.contactId, channel: row.channel as Parameters<OmnichannelRepository['updateDelivery']>[0]['channel'], message: inboxMessage(row.message) });
    });
  }

  async recordOutboundReason(input: Parameters<OmnichannelRepository['recordOutboundReason']>[0]) {
    await this.database.withTenantScope(input.scope, (tx) => tx.update(inboxMessages).set({ reasonCode: input.reasonCode }).where(and(
      eq(inboxMessages.tenantId, input.scope.tenantId), eq(inboxMessages.companyId, input.scope.companyId), eq(inboxMessages.id, input.messageId),
      eq(inboxMessages.direction, 'outbound'), sql`${inboxMessages.providerMessageId} IS NULL`)));
  }

  async loadOutboundDispatch(input: Parameters<OmnichannelRepository['loadOutboundDispatch']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const result = await tx.execute(sql`
        SELECT message.body, message.kind, message.media_asset_id, message.provider_message_id, message.template, conversation.channel,
          contact.external_id, contact.display_name, contact.email, contact.phone
        FROM inbox_channel_outbox AS outbox
        JOIN inbox_messages AS message ON message.tenant_id = outbox.tenant_id AND message.company_id = outbox.company_id AND message.id = outbox.message_id
        JOIN inbox_conversations AS conversation ON conversation.tenant_id = message.tenant_id AND conversation.company_id = message.company_id AND conversation.id = message.conversation_id
        JOIN inbox_contacts AS contact ON contact.tenant_id = conversation.tenant_id AND contact.company_id = conversation.company_id AND contact.id = conversation.contact_id AND contact.channel = conversation.channel
        WHERE outbox.tenant_id = ${input.scope.tenantId} AND outbox.company_id = ${input.scope.companyId}
          AND outbox.id = ${input.id} AND outbox.message_id = ${input.messageId}
          AND outbox.effect = 'outbound_send' AND message.direction = 'outbound'
        LIMIT 1`);
      const row = result.rows[0] as undefined | { body: string; kind: 'text' | 'audio' | 'image' | 'document'; media_asset_id: string | null; provider_message_id: string | null; template: InboxMessage['template'] | null; channel: Parameters<OmnichannelRepository['updateDelivery']>[0]['channel']; external_id: string; display_name: string; email: string | null; phone: string | null };
      const content = row?.template ? await this.policy.template(tx, input.scope, row.template.name, row.template.language) : null;
      return row ? { scope: input.scope, channel: row.channel, kind: row.kind, body: row.body,
        ...(row.template ? { template: { ...row.template, parameterNames: parameterNames(content?.variables ?? []) } } : {}),
        recipient: { externalId: row.external_id, displayName: row.display_name, ...(row.email ? { email: row.email } : {}), ...(row.phone ? { phone: row.phone } : {}) },
        ...(row.media_asset_id ? { media: { externalId: row.media_asset_id } } : {}),
        ...(row.provider_message_id ? { providerMessageId: row.provider_message_id } : {}) } : undefined;
    });
  }

  async recordOutboundDispatch(input: Parameters<OmnichannelRepository['recordOutboundDispatch']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      await lockProviderMessage(tx, input.scope, input.channel, input.providerMessageId);
      const rows = await tx.execute(sql`
        SELECT message.id, message.conversation_id, message.delivery_status, message.provider_message_id
        FROM inbox_messages AS message, inbox_channel_outbox AS outbox, inbox_conversations AS conversation
        WHERE outbox.tenant_id = ${input.scope.tenantId} AND outbox.company_id = ${input.scope.companyId}
          AND outbox.id = ${input.id} AND outbox.message_id = ${input.messageId} AND outbox.effect = 'outbound_send'
          AND message.tenant_id = outbox.tenant_id AND message.company_id = outbox.company_id AND message.id = outbox.message_id
          AND message.direction = 'outbound' AND (message.provider_message_id IS NULL OR message.provider_message_id = ${input.providerMessageId})
          AND (${input.onlyIfUncorrelated === true}::boolean = false OR message.provider_message_id IS NULL)
          AND conversation.tenant_id = message.tenant_id AND conversation.company_id = message.company_id
          AND conversation.id = message.conversation_id AND conversation.channel = ${input.channel}
        FOR UPDATE OF message`);
      if (rows.rows.length !== 1) return false;
      const correlated = rows.rows[0] as { id: string; conversation_id: string; delivery_status: ChannelDeliveryStatus; provider_message_id: string | null };
      // F7-A2: o aviso do provedor pode ter chegado antes deste registro; nada rebaixa o que já se sabe.
      const known = correlated.provider_message_id ? nextDeliveryStatus(correlated.delivery_status, input.status) : input.status;
      const status = await applyStoredDeliveries(tx, input.scope, input.channel, input.providerMessageId, known);
      const failure = status === 'failed' ? await earlyFailure(tx, input.scope, input.channel, input.providerMessageId) : undefined;
      await tx.update(inboxMessages).set({ providerMessageId: input.providerMessageId, deliveryStatus: status, reasonCode: status === 'failed' ? reasonFromWebhook(failure) : null }).where(and(
        eq(inboxMessages.tenantId, input.scope.tenantId), eq(inboxMessages.companyId, input.scope.companyId), eq(inboxMessages.id, correlated.id)));
      if (status === 'failed' && known !== 'failed') await auditDeliveryFailure(tx, { ...input, ...(failure ? { reasonCode: failure } : {}) }, correlated.conversation_id);
      const deliveryRows = await tx.insert(inboxChannelDeliveryEvents).values({ ...input.scope, id: randomUUID(), channel: input.channel,
        providerMessageId: input.providerMessageId, status: input.status, occurredAt: input.occurredAt, createdAt: input.occurredAt }).onConflictDoNothing().returning({ id: inboxChannelDeliveryEvents.id });
      if (deliveryRows[0]) await tx.insert(inboxAuditEvents).values({
        ...input.scope, id: randomUUID(), conversationId: correlated.conversation_id, actorId: 'omnichannel-outbox',
        action: 'channel.message.dispatched', metadata: {
          channel: input.channel, status: input.status, outboxId: input.id,
          providerMessageIdHash: createHash('sha256').update(input.providerMessageId).digest('hex'),
        }, createdAt: input.occurredAt,
      });
      return true;
    });
  }

  async ingest(input: Parameters<OmnichannelRepository['ingest']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const duplicate = await tx.select().from(inboxMessages).where(and(
        eq(inboxMessages.tenantId, input.scope.tenantId), eq(inboxMessages.companyId, input.scope.companyId),
        eq(inboxMessages.providerMessageId, input.message.providerMessageId),
      )).limit(1);
      if (duplicate[0]) return this.existing(tx, input, duplicate[0]);

      const now = input.message.occurredAt;
      const resolved = await resolveChannelContact(channelLinks, tx, {
        scope: input.scope, channel: input.channel, externalId: input.message.sender.externalId, displayName: input.message.sender.displayName ?? '',
        email: input.message.sender.email ?? null, phone: input.message.sender.phone ?? null, identities: input.message.sender.identities ?? [], newContactId: input.contactId, at: now,
      });
      const contact = await contactRow(tx, input.scope, resolved.contact.id);

      const providerConversationId = input.message.providerConversationId ?? input.message.sender.externalId;
      // F7-A1 (J-3): no WhatsApp a conversa é a do contato, venha o aviso com telefone ou com BSUID. No site, cada sessão é uma conversa.
      const ofContact = and(eq(inboxConversations.tenantId, input.scope.tenantId), eq(inboxConversations.companyId, input.scope.companyId), eq(inboxConversations.contactId, contact.id));
      const findConversation = async () => (await tx.select().from(inboxConversations).where(input.channel === 'web_chat'
        ? and(eq(inboxConversations.tenantId, input.scope.tenantId), eq(inboxConversations.companyId, input.scope.companyId),
          eq(inboxConversations.channel, input.channel), eq(inboxConversations.providerConversationId, providerConversationId))
        : ofContact).orderBy(...currentConversationFirst).limit(1).for('update'))[0];
      let conversation = await findConversation();
      // F7-B2 (R-F7-22): só a conversa que nasce ganha prazo aqui.
      const firstDue = conversation ? null : await firstResponseDue(tx, input.scope, input.queueId, { startsAt: now, receivedAt: this.now() });
      // O endereço pode estar na conversa de outro contato (identidade em conferência): a nova nasce sem endereço, nunca na conversa alheia.
      for (const address of input.channel === 'web_chat' ? [providerConversationId] : [providerConversationId, null]) {
        if (conversation) break;
        await tx.insert(inboxConversations).values({
          ...input.scope, id: input.conversationId, contactId: contact.id, queueId: input.queueId,
          customerName: contact.displayName, channel: input.channel, providerConversationId: address,
          status: 'open', priority: 'normal', version: 1, unreadCount: 0, createdAt: now, updatedAt: now, firstResponseDueAt: firstDue,
        }).onConflictDoNothing();
        conversation = await findConversation();
      }
      if (!conversation) throw new Error('CHANNEL_CONVERSATION_WRITE_FAILED');

      const inserted = await tx.insert(inboxMessages).values({
        ...input.scope, id: input.canonicalMessageId, conversationId: conversation.id,
        providerMessageId: input.message.providerMessageId, direction: 'inbound', kind: input.message.kind,
        body: input.message.body, mentions: [], deliveryStatus: 'accepted', idempotencyKey: input.message.idempotencyKey,
        createdAt: now,
      }).onConflictDoNothing().returning();
      if (!inserted[0]) {
        const retried = await tx.select().from(inboxMessages).where(and(
          eq(inboxMessages.tenantId, input.scope.tenantId), eq(inboxMessages.companyId, input.scope.companyId),
          or(
            eq(inboxMessages.providerMessageId, input.message.providerMessageId),
            and(eq(inboxMessages.conversationId, conversation.id), eq(inboxMessages.idempotencyKey, input.message.idempotencyKey)),
          ),
        )).limit(1);
        if (!retried[0]) throw new Error('CHANNEL_MESSAGE_WRITE_FAILED');
        return this.result(contact, conversation, retried[0], true);
      }
      await tx.update(inboxConversations).set({ unreadCount: sql`${inboxConversations.unreadCount} + 1`, updatedAt: sql`GREATEST(${inboxConversations.updatedAt}, ${now.toISOString()}::timestamptz)` })
        .where(and(eq(inboxConversations.tenantId, input.scope.tenantId), eq(inboxConversations.companyId, input.scope.companyId), eq(inboxConversations.id, conversation.id)));
      // F7-A2 (D-4): o cliente voltou; a conversa resolvida volta a aparecer para quem atende.
      if (conversation.status === 'resolved') await reopenConversation(tx, conversation, { actorId: `${input.channel}-webhook`, trigger: 'inbound_message', now, receivedAt: this.now() });
      const outboxRows = await tx.insert(inboxChannelOutbox).values({
        ...input.scope, id: input.outboxId, messageId: inserted[0].id, effect: 'inbound_received', status: 'pending',
        attempts: 0, nextAttemptAt: dueInBothClocks(now), correlationId: input.outboxId, createdAt: now, updatedAt: now,
      }).returning();
      await tx.insert(inboxAuditEvents).values({
        ...input.scope, id: randomUUID(), conversationId: conversation.id, actorId: `${input.channel}-webhook`,
        action: 'channel.message.ingested', metadata: { channel: input.channel, providerMessageIdHash: createHash('sha256').update(input.message.providerMessageId).digest('hex') }, createdAt: now,
      });
      return this.result(contact, conversation, inserted[0], false, outboxRows[0]);
    });
  }

  async waitingReasons(input: Parameters<OmnichannelRepository['waitingReasons']>[0]) {
    if (input.messageIds.length === 0) return new Map<string, string>();
    const { tenantId, companyId } = input.scope;
    return this.database.withTenantScope(input.scope, async (tx) => {
      const found = await tx.execute(sql`SELECT outbox.message_id::text AS id, CASE
          WHEN EXISTS (SELECT 1 FROM inbox_channel_throttles AS throttle WHERE throttle.tenant_id = outbox.tenant_id AND throttle.company_id = outbox.company_id
            AND throttle.channel = outbox.channel AND throttle.paused_until > ${input.now}) THEN 'WHATSAPP_RATE_LIMITED'
          WHEN EXISTS (SELECT 1 FROM inbox_channel_outbox AS ahead WHERE ahead.tenant_id = outbox.tenant_id AND ahead.company_id = outbox.company_id
            AND ahead.conversation_id = outbox.conversation_id AND ahead.effect = 'outbound_send' AND ahead.status IN ('pending', 'processing')
            AND ahead.queue_seq < outbox.queue_seq) THEN 'MESSAGE_WAITING_PREVIOUS'
          WHEN outbox.status = 'pending' AND outbox.attempts > 0 AND outbox.next_attempt_at > ${input.now} THEN 'MESSAGE_RETRY_SCHEDULED'
          ELSE 'MESSAGE_WAITING_TURN' END AS reason
        FROM inbox_channel_outbox AS outbox
        WHERE outbox.tenant_id = ${tenantId} AND outbox.company_id = ${companyId} AND outbox.effect = 'outbound_send' AND outbox.status IN ('pending', 'processing')
          AND outbox.message_id IN (${sql.join(input.messageIds.map((id) => sql`${id}::uuid`), sql`, `)})`);
      return new Map((found.rows as Array<{ id: string; reason: string }>).map((row) => [row.id, row.reason]));
    });
  }

  async updateDelivery(input: Parameters<OmnichannelRepository['updateDelivery']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      await lockProviderMessage(tx, input.scope, input.channel, input.providerMessageId);
      // `uncertain` é conclusão nossa, não aviso do provedor (a tabela não aceita).
      if (input.status !== 'uncertain') await tx.insert(inboxChannelDeliveryEvents).values({
        ...input.scope, id: randomUUID(), channel: input.channel, providerMessageId: input.providerMessageId,
        status: input.status, occurredAt: input.occurredAt, createdAt: new Date(),
      }).onConflictDoNothing();
      let found = await tx.execute(sql`
        SELECT message.id, message.conversation_id, message.delivery_status
        FROM inbox_messages AS message, inbox_conversations AS conversation
        WHERE message.tenant_id = ${input.scope.tenantId}
          AND message.company_id = ${input.scope.companyId}
          AND message.provider_message_id = ${input.providerMessageId}
          AND conversation.tenant_id = message.tenant_id
          AND conversation.company_id = message.company_id
          AND conversation.id = message.conversation_id
          AND conversation.channel = ${input.channel}
        FOR UPDATE OF message`);
      if (found.rows.length === 0 && input.correlationId && UUID.test(input.correlationId)) {
        found = await claimByCorrelation(tx, input, input.correlationId);
      }
      if (found.rows.length === 0 && input.status === 'failed' && input.reasonCode) await keepEarlyFailure(tx, input, input.reasonCode);
      for (const message of found.rows as Array<{ id: string; conversation_id: string; delivery_status: ChannelDeliveryStatus }>) {
        const status = await applyStoredDeliveries(tx, input.scope, input.channel, input.providerMessageId, nextDeliveryStatus(message.delivery_status, input.status));
        if (status === message.delivery_status) continue;
        await tx.update(inboxMessages).set({ deliveryStatus: status, reasonCode: status === 'failed' ? reasonFromWebhook(input.reasonCode) : null }).where(and(
          eq(inboxMessages.tenantId, input.scope.tenantId), eq(inboxMessages.companyId, input.scope.companyId), eq(inboxMessages.id, message.id)));
        if (status === 'failed') await auditDeliveryFailure(tx, input, message.conversation_id);
      }
      return found.rows.length > 0;
    });
  }

  async recordIdentityChange(input: Parameters<OmnichannelRepository['recordIdentityChange']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const next = input.phone ?? input.userId;
      // Mesma chave de trava de createOutboundConversation, em ordem fixa.
      for (const externalId of [...new Set([input.previousUserId, input.userId, input.phone])].filter((value) => value !== undefined).sort()) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.scope.tenantId}:${input.scope.companyId}:${input.channel}:${externalId}`}, 0))`);
      }
      const seen = await tx.execute(sql`SELECT 1 FROM inbox_channel_events
        WHERE tenant_id = ${input.scope.tenantId} AND company_id = ${input.scope.companyId} AND channel = ${input.channel} AND provider_event_id = ${input.providerEventId}`);
      if (seen.rows.length > 0) return 'duplicate' as const;
      const changed = input.previousUserId && next ? (await tx.execute(sql`
        UPDATE inbox_contacts AS contact SET external_id = ${next ?? null}, phone = COALESCE(${input.phone ?? null}, contact.phone), updated_at = ${input.occurredAt}
        WHERE contact.tenant_id = ${input.scope.tenantId} AND contact.company_id = ${input.scope.companyId} AND contact.channel = ${input.channel}
          AND contact.external_id = ${input.previousUserId ?? null} AND contact.phone IS NULL
          AND NOT EXISTS (SELECT 1 FROM inbox_contact_identities AS held WHERE held.tenant_id = contact.tenant_id AND held.company_id = contact.company_id
            AND held.channel = contact.channel AND held.contact_id <> contact.id AND held.replaced_at IS NULL
            AND ((held.kind = 'bsuid' AND held.value = ${input.userId ?? null}) OR (held.kind = 'telefone' AND held.value = ${input.phone ?? null})))
          AND NOT EXISTS (SELECT 1 FROM inbox_contacts AS other WHERE other.tenant_id = contact.tenant_id AND other.company_id = contact.company_id
            AND other.channel = contact.channel AND other.external_id = ${next ?? null})
          AND NOT EXISTS (SELECT 1 FROM inbox_conversations AS taken WHERE taken.tenant_id = contact.tenant_id AND taken.company_id = contact.company_id
            AND taken.channel = contact.channel AND taken.provider_conversation_id = ${next ?? null})
        RETURNING contact.id`)).rows[0] as { id: string } | undefined : undefined;
      const updated = changed !== undefined;
      if (changed && input.previousUserId) await replaceChannelIdentity(channelLinks, tx, {
        scope: input.scope, channel: input.channel, contactId: changed.id, previous: [{ kind: 'bsuid', value: input.previousUserId }], at: input.occurredAt,
        next: [...(input.userId ? [{ kind: 'bsuid' as const, value: input.userId }] : []), ...(input.phone ? [{ kind: 'telefone' as const, value: input.phone }] : [])],
      });
      if (updated) await tx.update(inboxConversations).set({ providerConversationId: next! }).where(and(
        eq(inboxConversations.tenantId, input.scope.tenantId), eq(inboxConversations.companyId, input.scope.companyId),
        eq(inboxConversations.channel, input.channel), eq(inboxConversations.providerConversationId, input.previousUserId!)));
      await tx.execute(sql`INSERT INTO inbox_channel_events (tenant_id, company_id, channel, provider_event_id, event_type, payload_hash, status, reason_code, occurred_at)
        VALUES (${input.scope.tenantId}, ${input.scope.companyId}, ${input.channel}, ${input.providerEventId}, ${input.eventType}, ${input.payloadHash},
          ${updated ? 'processed' : 'accepted'}, ${updated ? null : 'CHANNEL_IDENTITY_REVIEW_REQUIRED'}, ${input.occurredAt})
        ON CONFLICT DO NOTHING`);
      return updated ? 'updated' as const : 'review' as const;
    });
  }

  async claimOutbox(input: Parameters<OmnichannelRepository['claimOutbox']>[0]) {
    // F0-D8e: filtro de efeitos (pausa da rota interna só segura outbound_send).
    const effects = outboxEffectsArray(input.effects ?? ['inbound_received', 'outbound_send']);
    return this.database.withTenantScope(input.scope, async (tx) => {
      // F0-D8c (DEC-52): lease esgotado num passo próprio (ver exhaustLeases).
      await exhaustLeases(tx, { ...input, effects });
      const result = await tx.execute(sql`
        WITH candidates AS (
          SELECT head.id, head.status = 'processing' AS recovering FROM inbox_channel_outbox AS head
          WHERE head.tenant_id = ${input.scope.tenantId} AND head.company_id = ${input.scope.companyId}
            AND head.effect = ANY(${effects}::text[])
            AND ((head.status = 'pending' AND head.next_attempt_at <= ${input.now})
              OR (head.status = 'processing' AND head.lease_expires_at <= ${input.now} AND head.attempts + 1 < ${input.maxAttempts}))
            -- F7-B1: mesmo contrato do claim do worker dedicado (20270101000400): ordem por conversa e espera do provedor.
            AND (head.effect <> 'outbound_send' OR (
              NOT EXISTS (SELECT 1 FROM inbox_channel_outbox AS ahead WHERE ahead.tenant_id = head.tenant_id AND ahead.company_id = head.company_id
                AND ahead.conversation_id = head.conversation_id AND ahead.effect = 'outbound_send' AND ahead.status IN ('pending', 'processing') AND ahead.queue_seq < head.queue_seq)
              AND NOT EXISTS (SELECT 1 FROM inbox_channel_throttles AS throttle WHERE throttle.tenant_id = head.tenant_id AND throttle.company_id = head.company_id
                AND throttle.channel = head.channel AND throttle.paused_until > ${input.now})))
          ORDER BY head.next_attempt_at, head.created_at, head.queue_seq FOR UPDATE OF head SKIP LOCKED LIMIT ${input.limit}
        )
        UPDATE inbox_channel_outbox AS outbox SET
          attempts = outbox.attempts + CASE WHEN candidates.recovering THEN 1 ELSE 0 END,
          status = 'processing',
          lease_owner = ${input.workerId},
          lease_token = gen_random_uuid(),
          lease_expires_at = ${input.now}::timestamptz + (${input.leaseMs} * interval '1 millisecond'),
          claimed_at = clock_timestamp(),
          updated_at = ${input.now}
        FROM candidates WHERE outbox.id = candidates.id
        RETURNING outbox.*`);
      const rows = result.rows as unknown as Array<{ tenant_id: string; company_id: string; id: string; message_id: string; effect: 'inbound_received' | 'outbound_send'; status: string; attempts: number; next_attempt_at: Date | string; lease_owner: string; lease_token: string; lease_expires_at: Date | string; correlation_id: string }>;
      return rows.filter((row) => row.status === 'processing').map((row) => ({ tenantId: row.tenant_id, companyId: row.company_id, id: row.id,
        messageId: row.message_id, effect: row.effect, status: 'processing' as const, attempts: row.attempts,
        // F0-D8e: execute() cru devolve timestamptz como texto; o contrato é Date.
        nextAttemptAt: new Date(row.next_attempt_at), leaseOwner: row.lease_owner, leaseToken: row.lease_token,
        leaseExpiresAt: new Date(row.lease_expires_at), correlationId: row.correlation_id }));
    });
  }

  /** F0-D8f: só a liquidação de leases esgotados (pausa da rota interna); não reclama nada. */
  async settleExhaustedOutbox(input: Parameters<OmnichannelRepository['settleExhaustedOutbox']>[0]) {
    if (input.effects.length === 0) return 0;
    const effects = outboxEffectsArray(input.effects);
    return this.database.withTenantScope(input.scope, (tx) => exhaustLeases(tx, { ...input, effects }));
  }

  async completeOutbox(input: Parameters<OmnichannelRepository['completeOutbox']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => (await tx.update(inboxChannelOutbox).set({
      status: 'completed', reasonCode: null, leaseOwner: null, leaseToken: null, leaseExpiresAt: null, completedAt: input.now, updatedAt: input.now,
    }).where(and(eq(inboxChannelOutbox.tenantId, input.scope.tenantId), eq(inboxChannelOutbox.companyId, input.scope.companyId),
      eq(inboxChannelOutbox.id, input.id), eq(inboxChannelOutbox.status, 'processing'), eq(inboxChannelOutbox.leaseToken, input.leaseToken),
      sql`${inboxChannelOutbox.leaseExpiresAt} > ${input.now}`)).returning({ id: inboxChannelOutbox.id })).length === 1);
  }

  async renewOutbox(input: Parameters<OmnichannelRepository['renewOutbox']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => (await tx.update(inboxChannelOutbox).set({
      leaseExpiresAt: sql`${input.now}::timestamptz + (${input.leaseMs} * interval '1 millisecond')`, updatedAt: input.now,
    }).where(and(eq(inboxChannelOutbox.tenantId, input.scope.tenantId), eq(inboxChannelOutbox.companyId, input.scope.companyId),
      eq(inboxChannelOutbox.id, input.id), eq(inboxChannelOutbox.status, 'processing'), eq(inboxChannelOutbox.leaseToken, input.leaseToken),
      sql`${inboxChannelOutbox.leaseExpiresAt} > ${input.now}`)).returning({ id: inboxChannelOutbox.id })).length === 1);
  }

  async failClaimedOutbox(input: Parameters<OmnichannelRepository['failClaimedOutbox']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      // F0-D8c (DEC-52): envio iniciado (dispatch_token) nunca volta para a fila: vira incerto e
      // o token fica; linha que já tem id do provedor não falha (a próxima conclui already_sent).
      const rows = await tx.update(inboxChannelOutbox).set({ attempts: sql`${inboxChannelOutbox.attempts} + 1`,
        status: sql`CASE WHEN dispatch_token IS NOT NULL OR ${input.permanent === true}::boolean OR ${inboxChannelOutbox.attempts} + 1 >= ${input.maxAttempts} THEN 'dead_letter' ELSE 'pending' END`,
        reasonCode: sql`CASE WHEN dispatch_token IS NOT NULL THEN 'OMNICHANNEL_DISPATCH_UNCERTAIN' ELSE ${input.reasonCode} END`,
        nextAttemptAt: sql`${input.now}::timestamptz + LEAST(interval '5 minutes', interval '1 second' * power(2, ${inboxChannelOutbox.attempts} + 1))`,
        leaseOwner: null, leaseToken: null, leaseExpiresAt: null, updatedAt: input.now,
      }).where(and(eq(inboxChannelOutbox.tenantId, input.scope.tenantId), eq(inboxChannelOutbox.companyId, input.scope.companyId),
        eq(inboxChannelOutbox.id, input.id), eq(inboxChannelOutbox.status, 'processing'), eq(inboxChannelOutbox.leaseToken, input.leaseToken),
        sql`${inboxChannelOutbox.leaseExpiresAt} > ${input.now}`, sql`provider_message_id IS NULL`)).returning();
      const row = rows[0];
      if (row?.status === 'dead_letter' && row.effect === 'outbound_send') {
        const uncertain = row.reasonCode === 'OMNICHANNEL_DISPATCH_UNCERTAIN';
        await settleOutboundMessage(tx, input.scope, { outboxId: row.id, messageId: row.messageId, status: uncertain ? 'uncertain' : 'failed',
          reasonCode: row.reasonCode ?? input.reasonCode, ...(uncertain ? { cause: input.reasonCode } : {}), now: input.now });
      }
      return row ? { ...input.scope, id: row.id, messageId: row.messageId, effect: row.effect as 'inbound_received' | 'outbound_send',
        status: row.status as 'pending' | 'dead_letter', attempts: row.attempts, nextAttemptAt: row.nextAttemptAt,
        correlationId: row.correlationId, ...(row.reasonCode ? { reasonCode: row.reasonCode } : {}) } : undefined;
    });
  }

  /**
   * F0-D8b: id + lease vivo conferidos por begin_omnichannel_outbox_dispatch (SECURITY DEFINER,
   * EXECUTE só para dz23_app). Fora de escopo de inquilino de propósito: a função devolve o
   * escopo da própria linha, e o conteúdo é carregado depois sob RLS desse escopo.
   */
  async beginOutboundDispatch(input: Parameters<OutboundDispatchLeaseStore['beginOutboundDispatch']>[0]): Promise<OutboundDispatchBegin | undefined> {
    const result = await this.database.getClient().transaction(async (tx) => tx.execute(sql`
      SELECT outcome, tenant_id, company_id, message_id, correlation_id, provider_message_id
      FROM public.begin_omnichannel_outbox_dispatch(${input.id}::uuid, ${input.leaseToken}::uuid)`));
    const row = result.rows[0] as undefined | { outcome: OutboundDispatchBegin['outcome']; tenant_id: string; company_id: string; message_id: string; correlation_id: string; provider_message_id: string | null };
    if (!row) return undefined;
    return {
      outcome: row.outcome, scope: { tenantId: row.tenant_id, companyId: row.company_id }, messageId: row.message_id,
      correlationId: row.correlation_id, ...(row.provider_message_id ? { providerMessageId: row.provider_message_id } : {}),
    };
  }

  async finishOutboundDispatch(input: Parameters<OutboundDispatchLeaseStore['finishOutboundDispatch']>[0]): Promise<boolean> {
    const result = await this.database.getClient().transaction(async (tx) => tx.execute(sql`
      SELECT public.finish_omnichannel_outbox_dispatch(${input.id}::uuid, ${input.leaseToken}::uuid, ${input.providerMessageId}::text) AS finished`));
    return (result.rows[0] as { finished?: boolean } | undefined)?.finished === true;
  }

  /** F0-D8c: o provedor não foi chamado; release_omnichannel_outbox_dispatch (EXECUTE só dz23_app). */
  async releaseOutboundDispatch(input: Parameters<OutboundDispatchLeaseStore['releaseOutboundDispatch']>[0]): Promise<boolean> {
    const result = await this.database.getClient().transaction(async (tx) => tx.execute(sql`
      SELECT public.release_omnichannel_outbox_dispatch(${input.id}::uuid, ${input.leaseToken}::uuid) AS released`));
    return (result.rows[0] as { released?: boolean } | undefined)?.released === true;
  }

  /** F0-D8c: resultado desconhecido; mark_omnichannel_outbox_dispatch_uncertain (EXECUTE só dz23_app). */
  async markOutboundDispatchUncertain(input: Parameters<OutboundDispatchLeaseStore['markOutboundDispatchUncertain']>[0]): Promise<boolean> {
    const result = await this.database.getClient().transaction(async (tx) => tx.execute(sql`
      SELECT public.mark_omnichannel_outbox_dispatch_uncertain(${input.id}::uuid, ${input.leaseToken}::uuid, ${input.cause}::text) AS marked`));
    return (result.rows[0] as { marked?: boolean } | undefined)?.marked === true;
  }

  /** F7-B1: o provedor pediu para esperar; defer_omnichannel_dispatch (EXECUTE só dz23_app). */
  async deferOutboundDispatch(input: Parameters<OutboundDispatchLeaseStore['deferOutboundDispatch']>[0]) {
    const result = await this.database.getClient().transaction(async (tx) => tx.execute(sql`
      SELECT public.defer_omnichannel_dispatch(${input.id}::uuid, ${input.leaseToken}::uuid, ${input.reasonCode}::text, ${input.target}::text) AS outcome`));
    return (result.rows[0] as { outcome: 'deferred' | 'expired' | null } | undefined)?.outcome ?? undefined;
  }

  private async existing(tx: Parameters<Parameters<DatabaseService['withTenantScope']>[1]>[0], input: Parameters<OmnichannelRepository['ingest']>[0], message: typeof inboxMessages.$inferSelect) {
    const conversations = await tx.select().from(inboxConversations).where(and(eq(inboxConversations.tenantId, input.scope.tenantId), eq(inboxConversations.companyId, input.scope.companyId), eq(inboxConversations.id, message.conversationId))).limit(1);
    const conversation = conversations[0];
    if (!conversation?.contactId) throw new Error('CHANNEL_CORRELATION_MISSING');
    const contacts = await tx.select().from(inboxContacts).where(and(eq(inboxContacts.tenantId, input.scope.tenantId), eq(inboxContacts.companyId, input.scope.companyId), eq(inboxContacts.id, conversation.contactId))).limit(1);
    if (!contacts[0]) throw new Error('CHANNEL_CONTACT_MISSING');
    return this.result(contacts[0], conversation, message, true);
  }

  private result(contact: typeof inboxContacts.$inferSelect, conversation: typeof inboxConversations.$inferSelect, message: typeof inboxMessages.$inferSelect, duplicate: boolean, outbox?: typeof inboxChannelOutbox.$inferSelect) {
    return {
      duplicate,
      contact: { tenantId: contact.tenantId, companyId: contact.companyId, id: contact.id, channel: contact.channel as Parameters<OmnichannelRepository['ingest']>[0]['channel'], externalId: contact.externalId, displayName: contact.displayName, ...(contact.email ? { email: contact.email } : {}), ...(contact.phone ? { phone: contact.phone } : {}) },
      conversation: { tenantId: conversation.tenantId, companyId: conversation.companyId, id: conversation.id, queueId: conversation.queueId, contactId: contact.id, channel: conversation.channel as Parameters<OmnichannelRepository['ingest']>[0]['channel'], providerConversationId: conversation.providerConversationId ?? contact.externalId },
      message: { tenantId: message.tenantId, companyId: message.companyId, id: message.id, conversationId: message.conversationId, channel: conversation.channel as Parameters<OmnichannelRepository['ingest']>[0]['channel'], providerMessageId: message.providerMessageId ?? message.id, idempotencyKey: message.idempotencyKey, deliveryStatus: message.deliveryStatus as 'accepted' },
      ...(outbox ? { outbox: { tenantId: outbox.tenantId, companyId: outbox.companyId, id: outbox.id, messageId: outbox.messageId, effect: outbox.effect as 'inbound_received', status: outbox.status as 'pending', attempts: outbox.attempts, nextAttemptAt: outbox.nextAttemptAt, correlationId: outbox.correlationId } } : {}),
    };
  }
}

type ScopedTx = Parameters<Parameters<DatabaseService['withTenantScope']>[1]>[0];

async function contactRow(tx: ScopedTx, scope: { tenantId: string; companyId: string }, id: string) {
  const rows = await tx.select().from(inboxContacts).where(and(eq(inboxContacts.tenantId, scope.tenantId), eq(inboxContacts.companyId, scope.companyId), eq(inboxContacts.id, id))).limit(1);
  if (!rows[0]) throw new Error('INBOX_CONTACT_WRITE_FAILED');
  return rows[0];
}

type Scope = { tenantId: string; companyId: string };
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

/**
 * F7-A2: o aviso do provedor e a gravação do envio disputam o mesmo id. A trava faz um enxergar o
 * outro: ou o aviso acha a mensagem, ou a gravação do envio acha o aviso guardado.
 */
async function lockProviderMessage(tx: ScopedTx, scope: Scope, channel: string, providerMessageId: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`delivery:${scope.tenantId}:${scope.companyId}:${channel}:${providerMessageId}`}, 0))`);
}

/** F7-A2: aplica ao status todos os avisos já guardados desta mensagem (a ordem não importa). */
async function applyStoredDeliveries(tx: ScopedTx, scope: Scope, channel: string, providerMessageId: string, start: ChannelDeliveryStatus) {
  const events = await tx.select({ status: inboxChannelDeliveryEvents.status }).from(inboxChannelDeliveryEvents).where(and(
    eq(inboxChannelDeliveryEvents.tenantId, scope.tenantId), eq(inboxChannelDeliveryEvents.companyId, scope.companyId),
    eq(inboxChannelDeliveryEvents.channel, channel), eq(inboxChannelDeliveryEvents.providerMessageId, providerMessageId)));
  return events.reduce((status, event) => nextDeliveryStatus(status, event.status as ChannelDeliveryStatus), start);
}

/**
 * FIX-F7-W2: o aviso de falha pode chegar antes de o envio ser gravado. O código da Meta fica guardado (um por mensagem, sem texto dela)
 * até a mensagem ganhar o id do provedor; sem isso a pessoa veria só "não foi entregue".
 */
const earlyFailureKey = (providerMessageId: string) => `falha:${providerMessageId}`;
async function keepEarlyFailure(tx: ScopedTx, input: { scope: Scope; channel: string; providerMessageId: string; occurredAt: Date }, reasonCode: string) {
  await tx.execute(sql`INSERT INTO inbox_channel_events (tenant_id, company_id, channel, provider_event_id, event_type, payload_hash, status, reason_code, occurred_at)
    VALUES (${input.scope.tenantId}, ${input.scope.companyId}, ${input.channel}, ${earlyFailureKey(input.providerMessageId)}, 'message_failed',
      ${createHash('sha256').update(input.providerMessageId).digest('hex')}, 'accepted', ${reasonCode}, ${input.occurredAt})
    ON CONFLICT DO NOTHING`);
}
async function earlyFailure(tx: ScopedTx, scope: Scope, channel: string, providerMessageId: string): Promise<string | undefined> {
  const found = await tx.execute(sql`SELECT reason_code FROM inbox_channel_events
    WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND channel = ${channel} AND provider_event_id = ${earlyFailureKey(providerMessageId)}`);
  return (found.rows[0] as { reason_code: string } | undefined)?.reason_code;
}

async function auditDeliveryFailure(tx: ScopedTx, input: { scope: Scope; channel: string; providerMessageId: string; reasonCode?: string }, conversationId: string) {
  await tx.insert(inboxAuditEvents).values({
    ...input.scope, id: randomUUID(), conversationId, actorId: `${input.channel}-webhook`, action: 'channel.message.failed',
    metadata: { channel: input.channel, deliveryStatus: 'failed', reasonCode: input.reasonCode ?? 'CHANNEL_DELIVERY_FAILED',
      providerMessageIdHash: createHash('sha256').update(input.providerMessageId).digest('hex') },
    createdAt: new Date(),
  });
}

/**
 * F7-A2: o provedor devolveu a chave da linha de um envio cujo resultado não se sabia (ou cuja
 * resposta ainda não chegou). O aviso prova que o provedor recebeu: a mensagem ganha o id dele, e a
 * linha incerta conclui com o mesmo desfecho de finish_omnichannel_outbox_dispatch. Nada é reenviado.
 */
async function claimByCorrelation(tx: ScopedTx, input: Parameters<OmnichannelRepository['updateDelivery']>[0], correlationId: string) {
  const claimed = await tx.execute(sql`
    UPDATE inbox_channel_outbox AS outbox SET
      provider_message_id = ${input.providerMessageId},
      status = CASE WHEN outbox.status = 'dead_letter' THEN 'completed' ELSE outbox.status END,
      completed_at = CASE WHEN outbox.status = 'dead_letter' THEN now() ELSE outbox.completed_at END,
      reason_code = CASE WHEN outbox.status = 'dead_letter' THEN NULL ELSE outbox.reason_code END,
      updated_at = now()
    FROM inbox_messages AS message, inbox_conversations AS conversation
    WHERE outbox.tenant_id = ${input.scope.tenantId} AND outbox.company_id = ${input.scope.companyId}
      AND outbox.correlation_id = ${correlationId}::uuid AND outbox.effect = 'outbound_send'
      AND outbox.dispatch_token IS NOT NULL AND outbox.provider_message_id IS NULL
      AND (outbox.status = 'processing' OR (outbox.status = 'dead_letter' AND outbox.reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN'))
      AND message.tenant_id = outbox.tenant_id AND message.company_id = outbox.company_id AND message.id = outbox.message_id
      AND message.direction = 'outbound' AND message.provider_message_id IS NULL
      AND conversation.tenant_id = message.tenant_id AND conversation.company_id = message.company_id
      AND conversation.id = message.conversation_id AND conversation.channel = ${input.channel}
    RETURNING message.id, message.conversation_id, message.delivery_status`);
  for (const message of claimed.rows as Array<{ id: string }>) {
    await tx.update(inboxMessages).set({ providerMessageId: input.providerMessageId }).where(and(
      eq(inboxMessages.tenantId, input.scope.tenantId), eq(inboxMessages.companyId, input.scope.companyId), eq(inboxMessages.id, message.id)));
  }
  return claimed;
}

/** F7-A2 (D-4): resolvida → aberta, com a versão e a trilha que a tela e a qualidade já leem. */
async function reopenConversation(tx: ScopedTx, conversation: typeof inboxConversations.$inferSelect, input: {
  actorId: string; trigger: ReopenTrigger; now: Date; receivedAt: Date;
}) {
  const inQueue = <T extends typeof inboxBusinessHours | typeof inboxHolidays>(table: T) => and(
    eq(table.tenantId, conversation.tenantId), eq(table.companyId, conversation.companyId), eq(table.queueId, conversation.queueId));
  const [queue] = await tx.select({ timezone: inboxQueues.timezone }).from(inboxQueues).where(and(
    eq(inboxQueues.tenantId, conversation.tenantId), eq(inboxQueues.companyId, conversation.companyId), eq(inboxQueues.id, conversation.queueId))).limit(1);
  if (!queue) throw new Error('INBOX_QUEUE_MISSING');
  const windows = await tx.select().from(inboxBusinessHours).where(inQueue(inboxBusinessHours));
  const holidays = await tx.select({ date: inboxHolidays.holidayDate }).from(inboxHolidays).where(inQueue(inboxHolidays));
  const [last] = await tx.select({ metadata: inboxAuditEvents.metadata }).from(inboxAuditEvents).where(and(
    eq(inboxAuditEvents.tenantId, conversation.tenantId), eq(inboxAuditEvents.companyId, conversation.companyId),
    eq(inboxAuditEvents.conversationId, conversation.id), eq(inboxAuditEvents.action, 'conversation.reopened'),
  )).orderBy(desc(inboxAuditEvents.resultingVersion)).limit(1);
  const plan = planReopen({
    conversation, trigger: input.trigger, startsAt: input.now, receivedAt: input.receivedAt,
    schedule: { timezone: queue.timezone, windows, holidays: holidays.map((holiday) => holiday.date) },
    keepAssignee: conversation.assigneeActorId ? await stillAttends(tx, conversation, conversation.assigneeActorId) : false,
    ...(last ? { lastReopen: last.metadata } : {}),
  });
  // F7-B2 (R-F7-22): quem espera resposta é o cliente; a empresa que retoma a conversa não ganha prazo novo.
  const firstDue = input.trigger === 'inbound_message'
    ? await firstResponseDue(tx, { tenantId: conversation.tenantId, companyId: conversation.companyId }, conversation.queueId, { startsAt: input.now, receivedAt: input.receivedAt })
    : null;
  const rows = await tx.update(inboxConversations).set({
    status: 'open', resolvedAt: null, version: conversation.version + 1, updatedAt: input.now, firstRespondedAt: null,
    firstResponseDueAt: firstDue ?? plan.firstResponseDueAt, resolutionDueAt: plan.resolutionDueAt, assigneeActorId: plan.assigneeActorId,
  }).where(and(
    eq(inboxConversations.tenantId, conversation.tenantId), eq(inboxConversations.companyId, conversation.companyId), eq(inboxConversations.id, conversation.id),
  )).returning();
  if (!rows[0]) throw new Error('INBOX_CONVERSATION_WRITE_FAILED');
  await tx.insert(inboxAuditEvents).values({
    tenantId: conversation.tenantId, companyId: conversation.companyId, id: randomUUID(), conversationId: conversation.id, actorId: input.actorId,
    action: 'conversation.reopened', expectedVersion: conversation.version, resultingVersion: conversation.version + 1,
    metadata: plan.metadata, createdAt: input.now,
  });
  return rows[0];
}

/** R-F7-20 e FIX-F7-W2C: a mesma regra do assumir (`InboxService.assertCanReceive`), menos o limite de conversas: quem já era responsável não é trocado por estar cheio. */
async function stillAttends(tx: ScopedTx, conversation: typeof inboxConversations.$inferSelect, actorId: string): Promise<boolean> {
  const scope = { tenantId: conversation.tenantId, companyId: conversation.companyId };
  const members = await tx.select({ actorId: inboxTeamMembers.actorId, availability: inboxTeamMembers.availability }).from(inboxTeamMembers)
    .innerJoin(inboxTeams, and(eq(inboxTeams.id, inboxTeamMembers.teamId), eq(inboxTeams.tenantId, scope.tenantId), eq(inboxTeams.companyId, scope.companyId), eq(inboxTeams.active, true)))
    .where(and(eq(inboxTeamMembers.tenantId, scope.tenantId), eq(inboxTeamMembers.companyId, scope.companyId), eq(inboxTeams.queueId, conversation.queueId)));
  const known = new Set((await attendantsIn(tx, scope, [actorId, ...members.map((member) => member.actorId)])).map((person) => person.id));
  return attendsQueue(actorId, known, members);
}

/**
 * F0-D8c (DEC-52): lease esgotado num passo próprio, que marca a mensagem e audita (incerta se o
 * envio começou sem id do provedor); o claim normal não esgota. F0-D8f: o mesmo passo serve à
 * liquidação avulsa durante a pausa (settleExhaustedOutbox). Devolve quantas linhas liquidou.
 */
/** F0-B8: o menor entre o relógio da API e o do banco — a linha nasce vencida para os dois claims. */
function dueInBothClocks(appNow: Date) {
  return sql`LEAST(${appNow.toISOString()}::timestamptz, pg_catalog.now())`;
}

async function exhaustLeases(tx: ScopedTx, input: { scope: { tenantId: string; companyId: string }; limit: number; maxAttempts: number; now: Date; effects: ReturnType<typeof sql.raw> }): Promise<number> {
  const exhausted = await tx.execute(sql`
    WITH expired AS (
      SELECT id FROM inbox_channel_outbox
      WHERE tenant_id = ${input.scope.tenantId} AND company_id = ${input.scope.companyId}
        AND effect = ANY(${input.effects}::text[])
        AND status = 'processing' AND lease_expires_at <= ${input.now} AND attempts + 1 >= ${input.maxAttempts}
      ORDER BY next_attempt_at, created_at FOR UPDATE SKIP LOCKED LIMIT ${input.limit}
    )
    UPDATE inbox_channel_outbox AS outbox SET
      attempts = outbox.attempts + 1,
      -- F0-D8e: com id do provedor a mensagem saiu: conclui (sem reenviar), não dead_letter.
      status = CASE WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN 'completed' ELSE 'dead_letter' END,
      lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
      reason_code = CASE
        WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN NULL
        WHEN outbox.effect = 'outbound_send' AND outbox.dispatch_token IS NOT NULL THEN 'OMNICHANNEL_DISPATCH_UNCERTAIN'
        ELSE 'OUTBOX_LEASE_EXHAUSTED' END,
      dispatch_token = CASE WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN NULL ELSE outbox.dispatch_token END,
      dispatch_started_at = CASE WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN NULL ELSE outbox.dispatch_started_at END,
      completed_at = CASE WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN ${input.now} ELSE outbox.completed_at END,
      updated_at = ${input.now}
    FROM expired WHERE outbox.id = expired.id
    RETURNING outbox.id, outbox.message_id, outbox.effect, outbox.reason_code, outbox.provider_message_id`);
  for (const dead of exhausted.rows as Array<{ id: string; message_id: string; effect: string; reason_code: string; provider_message_id: string | null }>) {
    if (dead.effect !== 'outbound_send') continue;
    if (dead.provider_message_id) {
      await correlateSentMessage(tx, input.scope, { outboxId: dead.id, messageId: dead.message_id, providerMessageId: dead.provider_message_id, now: input.now });
      continue;
    }
    await settleOutboundMessage(tx, input.scope, { outboxId: dead.id, messageId: dead.message_id,
      status: dead.reason_code === 'OMNICHANNEL_DISPATCH_UNCERTAIN' ? 'uncertain' : 'failed', reasonCode: dead.reason_code, cause: 'OUTBOX_LEASE_EXHAUSTED', now: input.now });
  }
  return exhausted.rows.length;
}

/** Literal ARRAY[...] dos efeitos, só com valores da lista fechada (nunca texto do usuário). */
function outboxEffectsArray(effects: readonly string[]) {
  return sql.raw(`ARRAY[${effects.map((effect) => {
    if (effect !== 'inbound_received' && effect !== 'outbound_send') throw new Error('OMNICHANNEL_OUTBOX_EFFECTS_INVALID');
    return `'${effect}'`;
  }).join(', ')}]`);
}

/**
 * F0-D8c: mesmo contrato de omnichannel_outbox_settle_message (migração 20261128160000), no
 * escopo da transação da aplicação (modo `api`): marca a mensagem de saída ainda sem id do
 * provedor e audita (channel.message.uncertain / channel.message.failed).
 */
async function settleOutboundMessage(tx: ScopedTx, scope: { tenantId: string; companyId: string }, input: {
  outboxId: string; messageId: string; status: 'failed' | 'uncertain'; reasonCode: string; cause?: string; now: Date;
}) {
  // F7-B1: o motivo público, com a mesma regra da função do banco (ver settledReason).
  const reasonCode = sql`CASE WHEN ${input.reasonCode}::text IN ('OUTBOUND_PROVIDER_REJECTED', 'OUTBOUND_PROVIDER_NOT_ATTEMPTED') THEN COALESCE(${inboxMessages.reasonCode}, ${input.reasonCode}::text) ELSE ${input.reasonCode}::text END`;
  const messages = await tx.update(inboxMessages).set({ deliveryStatus: input.status, reasonCode }).where(and(
    eq(inboxMessages.tenantId, scope.tenantId), eq(inboxMessages.companyId, scope.companyId),
    eq(inboxMessages.id, input.messageId), eq(inboxMessages.direction, 'outbound'), sql`${inboxMessages.providerMessageId} IS NULL`,
  )).returning({ id: inboxMessages.id, conversationId: inboxMessages.conversationId });
  const message = messages[0];
  if (!message) return;
  await tx.insert(inboxAuditEvents).values({
    ...scope, id: randomUUID(), conversationId: message.conversationId, actorId: 'omnichannel-outbox',
    action: input.status === 'uncertain' ? 'channel.message.uncertain' : 'channel.message.failed',
    metadata: { deliveryStatus: input.status, outboxId: input.outboxId, reasonCode: input.reasonCode, ...(input.cause ? { cause: input.cause } : {}) },
    createdAt: input.now,
  });
}

/** F0-D8e: mesmo contrato do ramo "enviado" do claim SQL (migração 20261128210000). */
async function correlateSentMessage(tx: ScopedTx, scope: { tenantId: string; companyId: string }, input: {
  outboxId: string; messageId: string; providerMessageId: string; now: Date;
}) {
  const conversation = (await tx.select({ channel: inboxConversations.channel }).from(inboxConversations)
    .innerJoin(inboxMessages, and(eq(inboxMessages.tenantId, inboxConversations.tenantId), eq(inboxMessages.companyId, inboxConversations.companyId), eq(inboxMessages.conversationId, inboxConversations.id)))
    .where(and(eq(inboxMessages.tenantId, scope.tenantId), eq(inboxMessages.companyId, scope.companyId), eq(inboxMessages.id, input.messageId))).limit(1))[0];
  // F7-A2: um aviso guardado antes desta correlação vale mais que o "aceito".
  let deliveryStatus: ChannelDeliveryStatus = 'accepted';
  if (conversation) {
    await lockProviderMessage(tx, scope, conversation.channel, input.providerMessageId);
    deliveryStatus = await applyStoredDeliveries(tx, scope, conversation.channel, input.providerMessageId, deliveryStatus);
  }
  const failure = conversation && deliveryStatus === 'failed' ? await earlyFailure(tx, scope, conversation.channel, input.providerMessageId) : undefined;
  const messages = await tx.update(inboxMessages).set({ providerMessageId: input.providerMessageId, deliveryStatus, reasonCode: deliveryStatus === 'failed' ? reasonFromWebhook(failure) : null }).where(and(
    eq(inboxMessages.tenantId, scope.tenantId), eq(inboxMessages.companyId, scope.companyId),
    eq(inboxMessages.id, input.messageId), eq(inboxMessages.direction, 'outbound'), sql`${inboxMessages.providerMessageId} IS NULL`,
  )).returning({ id: inboxMessages.id, conversationId: inboxMessages.conversationId });
  const message = messages[0];
  if (!message) return;
  if (conversation && deliveryStatus === 'failed') await auditDeliveryFailure(tx, { scope, channel: conversation.channel, providerMessageId: input.providerMessageId, ...(failure ? { reasonCode: failure } : {}) }, message.conversationId);
  await tx.insert(inboxAuditEvents).values({
    ...scope, id: randomUUID(), conversationId: message.conversationId, actorId: 'omnichannel-outbox', action: 'channel.message.dispatched',
    metadata: { ...(conversation ? { channel: conversation.channel } : {}), status: 'accepted', outboxId: input.outboxId,
      providerMessageIdHash: createHash('sha256').update(input.providerMessageId).digest('hex'), cause: 'OUTBOX_LEASE_EXHAUSTED' },
    createdAt: input.now,
  });
}

/** A mesma chave só vale para o mesmo pedido. Com modelo, o texto gravado é o montado no servidor: compara o modelo. */
function assertSameRequest(stored: typeof inboxMessages.$inferSelect, wanted: InboxMessage) {
  const key = (template: InboxMessage['template'] | null) => JSON.stringify(template ? [template.name, template.language, template.params] : null);
  if ((!wanted.template && stored.body !== wanted.body) || key(stored.template) !== key(wanted.template) || stored.direction !== 'outbound' || stored.kind !== wanted.kind
    || stored.mediaAssetId !== (wanted.mediaAssetId ?? null) || stored.resendOfMessageId !== (wanted.resendOfMessageId ?? null))
    throw new InboxError('INBOX_IDEMPOTENCY_CONFLICT', 'Idempotency-Key was used with another request.', 409);
}

function inboxMessage(row: typeof inboxMessages.$inferSelect) {
  return {
    tenantId: row.tenantId, companyId: row.companyId, id: row.id, conversationId: row.conversationId,
    direction: row.direction as 'inbound' | 'outbound' | 'internal', kind: row.kind as 'text' | 'audio' | 'image' | 'document' | 'system',
    body: row.body, mentions: row.mentions, ...(row.authorActorId ? { authorActorId: row.authorActorId } : {}),
    ...(row.mediaAssetId ? { mediaAssetId: row.mediaAssetId } : {}),
    ...(row.resendOfMessageId ? { resendOfMessageId: row.resendOfMessageId } : {}),
    ...(row.template ? { template: row.template } : {}),
    ...(row.category ? { category: row.category as NonNullable<InboxMessage['category']> } : {}),
    ...(row.initiative ? { initiative: row.initiative as NonNullable<InboxMessage['initiative']> } : {}),
    ...(row.reasonCode ? { reasonCode: row.reasonCode } : {}),
    deliveryStatus: row.deliveryStatus as 'accepted' | 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'uncertain',
    idempotencyKey: row.idempotencyKey, createdAt: row.createdAt,
  };
}

function contact(row: typeof inboxContacts.$inferSelect) {
  return {
    externalId: row.externalId,
    displayName: row.displayName,
    ...(row.email ? { email: row.email } : {}),
    ...(row.phone ? { phone: row.phone } : {}),
  };
}

function conversationWithRecipient(
  row: typeof inboxConversations.$inferSelect,
  recipientRow: typeof inboxContacts.$inferSelect,
) {
  return {
    tenantId: row.tenantId,
    companyId: row.companyId,
    id: row.id,
    queueId: row.queueId,
    customerName: row.customerName,
    channel: row.channel as Parameters<OmnichannelRepository['createOutboundConversation']>[0]['conversation']['channel'],
    status: row.status as Parameters<OmnichannelRepository['createOutboundConversation']>[0]['conversation']['status'],
    priority: row.priority as Parameters<OmnichannelRepository['createOutboundConversation']>[0]['conversation']['priority'],
    version: row.version,
    unreadCount: row.unreadCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    recipient: contact(recipientRow),
    providerConversationId: row.providerConversationId ?? recipientRow.externalId,
    ...(row.assigneeActorId ? { assigneeActorId: row.assigneeActorId } : {}),
    ...(row.assigneeTeamId ? { assigneeTeamId: row.assigneeTeamId } : {}),
    ...(row.firstResponseDueAt ? { firstResponseDueAt: row.firstResponseDueAt } : {}),
    ...(row.resolutionDueAt ? { resolutionDueAt: row.resolutionDueAt } : {}),
    ...(row.firstRespondedAt ? { firstRespondedAt: row.firstRespondedAt } : {}),
    ...(row.resolvedAt ? { resolvedAt: row.resolvedAt } : {}),
  };
}
