import { bigint, boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const userPasskeys = pgTable('user_passkeys', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  credentialId: text('credential_id').notNull(),
  publicKey: text('public_key').notNull(),
  counter: bigint('counter', { mode: 'number' }).notNull().default(0),
  transports: jsonb('transports').$type<string[]>().notNull().default([]),
  deviceType: text('device_type').notNull(),
  backedUp: boolean('backed_up').notNull().default(false),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  /** Suspensa pela redefinição de senha: não entra nem confirma até a pessoa reativar com o aparelho. */
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_user_passkeys_credential').on(table.credentialId),
  index('idx_user_passkeys_user').on(table.userId, table.createdAt),
]);

export const passkeyChallenges = pgTable('passkey_challenges', {
  id: uuid('id').primaryKey(),
  /** Vazio na entrada comum: a resposta é a mesma para todo e-mail e não procura a pessoa. */
  userId: uuid('user_id'),
  challenge: text('challenge').notNull(),
  purpose: text('purpose').notNull(),
  /** Quem pediu: a sessão, o bilhete da revisão ou o login que já provou a senha. Vazio na entrada comum e no próprio bilhete. */
  sessionId: uuid('session_id'),
  /** Endereço em que o desafio foi pedido; a resposta só vale no mesmo. */
  origin: text('origin'),
  attempts: integer('attempts').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_passkey_challenges_value').on(table.challenge),
  index('idx_passkey_challenges_user_purpose').on(table.userId, table.purpose, table.expiresAt),
]);

export type UserPasskeyRow = typeof userPasskeys.$inferSelect;
