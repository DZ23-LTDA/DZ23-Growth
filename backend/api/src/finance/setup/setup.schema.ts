import { bigint, boolean, date, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type { DreGroup } from '../../../../shared/src/finance.js';

/**
 * F3-B1: tabelas da migração 20261203000200_f3_cadastros_financeiros.sql. RLS forçado por empresa
 * (`dz23.tenant_id`/`dz23.company_id`); o app não apaga (desativa com `active = false`); dinheiro em
 * `bigint` centavos (modo `number`: o CHECK do banco limita ao inteiro seguro do JavaScript).
 * `search_text` e `updated_at` são do banco (gatilhos); `system_key` só nasce pelos padrões.
 */
export type CategoryKind = 'receita' | 'despesa';
export const BANK_ACCOUNT_KINDS = ['corrente', 'poupanca', 'caixa', 'cartao_credito', 'aplicacao', 'pagamento'] as const;
export type BankAccountKind = (typeof BANK_ACCOUNT_KINDS)[number];

const created = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
};

export const finCategories = pgTable('fin_categories', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  parentId: uuid('parent_id'),
  name: text('name').notNull(),
  kind: text('kind').$type<CategoryKind>().notNull(),
  dreGroup: text('dre_group').$type<DreGroup>().notNull(),
  systemKey: text('system_key'),
  active: boolean('active').notNull().default(true),
  position: integer('position').notNull().default(0),
  legacySource: text('legacy_source'),
  searchText: text('search_text'),
  ...created,
});

export const finCostCenters = pgTable('fin_cost_centers', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  name: text('name').notNull(),
  code: text('code'),
  active: boolean('active').notNull().default(true),
  legacySource: text('legacy_source'),
  ...created,
});

export const finBankAccounts = pgTable('fin_bank_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  name: text('name').notNull(),
  kind: text('kind').$type<BankAccountKind>().notNull(),
  bankCode: text('bank_code'),
  branch: text('branch'),
  accountNumber: text('account_number'),
  openingBalanceCents: bigint('opening_balance_cents', { mode: 'number' }).notNull().default(0),
  openingDate: date('opening_date', { mode: 'string' }).notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  active: boolean('active').notNull().default(true),
  legacySource: text('legacy_source'),
  ...created,
});

export const finSettings = pgTable('fin_settings', {
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  defaultFineBp: integer('default_fine_bp').notNull().default(200),
  defaultInterestMonthlyBp: integer('default_interest_monthly_bp').notNull().default(100),
  posCashAccountId: uuid('pos_cash_account_id'),
  posCardAccountId: uuid('pos_card_account_id'),
  chargesAccountId: uuid('charges_account_id'),
  paymentBatchAccountId: uuid('payment_batch_account_id'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text('updated_by').notNull(),
});

export type FinCategoryRow = typeof finCategories.$inferSelect;
export type FinCostCenterRow = typeof finCostCenters.$inferSelect;
export type FinBankAccountRow = typeof finBankAccounts.$inferSelect;
export type FinSettingsRow = typeof finSettings.$inferSelect;
