import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import type { DatabaseService } from '../database/index.js';
import { inboxAuditEvents, inboxConversations, inboxMessages } from '../inbox/inbox.schema.js';
import { InboxError } from '../inbox/inbox.types.js';
import { archiveNumber, listNumberChanges, numberAlreadyChanged, undoNumberChange } from './number-changed.js';
import { archivedAddressSql, isArchivedAddress } from './previous-owner.js';
import type { OmnichannelRepository, OutboundDispatchBegin, OutboundDispatchLeaseStore } from './omnichannel.repository.js';
import { inboxChannelDeliveryEvents, inboxChannelOutbox, inboxContacts } from './omnichannel.schema.js';

export class DrizzleOmnichannelRepository implements OmnichannelRepository, OutboundDispatchLeaseStore {
  constructor(private readonly database: DatabaseService) {}

  async createOutboundConversation(input: Parameters<OmnichannelRepository['createOutboundConversation']>[0]) {
    return this.database.withTenantScope(input.conversation, async (tx) => {
      const lockKey = `${input.conversation.tenantId}:${input.conversation.companyId}:${input.conversation.channel}:${input.recipient.externalId}`;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      const now = input.conversation.createdAt;
      await tx.insert(inboxContacts).values({
        id: input.contactId,
        tenantId: input.conversation.tenantId,
        companyId: input.conversation.companyId,
        channel: input.conversation.channel,
        externalId: input.recipient.externalId,
        displayName: input.recipient.displayName,
        email: input.recipient.email ?? null,
        phone: input.recipient.phone ?? null,
        createdAt: now,
        updatedAt: now,
      }).onConflictDoNothing();
      const contacts = await tx.select().from(inboxContacts).where(and(
        eq(inboxContacts.tenantId, input.conversation.tenantId),
        eq(inboxContacts.companyId, input.conversation.companyId),
        eq(inboxContacts.channel, input.conversation.channel),
        eq(inboxContacts.externalId, input.recipient.externalId),
      )).limit(1);
      const contact = contacts[0];
      if (!contact) throw new Error('INBOX_CONTACT_WRITE_FAILED');
      const existing = await tx.select().from(inboxConversations).where(and(
        eq(inboxConversations.tenantId, input.conversation.tenantId),
        eq(inboxConversations.companyId, input.conversation.companyId),
        eq(inboxConversations.contactId, contact.id),
        eq(inboxConversations.channel, input.conversation.channel),
        ne(inboxConversations.status, 'resolved'),
      )).orderBy(desc(inboxConversations.updatedAt)).limit(1);
      if (existing[0]) return conversationWithRecipient(existing[0], contact);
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
      }).returning();
      if (!rows[0]) throw new Error('INBOX_CONVERSATION_WRITE_FAILED');
      await tx.insert(inboxAuditEvents).values({
        ...input.audit,
        conversationId: input.audit.conversationId ?? null,
        expectedVersion: input.audit.expectedVersion ?? null,
        resultingVersion: input.audit.resultingVersion ?? null,
      });
      return conversationWithRecipient(rows[0], contact);
    });
  }

  async numberChanged(input: Parameters<OmnichannelRepository['numberChanged']>[0]) {
    return this.database.withTenantScope(input.scope, (tx) => archiveNumber(tx, input.scope, input));
  }

  async undoNumberChange(input: Parameters<OmnichannelRepository['undoNumberChange']>[0]) {
    const undo = () => this.database.withTenantScope(input.scope, (tx) => undoNumberChange(tx, input.scope, input));
    try {
      return await undo();
    } catch (error) {
      // Uma mensagem nova abriu contato ou conversa neste instante: de novo, já contando com ela.
      if ((error as { cause?: { code?: unknown } }).cause?.code !== '23505') throw error;
      return undo();
    }
  }

  async listNumberChanges(input: Parameters<OmnichannelRepository['listNumberChanges']>[0]) {
    return this.database.withTenantScope(input.scope, (tx) => listNumberChanges(tx, input.scope, input.now));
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
    return this.database.withTenantScope(input.message, async (tx) => {
      const conversations = await tx.select().from(inboxConversations).where(and(
        eq(inboxConversations.tenantId, input.message.tenantId), eq(inboxConversations.companyId, input.message.companyId),
        eq(inboxConversations.id, input.message.conversationId),
      )).limit(1);
      const conversation = conversations[0];
      if (!conversation?.contactId) throw new InboxError('INBOX_OUTBOUND_RECIPIENT_MISSING', 'Conversation has no channel recipient.', 409);
      const recipients = await tx.select({ id: inboxContacts.id, externalId: inboxContacts.externalId }).from(inboxContacts).where(and(
        eq(inboxContacts.tenantId, input.message.tenantId), eq(inboxContacts.companyId, input.message.companyId),
        eq(inboxContacts.id, conversation.contactId), eq(inboxContacts.channel, conversation.channel),
      )).limit(1);
      if (!recipients[0]) throw new InboxError('INBOX_OUTBOUND_RECIPIENT_MISSING', 'Conversation has no channel recipient.', 409);
      if (isArchivedAddress(recipients[0].externalId)) throw numberAlreadyChanged();
      const existing = await tx.select().from(inboxMessages).where(and(
        eq(inboxMessages.tenantId, input.message.tenantId), eq(inboxMessages.companyId, input.message.companyId),
        eq(inboxMessages.conversationId, input.message.conversationId), eq(inboxMessages.idempotencyKey, input.message.idempotencyKey),
      )).limit(1);
      if (existing[0]) {
        if (existing[0].body !== input.message.body || existing[0].direction !== 'outbound'
          || existing[0].kind !== input.message.kind || existing[0].mediaAssetId !== (input.message.mediaAssetId ?? null)
          || existing[0].resendOfMessageId !== (input.message.resendOfMessageId ?? null))
          throw new InboxError('INBOX_IDEMPOTENCY_CONFLICT', 'Idempotency-Key was used with another request.', 409);
        return inboxMessage(existing[0]);
      }
      // F0-D8d: o índice único uq_inbox_messages_resend_of garante um reenvio por original.
      const rows = await tx.insert(inboxMessages).values({ ...input.message, deliveryStatus: 'queued' }).onConflictDoNothing().returning();
      if (!rows[0]) {
        const raced = await tx.select().from(inboxMessages).where(and(
          eq(inboxMessages.tenantId, input.message.tenantId), eq(inboxMessages.companyId, input.message.companyId),
          eq(inboxMessages.conversationId, input.message.conversationId), eq(inboxMessages.idempotencyKey, input.message.idempotencyKey),
        )).limit(1);
        if (!raced[0]) {
          if (input.message.resendOfMessageId) throw new InboxError('INBOX_MESSAGE_ALREADY_RESENT', 'This message was already resent.', 409);
          throw new Error('INBOX_MESSAGE_WRITE_FAILED');
        }
        if (raced[0].body !== input.message.body || raced[0].direction !== 'outbound'
          || raced[0].kind !== input.message.kind || raced[0].mediaAssetId !== (input.message.mediaAssetId ?? null)
          || raced[0].resendOfMessageId !== (input.message.resendOfMessageId ?? null))
          throw new InboxError('INBOX_IDEMPOTENCY_CONFLICT', 'Idempotency-Key was used with another request.', 409);
        return inboxMessage(raced[0]);
      }
      await tx.insert(inboxChannelOutbox).values({
        tenantId: input.message.tenantId, companyId: input.message.companyId, id: input.outboxId,
        messageId: rows[0].id, effect: 'outbound_send', status: 'pending', attempts: 0,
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
    });
  }

  async loadOutboundDispatch(input: Parameters<OmnichannelRepository['loadOutboundDispatch']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const result = await tx.execute(sql`
        SELECT message.body, message.kind, message.media_asset_id, message.provider_message_id, conversation.channel,
          contact.external_id, contact.display_name, contact.email, contact.phone
        FROM inbox_channel_outbox AS outbox
        JOIN inbox_messages AS message ON message.tenant_id = outbox.tenant_id AND message.company_id = outbox.company_id AND message.id = outbox.message_id
        JOIN inbox_conversations AS conversation ON conversation.tenant_id = message.tenant_id AND conversation.company_id = message.company_id AND conversation.id = message.conversation_id
        JOIN inbox_contacts AS contact ON contact.tenant_id = conversation.tenant_id AND contact.company_id = conversation.company_id AND contact.id = conversation.contact_id AND contact.channel = conversation.channel
        WHERE outbox.tenant_id = ${input.scope.tenantId} AND outbox.company_id = ${input.scope.companyId}
          AND outbox.id = ${input.id} AND outbox.message_id = ${input.messageId}
          AND outbox.effect = 'outbound_send' AND message.direction = 'outbound'
          AND NOT ${archivedAddressSql(sql`contact.external_id`)}
        LIMIT 1`);
      const row = result.rows[0] as undefined | { body: string; kind: 'text' | 'audio' | 'image' | 'document'; media_asset_id: string | null; provider_message_id: string | null; channel: Parameters<OmnichannelRepository['updateDelivery']>[0]['channel']; external_id: string; display_name: string; email: string | null; phone: string | null };
      return row ? { scope: input.scope, channel: row.channel, kind: row.kind, body: row.body,
        recipient: { externalId: row.external_id, displayName: row.display_name, ...(row.email ? { email: row.email } : {}), ...(row.phone ? { phone: row.phone } : {}) },
        ...(row.media_asset_id ? { media: { externalId: row.media_asset_id } } : {}),
        ...(row.provider_message_id ? { providerMessageId: row.provider_message_id } : {}) } : undefined;
    });
  }

  async recordOutboundDispatch(input: Parameters<OmnichannelRepository['recordOutboundDispatch']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const rows = await tx.execute(sql`
        UPDATE inbox_messages AS message SET provider_message_id = ${input.providerMessageId}, delivery_status = ${input.status}
        FROM inbox_channel_outbox AS outbox, inbox_conversations AS conversation
        WHERE outbox.tenant_id = ${input.scope.tenantId} AND outbox.company_id = ${input.scope.companyId}
          AND outbox.id = ${input.id} AND outbox.message_id = ${input.messageId} AND outbox.effect = 'outbound_send'
          AND message.tenant_id = outbox.tenant_id AND message.company_id = outbox.company_id AND message.id = outbox.message_id
          AND message.direction = 'outbound' AND (message.provider_message_id IS NULL OR message.provider_message_id = ${input.providerMessageId})
          AND (${input.onlyIfUncorrelated === true}::boolean = false OR message.provider_message_id IS NULL)
          AND conversation.tenant_id = message.tenant_id AND conversation.company_id = message.company_id
          AND conversation.id = message.conversation_id AND conversation.channel = ${input.channel}
        RETURNING message.id, message.conversation_id`);
      if (rows.rows.length !== 1) return false;
      const deliveryRows = await tx.insert(inboxChannelDeliveryEvents).values({ ...input.scope, id: randomUUID(), channel: input.channel,
        providerMessageId: input.providerMessageId, status: input.status, occurredAt: input.occurredAt, createdAt: input.occurredAt }).onConflictDoNothing().returning({ id: inboxChannelDeliveryEvents.id });
      const correlated = rows.rows[0] as { conversation_id: string };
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
      await tx.insert(inboxContacts).values({
        ...input.scope, id: input.contactId, channel: input.channel, externalId: input.message.sender.externalId,
        displayName: input.message.sender.displayName?.trim() || 'Contato', email: input.message.sender.email,
        phone: input.message.sender.phone, createdAt: now, updatedAt: now,
      }).onConflictDoNothing();
      const contacts = await tx.select().from(inboxContacts).where(and(
        eq(inboxContacts.tenantId, input.scope.tenantId), eq(inboxContacts.companyId, input.scope.companyId),
        eq(inboxContacts.channel, input.channel), eq(inboxContacts.externalId, input.message.sender.externalId),
      )).limit(1);
      const contact = contacts[0];
      if (!contact) throw new Error('CHANNEL_CONTACT_WRITE_FAILED');

      const providerConversationId = input.message.providerConversationId ?? input.message.sender.externalId;
      await tx.insert(inboxConversations).values({
        ...input.scope, id: input.conversationId, contactId: contact.id, queueId: input.queueId,
        customerName: contact.displayName, channel: input.channel, providerConversationId,
        status: 'open', priority: 'normal', version: 1, unreadCount: 0, createdAt: now, updatedAt: now,
      }).onConflictDoNothing();
      const conversations = await tx.select().from(inboxConversations).where(and(
        eq(inboxConversations.tenantId, input.scope.tenantId), eq(inboxConversations.companyId, input.scope.companyId),
        eq(inboxConversations.channel, input.channel), eq(inboxConversations.providerConversationId, providerConversationId),
      )).limit(1);
      const conversation = conversations[0];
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
      await tx.update(inboxConversations).set({ unreadCount: sql`${inboxConversations.unreadCount} + 1`, updatedAt: now })
        .where(and(eq(inboxConversations.tenantId, input.scope.tenantId), eq(inboxConversations.companyId, input.scope.companyId), eq(inboxConversations.id, conversation.id)));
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

  async updateDelivery(input: Parameters<OmnichannelRepository['updateDelivery']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const rows = await tx.execute(sql`
        UPDATE inbox_messages AS message SET delivery_status = ${input.status}
        FROM inbox_conversations AS conversation
        WHERE message.tenant_id = ${input.scope.tenantId}
          AND message.company_id = ${input.scope.companyId}
          AND message.provider_message_id = ${input.providerMessageId}
          AND conversation.tenant_id = message.tenant_id
          AND conversation.company_id = message.company_id
          AND conversation.id = message.conversation_id
          AND conversation.channel = ${input.channel}
        RETURNING message.id`);
      if (!rows.rows[0]) return false;
      await tx.insert(inboxChannelDeliveryEvents).values({
        ...input.scope, id: randomUUID(), channel: input.channel, providerMessageId: input.providerMessageId,
        status: input.status, occurredAt: input.occurredAt, createdAt: new Date(),
      }).onConflictDoNothing();
      return true;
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
          SELECT id, status = 'processing' AS recovering FROM inbox_channel_outbox
          WHERE tenant_id = ${input.scope.tenantId} AND company_id = ${input.scope.companyId}
            AND effect = ANY(${effects}::text[])
            AND ((status = 'pending' AND next_attempt_at <= ${input.now})
              OR (status = 'processing' AND lease_expires_at <= ${input.now} AND attempts + 1 < ${input.maxAttempts}))
          ORDER BY next_attempt_at, created_at FOR UPDATE SKIP LOCKED LIMIT ${input.limit}
        )
        UPDATE inbox_channel_outbox AS outbox SET
          attempts = outbox.attempts + CASE WHEN candidates.recovering THEN 1 ELSE 0 END,
          status = 'processing',
          lease_owner = ${input.workerId},
          lease_token = gen_random_uuid(),
          lease_expires_at = ${input.now}::timestamptz + (${input.leaseMs} * interval '1 millisecond'),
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
  const messages = await tx.update(inboxMessages).set({ deliveryStatus: input.status }).where(and(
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
  const messages = await tx.update(inboxMessages).set({ providerMessageId: input.providerMessageId, deliveryStatus: 'accepted' }).where(and(
    eq(inboxMessages.tenantId, scope.tenantId), eq(inboxMessages.companyId, scope.companyId),
    eq(inboxMessages.id, input.messageId), eq(inboxMessages.direction, 'outbound'), sql`${inboxMessages.providerMessageId} IS NULL`,
  )).returning({ id: inboxMessages.id, conversationId: inboxMessages.conversationId });
  const message = messages[0];
  if (!message) return;
  const conversation = (await tx.select({ channel: inboxConversations.channel }).from(inboxConversations).where(and(
    eq(inboxConversations.tenantId, scope.tenantId), eq(inboxConversations.companyId, scope.companyId), eq(inboxConversations.id, message.conversationId),
  )).limit(1))[0];
  await tx.insert(inboxAuditEvents).values({
    ...scope, id: randomUUID(), conversationId: message.conversationId, actorId: 'omnichannel-outbox', action: 'channel.message.dispatched',
    metadata: { ...(conversation ? { channel: conversation.channel } : {}), status: 'accepted', outboxId: input.outboxId,
      providerMessageIdHash: createHash('sha256').update(input.providerMessageId).digest('hex'), cause: 'OUTBOX_LEASE_EXHAUSTED' },
    createdAt: input.now,
  });
}

function inboxMessage(row: typeof inboxMessages.$inferSelect) {
  return {
    tenantId: row.tenantId, companyId: row.companyId, id: row.id, conversationId: row.conversationId,
    direction: row.direction as 'inbound' | 'outbound' | 'internal', kind: row.kind as 'text' | 'audio' | 'image' | 'document' | 'system',
    body: row.body, mentions: row.mentions, ...(row.authorActorId ? { authorActorId: row.authorActorId } : {}),
    ...(row.mediaAssetId ? { mediaAssetId: row.mediaAssetId } : {}),
    ...(row.resendOfMessageId ? { resendOfMessageId: row.resendOfMessageId } : {}),
    deliveryStatus: row.deliveryStatus as 'accepted' | 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'uncertain',
    idempotencyKey: row.idempotencyKey, createdAt: row.createdAt,
  };
}

function contact(row: typeof inboxContacts.$inferSelect) {
  return {
    externalId: row.externalId,
    displayName: row.displayName,
    ...(row.email ? { email: row.email } : {}),
    // Número que mudou de dono: a conversa antiga não aparece mais como se fosse dele.
    ...(row.phone && !isArchivedAddress(row.externalId) ? { phone: row.phone } : {}),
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
