import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type { EncryptedCredentialEnvelope } from "./integration-connection.types.js";

export const integrationOAuthStates = pgTable("integration_oauth_states", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  companyId: uuid("company_id").notNull(),
  actorId: text("actor_id").notNull(),
  providerId: text("provider_id").notNull(),
  stateHash: text("state_hash").notNull(),
  codeVerifierEnvelope: jsonb("code_verifier_envelope").$type<EncryptedCredentialEnvelope>().notNull(),
  redirectUri: text("redirect_uri").notNull(),
  scopes: jsonb("scopes").$type<string[]>().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex("uq_integration_oauth_states_state_hash").on(table.stateHash),
  index("idx_integration_oauth_states_scope").on(
    table.tenantId,
    table.companyId,
    table.providerId,
    table.expiresAt,
  ),
]);

export const integrationOAuthGrants = pgTable("integration_oauth_grants", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  companyId: uuid("company_id").notNull(),
  providerId: text("provider_id").notNull(),
  tokenEnvelope: jsonb("token_envelope").$type<EncryptedCredentialEnvelope>().notNull(),
  scopes: jsonb("scopes").$type<string[]>().notNull(),
  tokenType: text("token_type").notNull(),
  externalAccountId: text("external_account_id"),
  externalAccountLabel: text("external_account_label"),
  status: text("status").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  refreshExpiresAt: timestamp("refresh_expires_at", { withTimezone: true }),
  lastErrorCode: text("last_error_code"),
  version: integer("version").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (table) => [
  uniqueIndex("uq_integration_oauth_grants_scope_provider").on(
    table.tenantId,
    table.companyId,
    table.providerId,
  ),
  index("idx_integration_oauth_grants_scope").on(table.tenantId, table.companyId, table.status),
]);

export const integrationOAuthAuditEvents = pgTable("integration_oauth_audit_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  companyId: uuid("company_id").notNull(),
  actorId: text("actor_id").notNull(),
  providerId: text("provider_id").notNull(),
  operation: text("operation").notNull(),
  outcome: text("outcome").notNull(),
  grantId: uuid("grant_id"),
  errorCode: text("error_code"),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
}, (table) => [
  index("idx_integration_oauth_audit_scope").on(table.tenantId, table.companyId, table.occurredAt),
]);
