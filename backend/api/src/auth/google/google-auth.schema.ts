import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const googleAuthIdentities = pgTable('google_auth_identities', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  subject: text('subject').notNull(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_google_auth_identities_subject').on(table.subject),
  uniqueIndex('uq_google_auth_identities_user').on(table.userId),
  index('idx_google_auth_identities_email').on(table.email),
]);
