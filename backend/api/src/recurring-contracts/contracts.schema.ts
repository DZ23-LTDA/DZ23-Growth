import { date, integer, jsonb, numeric, pgTable, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type {
  AdjustmentIndex,
  AdjustmentMode,
  BillingFrequency,
  ContractAdjustmentStatus,
  ContractBillingStatus,
  ContractDiscountType,
  ContractPaymentMethod,
  ContractStatus,
} from './contracts.types.js';
import type { PriceTaxMode } from '../../../shared/src/price-tax.js';

/**
 * F2-D1: tabelas da migração 20261202000800_f2_contratos_recorrentes.sql. RLS por empresa
 * (`dz23.tenant_id`/`dz23.company_id`); o app não apaga contrato (marca `deleted_at`), cobrança nem
 * reajuste (mudam de status) e só apaga itens (troca na edição). Dinheiro em `numeric(14,2)`
 * (string no driver, centavos no domínio); `search_text` é sempre do gatilho do banco.
 */
const audit = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
};

export const salesContracts = pgTable('sales_contracts', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  number: integer('number').notNull(),
  partyId: uuid('party_id').notNull(),
  salespersonId: uuid('salesperson_id'),
  status: text('status').$type<ContractStatus>().notNull().default('rascunho'),
  discountType: text('discount_type').$type<ContractDiscountType>().notNull().default('valor'),
  discountAmount: numeric('discount_amount', { precision: 14, scale: 2 }).default('0'),
  discountBp: integer('discount_bp'),
  billingFrequency: text('billing_frequency').$type<BillingFrequency>().notNull().default('mensal'),
  billingDay: smallint('billing_day'),
  startDate: date('start_date', { mode: 'string' }).notNull(),
  endMode: text('end_mode').$type<'sem_fim' | 'ate_data' | 'n_vezes'>().notNull().default('sem_fim'),
  endDate: date('end_date', { mode: 'string' }),
  endCount: integer('end_count'),
  paymentMethod: text('payment_method').$type<ContractPaymentMethod>().notNull().default('a_combinar'),
  generateDaysBefore: integer('generate_days_before').notNull().default(0),
  installmentsPerBilling: smallint('installments_per_billing').notNull().default(1),
  adjustmentMode: text('adjustment_mode').$type<AdjustmentMode>(),
  adjustmentIndex: text('adjustment_index').$type<AdjustmentIndex>(),
  adjustmentPercentBp: integer('adjustment_percent_bp'),
  adjustmentMonth: smallint('adjustment_month'),
  financeCategoryId: text('finance_category_id'),
  costCenterId: text('cost_center_id'),
  bankAccountId: text('bank_account_id'),
  /** R27-A3 (migração 20261228000100): o valor combinado já tem CBS e IBS? */
  priceTaxMode: text('price_tax_mode').$type<PriceTaxMode>().notNull().default('inclui'),
  terms: jsonb('terms'),
  notes: text('notes'),
  billingsGenerated: integer('billings_generated').notNull().default(0),
  nextBillingDate: date('next_billing_date', { mode: 'string' }),
  activatedAt: timestamp('activated_at', { withTimezone: true }),
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  endedOn: date('ended_on', { mode: 'string' }),
  ownerId: text('owner_id').notNull(),
  searchText: text('search_text'),
  legacySource: text('legacy_source'),
  ...audit,
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const salesContractItems = pgTable('sales_contract_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  contractId: uuid('contract_id').notNull(),
  lineNumber: integer('line_number').notNull(),
  itemId: uuid('item_id').notNull(),
  variantId: uuid('variant_id'),
  description: text('description').notNull(),
  quantity: numeric('quantity', { precision: 14, scale: 4 }).notNull(),
  unitPrice: numeric('unit_price', { precision: 14, scale: 2 }).notNull(),
  discountAmount: numeric('discount_amount', { precision: 14, scale: 2 }).notNull().default('0'),
  originUnitPrice: numeric('origin_unit_price', { precision: 14, scale: 2 }),
  ...audit,
});

export const salesContractBillings = pgTable('sales_contract_billings', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  contractId: uuid('contract_id').notNull(),
  competence: text('competence').notNull(),
  dueDate: date('due_date', { mode: 'string' }).notNull(),
  amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
  salesDocumentId: uuid('sales_document_id'),
  status: text('status').$type<ContractBillingStatus>().notNull().default('gerada'),
  ...audit,
});

export const salesContractAdjustments = pgTable('sales_contract_adjustments', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  contractId: uuid('contract_id').notNull(),
  competence: text('competence').notNull(),
  mode: text('mode').$type<AdjustmentMode>().notNull(),
  indexCode: text('index_code').$type<AdjustmentIndex>(),
  accumulatedPercent: numeric('accumulated_percent', { precision: 9, scale: 6 }),
  beforeAmount: numeric('before_amount', { precision: 14, scale: 2 }).notNull(),
  afterAmount: numeric('after_amount', { precision: 14, scale: 2 }),
  status: text('status').$type<ContractAdjustmentStatus>().notNull().default('proposto'),
  notifiedAt: timestamp('notified_at', { withTimezone: true }),
  decidedBy: text('decided_by'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  note: text('note'),
  ...audit,
});

export type SalesContractRow = typeof salesContracts.$inferSelect;
export type SalesContractItemRow = typeof salesContractItems.$inferSelect;
export type SalesContractBillingRow = typeof salesContractBillings.$inferSelect;
export type SalesContractAdjustmentRow = typeof salesContractAdjustments.$inferSelect;
