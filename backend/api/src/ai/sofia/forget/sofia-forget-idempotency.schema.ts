import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import type { SofiaForgetResult, SofiaForgetScope } from './sofia-forget.types.js';

export const sofiaForgetIdempotencyRecords = pgTable('sofia_forget_idempotency_records', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  userId: text('user_id').notNull(),
  scope: text('scope').$type<SofiaForgetScope>().notNull(),
  targetType: text('target_type').$type<SofiaForgetScope>().notNull(),
  targetId: text('target_id'),
  idempotencyKeyHash: text('idempotency_key_hash').notNull(),
  requestHash: text('request_hash').notNull(),
  resultStatus: text('result_status').notNull(),
  resultPayload: jsonb('result_payload').$type<SofiaForgetResult>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_sofia_forget_idempotency_scope_key').on(
    table.tenantId,
    table.userId,
    table.scope,
    table.targetType,
    table.targetId,
    table.idempotencyKeyHash,
  ),
  index('idx_sofia_forget_idempotency_tenant_id').on(table.tenantId),
  index('idx_sofia_forget_idempotency_user_id').on(table.userId),
  index('idx_sofia_forget_idempotency_scope').on(table.scope),
  index('idx_sofia_forget_idempotency_target_id').on(table.targetId),
  index('idx_sofia_forget_idempotency_created_at').on(table.createdAt),
  index('idx_sofia_forget_idempotency_expires_at').on(table.expiresAt),
]);

export type SofiaForgetIdempotencyRecordRow = typeof sofiaForgetIdempotencyRecords.$inferSelect;
export type SofiaForgetIdempotencyRecordInsert = typeof sofiaForgetIdempotencyRecords.$inferInsert;
