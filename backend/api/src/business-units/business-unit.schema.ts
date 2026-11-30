import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const businessUnits = pgTable('business_units', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  status: text('status').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_business_units_scope_code').on(table.tenantId, table.companyId, table.code),
  index('idx_business_units_scope_status').on(table.tenantId, table.companyId, table.status),
]);

export const businessUnitMemberships = pgTable('business_unit_memberships', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  businessUnitId: uuid('business_unit_id').notNull(),
  userId: text('user_id').notNull(),
  role: text('role').notNull(),
  status: text('status').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_business_unit_memberships_unit_user').on(table.tenantId, table.companyId, table.businessUnitId, table.userId),
  index('idx_business_unit_memberships_user').on(table.tenantId, table.companyId, table.userId, table.status),
]);
