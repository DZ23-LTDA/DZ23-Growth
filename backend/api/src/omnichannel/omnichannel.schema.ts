import { integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const inboxContacts = pgTable('inbox_contacts', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(),
  channel: text('channel').notNull(), externalId: text('external_id').notNull(), displayName: text('display_name').notNull(),
  email: text('email'), phone: text('phone'), createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
});

export const inboxChannelOutbox = pgTable('inbox_channel_outbox', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(),
  messageId: uuid('message_id').notNull(), effect: text('effect').notNull(), status: text('status').notNull(),
  attempts: integer('attempts').notNull(), nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  reasonCode: text('reason_code'), leaseOwner: text('lease_owner'), leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  leaseToken: uuid('lease_token'), correlationId: uuid('correlation_id').notNull(), completedAt: timestamp('completed_at', { withTimezone: true }),
  // F7-B1: a ordem na fila (queue_seq) é dada pelo banco.
  conversationId: uuid('conversation_id'), channel: text('channel'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(), updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
});

export const inboxChannelDeliveryEvents = pgTable('inbox_channel_delivery_events', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(),
  channel: text('channel').notNull(), providerMessageId: text('provider_message_id').notNull(), status: text('status').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});
