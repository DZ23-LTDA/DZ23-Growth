import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const evolutionTenantInstances = pgTable('evolution_tenant_instances', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  instanceName: text('instance_name').notNull(),
  lifecycleStatus: text('lifecycle_status').notNull().default('creating'),
  connectionState: text('connection_state').notNull().default('close'),
  webhookConfiguredAt: timestamp('webhook_configured_at', { withTimezone: true }),
  ownershipConfirmedAt: timestamp('ownership_confirmed_at', { withTimezone: true }),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_evolution_tenant_instances_scope_active').on(table.tenantId, table.companyId),
  uniqueIndex('uq_evolution_tenant_instances_name_active').on(table.instanceName),
  index('idx_evolution_tenant_instances_scope').on(table.tenantId, table.companyId),
  index('idx_evolution_tenant_instances_state').on(table.connectionState),
]);

export type EvolutionTenantInstanceRow = typeof evolutionTenantInstances.$inferSelect;
