import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const providerWebhookEvidence = pgTable('provider_webhook_evidence', {
  id: uuid('id').primaryKey(),
  scope: text('scope').notNull(),
  credentialKey: text('credential_key').notNull(),
  credentialSource: text('credential_source').notNull(),
  authenticationMethod: text('authentication_method').notNull(),
  payloadHash: text('payload_hash').notNull(),
  requestIdHash: text('request_id_hash').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex('uq_provider_webhook_evidence_scope_payload').on(
    table.scope,
    table.credentialKey,
    table.payloadHash,
  ),
  index('ix_provider_webhook_evidence_lookup').on(
    table.scope,
    table.credentialSource,
    table.credentialKey,
    table.verifiedAt,
  ),
]);
