import { boolean, date, integer, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type { CommissionBase, CommissionRuleScope, PriceListAppliesTo, PriceListKind } from './pricing.types.js';
import type { PriceTaxMode } from '../../../shared/src/price-tax.js';

/**
 * F2-C1: tabelas da migração 20261202000600_f2_precos_vendedores_regras.sql. RLS por empresa
 * (`dz23.tenant_id`/`dz23.company_id`); o app não apaga tabela, vendedor nem regra (marca
 * `deleted_at`) e só apaga itens da lista (troca em lote). Dinheiro em `numeric(14,2)` (string no
 * driver, centavos no domínio); percentuais em pontos-base (`integer`).
 */
const audit = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // F3-H3 (migração 20261203000150): updated_at também mantido pelo gatilho trg_<tabela>_touch_updated_at.
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  // F3-H3: autoria obrigatória (NOT NULL e texto não vazio); o tipo obriga todo INSERT a informar.
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
};

export const priceLists = pgTable('price_lists', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  name: text('name').notNull(),
  kind: text('kind').$type<PriceListKind>().notNull(),
  adjustmentBp: integer('adjustment_bp'),
  appliesTo: text('applies_to').$type<PriceListAppliesTo>().notNull().default('todos'),
  validFrom: date('valid_from', { mode: 'string' }),
  validTo: date('valid_to', { mode: 'string' }),
  active: boolean('active').notNull().default(true),
  /** R27-A3 (migração 20261228000100): nulo = o da empresa (`sales_settings`). */
  priceTaxMode: text('price_tax_mode').$type<PriceTaxMode>(),
  ...audit,
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const priceListItems = pgTable('price_list_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  priceListId: uuid('price_list_id').notNull(),
  itemId: uuid('item_id').notNull(),
  variantId: uuid('variant_id'),
  price: numeric('price', { precision: 14, scale: 2 }).notNull(),
  ...audit,
});

export const salespeople = pgTable('salespeople', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  name: text('name').notNull(),
  userId: text('user_id'),
  email: text('email'),
  defaultCommissionBp: integer('default_commission_bp'),
  active: boolean('active').notNull().default(true),
  legacySource: text('legacy_source'),
  ...audit,
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const commissionRules = pgTable('commission_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  salespersonId: uuid('salesperson_id'),
  scope: text('scope').$type<CommissionRuleScope>().notNull(),
  categoryId: uuid('category_id'),
  itemId: uuid('item_id'),
  percentBp: integer('percent_bp').notNull(),
  base: text('base').$type<CommissionBase>().notNull().default('faturamento'),
  validFrom: date('valid_from', { mode: 'string' }),
  validTo: date('valid_to', { mode: 'string' }),
  active: boolean('active').notNull().default(true),
  legacySource: text('legacy_source'),
  ...audit,
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export type PriceListRow = typeof priceLists.$inferSelect;
export type PriceListItemRow = typeof priceListItems.$inferSelect;
export type SalespersonRow = typeof salespeople.$inferSelect;
export type CommissionRuleRow = typeof commissionRules.$inferSelect;
