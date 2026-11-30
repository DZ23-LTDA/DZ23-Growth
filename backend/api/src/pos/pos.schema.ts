import {
  sql,
} from 'drizzle-orm';
import {
  boolean,
  index,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const posCashRegisters = pgTable('pos_cash_registers', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  businessUnitId: uuid('business_unit_id'),
  operator: text('operator').notNull(),
  status: text('status').notNull(),
  initialAmount: numeric('initial_amount', { precision: 12, scale: 2 }).notNull(),
  expectedAmount: numeric('expected_amount', { precision: 12, scale: 2 }),
  informedAmount: numeric('informed_amount', { precision: 12, scale: 2 }),
  difference: numeric('difference', { precision: 12, scale: 2 }),
  notes: text('notes'),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_pos_cash_registers_scope').on(table.tenantId, table.companyId, table.businessUnitId),
  index('idx_pos_cash_registers_opened_at').on(table.openedAt),
]);

export const posSales = pgTable('pos_sales', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  businessUnitId: uuid('business_unit_id'),
  registerId: uuid('register_id').notNull().references(() => posCashRegisters.id),
  clientId: text('client_id'),
  vendor: text('vendor'),
  observations: text('observations'),
  discount: numeric('discount', { precision: 12, scale: 2 }).notNull(),
  subtotal: numeric('subtotal', { precision: 12, scale: 2 }).notNull(),
  total: numeric('total', { precision: 12, scale: 2 }).notNull(),
  status: text('status').notNull(),
  cancelReason: text('cancel_reason'),
  canceledAt: timestamp('canceled_at', { withTimezone: true }),
  canceledBy: text('canceled_by'),
  synced: boolean('synced').notNull().default(true),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_pos_sales_scope_created_at').on(table.tenantId, table.companyId, table.businessUnitId, table.createdAt),
  index('idx_pos_sales_register_id').on(table.registerId),
]);

export const posSaleItems = pgTable('pos_sale_items', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  saleId: uuid('sale_id').notNull().references(() => posSales.id),
  productId: text('product_id').notNull(),
  name: text('name').notNull(),
  unitPrice: numeric('unit_price', { precision: 12, scale: 2 }).notNull(),
  quantity: numeric('quantity', { precision: 12, scale: 3 }).notNull(),
  discount: numeric('discount', { precision: 12, scale: 2 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_pos_sale_items_sale_id').on(table.saleId),
  index('idx_pos_sale_items_product_id').on(table.productId),
]);

export const posSalePayments = pgTable('pos_sale_payments', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  saleId: uuid('sale_id').notNull().references(() => posSales.id),
  method: text('method').notNull(),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  installments: numeric('installments', { precision: 3, scale: 0 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_pos_sale_payments_sale_id').on(table.saleId),
]);

export const posCashMovements = pgTable('pos_cash_movements', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  businessUnitId: uuid('business_unit_id'),
  registerId: uuid('register_id').notNull().references(() => posCashRegisters.id),
  saleId: uuid('sale_id').references(() => posSales.id),
  type: text('type').notNull(),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  reason: text('reason'),
  operator: text('operator').notNull(),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_pos_cash_movements_scope_created_at').on(table.tenantId, table.companyId, table.businessUnitId, table.createdAt),
  index('idx_pos_cash_movements_register_id').on(table.registerId),
]);

export const posFinalizeIdempotency = pgTable('pos_finalize_idempotency', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  businessUnitId: uuid('business_unit_id'),
  idempotencyKey: text('idempotency_key').notNull(),
  saleId: uuid('sale_id').references(() => posSales.id),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_pos_finalize_idempotency_scope_key_legacy')
    .on(table.tenantId, table.companyId, table.idempotencyKey)
    .where(sql`${table.businessUnitId} IS NULL`),
  uniqueIndex('uq_pos_finalize_idempotency_scope_key_unit')
    .on(table.tenantId, table.companyId, table.businessUnitId, table.idempotencyKey)
    .where(sql`${table.businessUnitId} IS NOT NULL`),
]);

export const posSaleIntegrationOutbox = pgTable('pos_sale_integration_outbox', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  businessUnitId: uuid('business_unit_id'),
  saleId: uuid('sale_id').notNull().references(() => posSales.id),
  integration: text('integration').notNull(),
  effectKey: text('effect_key'),
  status: text('status').notNull(),
  payload: jsonb('payload').notNull().default({}),
  errorCode: text('error_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp('processed_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_pos_sale_integration_outbox_effect_key')
    .on(table.effectKey)
    .where(sql`${table.effectKey} IS NOT NULL`),
  index('idx_pos_sale_integration_outbox_status').on(table.status),
  index('idx_pos_sale_integration_outbox_scope_created_at').on(table.tenantId, table.companyId, table.businessUnitId, table.createdAt),
  index('idx_pos_sale_integration_outbox_pending_effect_key')
    .on(table.status, table.effectKey)
    .where(sql`${table.effectKey} IS NOT NULL`),
  index('idx_pos_sale_integration_outbox_sale_id').on(table.saleId),
]);

export type PosCashRegisterRow = typeof posCashRegisters.$inferSelect;
export type PosSaleRow = typeof posSales.$inferSelect;
export type PosSaleItemRow = typeof posSaleItems.$inferSelect;
export type PosSalePaymentRow = typeof posSalePayments.$inferSelect;
export type PosCashMovementRow = typeof posCashMovements.$inferSelect;
export type PosSaleIntegrationOutboxRow = typeof posSaleIntegrationOutbox.$inferSelect;
