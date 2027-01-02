import { bigint, boolean, date, integer, numeric, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type {
  PaymentMethod,
  SalesDiscountType,
  SalesDocumentKind,
  SalesDocumentStatus,
  SalesOrigin,
} from '../../../shared/src/sales.js';
import type { CommissionTaxBase, PriceTaxMode } from '../../../shared/src/price-tax.js';

/**
 * F2-C2: tabelas da migração 20261202000700_f2_documentos_de_venda.sql. RLS por empresa
 * (`dz23.tenant_id`/`dz23.company_id`); o app não apaga documento nem evento; linhas e parcelas saem
 * só de documento editável (gatilho). Dinheiro em `numeric(14,2)` e quantidade em `numeric(14,4)`
 * (string no driver; centavos e texto decimal no domínio).
 */
const audit = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
};

export const salesDocuments = pgTable('sales_documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  kind: text('kind').$type<SalesDocumentKind>().notNull(),
  number: bigint('number', { mode: 'number' }).notNull(),
  status: text('status').$type<SalesDocumentStatus>().notNull(),
  partyId: uuid('party_id').notNull(),
  salespersonId: uuid('salesperson_id'),
  priceListId: uuid('price_list_id'),
  issueDate: date('issue_date', { mode: 'string' }).notNull(),
  validUntil: date('valid_until', { mode: 'string' }),
  deliveryDate: date('delivery_date', { mode: 'string' }),
  financeCategoryId: text('finance_category_id'),
  costCenterId: text('cost_center_id'),
  bankAccountId: text('bank_account_id'),
  discountType: text('discount_type').$type<SalesDiscountType>().notNull().default('valor'),
  discountPercentBp: integer('discount_percent_bp'),
  itemsTotal: numeric('items_total', { precision: 14, scale: 2 }).notNull(),
  discount: numeric('discount', { precision: 14, scale: 2 }).notNull().default('0'),
  freight: numeric('freight', { precision: 14, scale: 2 }).notNull().default('0'),
  otherCosts: numeric('other_costs', { precision: 14, scale: 2 }).notNull().default('0'),
  /** R27-A3 (migração 20261228000100): total = itens - desconto + frete + outros + tributos por fora (centavos). */
  taxesOnTopCents: bigint('taxes_on_top_cents', { mode: 'number' }).notNull().default(0),
  priceTaxMode: text('price_tax_mode').$type<PriceTaxMode>().notNull().default('inclui'),
  total: numeric('total', { precision: 14, scale: 2 }).notNull(),
  notes: text('notes'),
  internalNotes: text('internal_notes'),
  fiscalNotes: text('fiscal_notes'),
  fiscalOperationNature: text('fiscal_operation_nature'),
  /** F4-H1 (migração 20261210000850). */
  fiscalOperationRuleId: uuid('fiscal_operation_rule_id'),
  origin: text('origin').$type<SalesOrigin>().notNull().default('manual'),
  sourceDocumentId: uuid('source_document_id'),
  /** F5-E4 (migração 20261213001050): a OS faturada (origem `ordem_servico`); sem UPDATE para o dz23_app. */
  serviceOrderId: uuid('service_order_id'),
  opportunityId: uuid('opportunity_id'),
  contractId: uuid('contract_id'),
  ownerId: text('owner_id').notNull(),
  approvedDiscountBy: text('approved_discount_by'),
  isDemo: boolean('is_demo').notNull().default(false),
  legacySource: text('legacy_source'),
  searchText: text('search_text'),
  ...audit,
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const salesDocumentItems = pgTable('sales_document_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  documentId: uuid('document_id').notNull(),
  position: integer('position').notNull(),
  itemId: uuid('item_id').notNull(),
  variantId: uuid('variant_id'),
  description: text('description').notNull(),
  quantity: numeric('quantity', { precision: 14, scale: 4 }).notNull(),
  unitPrice: numeric('unit_price', { precision: 14, scale: 2 }).notNull(),
  discount: numeric('discount', { precision: 14, scale: 2 }).notNull().default('0'),
  cost: numeric('cost', { precision: 14, scale: 2 }),
  lineTotal: numeric('line_total', { precision: 14, scale: 2 }).notNull(),
  allocatedDiscount: numeric('allocated_discount', { precision: 14, scale: 2 }).notNull().default('0'),
  ...audit,
});

export const salesDocumentInstallments = pgTable('sales_document_installments', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  documentId: uuid('document_id').notNull(),
  number: integer('number').notNull(),
  dueDate: date('due_date', { mode: 'string' }).notNull(),
  amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
  method: text('method').$type<PaymentMethod>().notNull(),
  ...audit,
});

export const salesDocumentEvents = pgTable('sales_document_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  documentId: uuid('document_id').notNull(),
  fromStatus: text('from_status').$type<SalesDocumentStatus>(),
  toStatus: text('to_status').$type<SalesDocumentStatus>().notNull(),
  reason: text('reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
  /** O que a pessoa escolheu não mexer ao completar o estoque (`<linha>:<produto>`). Só os relatórios leem. */
  keptLines: text('kept_lines').array(),
});

export const salesSettings = pgTable('sales_settings', {
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  maxDiscountBp: integer('max_discount_bp').notNull().default(10000),
  defaultValidityDays: integer('default_validity_days').notNull().default(30),
  defaultInstallments: integer('default_installments').notNull().default(1),
  defaultIntervalDays: integer('default_interval_days').notNull().default(30),
  quoteFooter: text('quote_footer'),
  /** R27-A3 (migração 20261228000100). */
  priceTaxMode: text('price_tax_mode').$type<PriceTaxMode>().notNull().default('inclui'),
  commissionTaxBase: text('commission_tax_base').$type<CommissionTaxBase>().notNull().default('combinado'),
  ...audit,
}, (table) => [primaryKey({ name: 'sales_settings_pkey', columns: [table.tenantId, table.companyId] })]);

export type SalesDocumentRow = typeof salesDocuments.$inferSelect;
export type SalesDocumentItemRow = typeof salesDocumentItems.$inferSelect;
export type SalesDocumentInstallmentRow = typeof salesDocumentInstallments.$inferSelect;
export type SalesDocumentEventRow = typeof salesDocumentEvents.$inferSelect;
export type SalesSettingsRow = typeof salesSettings.$inferSelect;
