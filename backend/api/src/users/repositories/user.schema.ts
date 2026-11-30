import {
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  email: text('email').notNull(),
  name: text('name').notNull(),
  status: text('status').notNull(),
  avatarUrl: text('avatar_url'),
  phone: text('phone'),
  locale: text('locale'),
  timezone: text('timezone'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_users_email').on(table.email),
  index('idx_users_email').on(table.email),
  index('idx_users_status').on(table.status),
  index('idx_users_created_at').on(table.createdAt),
]);

export type UserRow = typeof users.$inferSelect;
export type UserInsert = typeof users.$inferInsert;
