import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const userCredentials = pgTable('user_credentials', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  passwordHash: text('password_hash').notNull(),
  passwordAlgorithm: text('password_algorithm').notNull(),
  passwordVersion: integer('password_version').notNull(),
  status: text('status').notNull(),
  emailVerified: boolean('email_verified').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  rotatedAt: timestamp('rotated_at', { withTimezone: true }),
  lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_user_credentials_user_id').on(table.userId),
  index('idx_user_credentials_user_id').on(table.userId),
  index('idx_user_credentials_status').on(table.status),
  index('idx_user_credentials_password_algorithm').on(table.passwordAlgorithm),
]);

export type UserCredentialRow = typeof userCredentials.$inferSelect;
export type UserCredentialInsert = typeof userCredentials.$inferInsert;
