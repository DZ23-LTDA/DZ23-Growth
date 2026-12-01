import {
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  status: text('status').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_tenants_slug').on(table.slug),
  index('idx_tenants_status').on(table.status),
]);

export const companies = pgTable('companies', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  status: text('status').notNull(),
  // F1-A4: acompanha o ramo gravado em company_settings; NULL é lido como services_and_commerce.
  type: text('type'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_companies_tenant_slug').on(table.tenantId, table.slug),
  index('idx_companies_tenant_id').on(table.tenantId),
  index('idx_companies_status').on(table.status),
]);

export const tenantMemberships = pgTable('tenant_memberships', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  userId: text('user_id').notNull(),
  role: text('role').notNull(),
  status: text('status').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_tenant_memberships_tenant_user').on(table.tenantId, table.userId),
  index('idx_tenant_memberships_tenant_id').on(table.tenantId),
  index('idx_tenant_memberships_user_id').on(table.userId),
  index('idx_tenant_memberships_role').on(table.role),
  index('idx_tenant_memberships_status').on(table.status),
]);

export const companyMemberships = pgTable('company_memberships', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  userId: text('user_id').notNull(),
  role: text('role').notNull(),
  status: text('status').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_company_memberships_tenant_company_user').on(table.tenantId, table.companyId, table.userId),
  index('idx_company_memberships_tenant_id').on(table.tenantId),
  index('idx_company_memberships_company_id').on(table.companyId),
  index('idx_company_memberships_user_id').on(table.userId),
  index('idx_company_memberships_role').on(table.role),
  index('idx_company_memberships_status').on(table.status),
]);

export type TenantRow = typeof tenants.$inferSelect;
export type TenantInsert = typeof tenants.$inferInsert;
export type CompanyRow = typeof companies.$inferSelect;
export type CompanyInsert = typeof companies.$inferInsert;
export type TenantMembershipRow = typeof tenantMemberships.$inferSelect;
export type TenantMembershipInsert = typeof tenantMemberships.$inferInsert;
export type CompanyMembershipRow = typeof companyMemberships.$inferSelect;
export type CompanyMembershipInsert = typeof companyMemberships.$inferInsert;
