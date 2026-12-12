import { sql } from 'drizzle-orm';
import { bigint, boolean, date, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type { FinanceDirection, FinanceOrigin, FinancePaymentMethod, InstallmentStatus } from '../../../../shared/src/finance.js';
import type { AttachmentMime, DocumentStatus, LedgerBasis, SettlementKind, SettlementSource } from './ledger.types.js';

/**
 * F3-B2: tabelas da migração 20261203000300_f3_titulos_e_razao.sql. RLS forçado por empresa; dinheiro
 * em `bigint` centavos (modo `number`: o CHECK do banco limita ao inteiro seguro do JavaScript).
 * Só inserção: `fin_settlements`, `fin_ledger_entries`, `fin_transfers`, `fin_renegotiations`,
 * `fin_renegotiation_items`. `paid_cents` e a situação de baixa da parcela são do banco (gatilho da baixa);
 * `search_text`, `updated_at` e `competence` também.
 */
const money = (name: string) => bigint(name, { mode: 'number' });
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const finRenegotiations = pgTable('fin_renegotiations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  direction: text('direction').$type<FinanceDirection>().notNull(),
  partyId: uuid('party_id'),
  adjustmentCents: money('adjustment_cents').notNull().default(0),
  reason: text('reason').notNull(),
  idempotencyKey: text('idempotency_key'),
  createdAt: createdAt(),
  createdBy: text('created_by').notNull(),
});

export const finDocuments = pgTable('fin_documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  direction: text('direction').$type<FinanceDirection>().notNull(),
  partyId: uuid('party_id'),
  description: text('description').notNull(),
  documentNumber: text('document_number'),
  competenceDate: date('competence_date', { mode: 'string' }).notNull(),
  origin: text('origin').$type<FinanceOrigin>().notNull().default('manual'),
  originRef: text('origin_ref'),
  totalCents: money('total_cents').notNull(),
  installmentsCount: integer('installments_count').notNull(),
  fineBp: integer('fine_bp').notNull().default(200),
  interestMonthlyBp: integer('interest_monthly_bp').notNull().default(100),
  status: text('status').$type<DocumentStatus>().notNull().default('ativo'),
  renegotiationId: uuid('renegotiation_id'),
  ownerId: text('owner_id').notNull(),
  notes: text('notes'),
  idempotencyKey: text('idempotency_key'),
  legacySource: text('legacy_source'),
  searchText: text('search_text'),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
});

export const finAllocations = pgTable('fin_allocations', {
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  documentId: uuid('document_id').notNull(),
  line: integer('line').notNull(),
  categoryId: uuid('category_id').notNull(),
  costCenterId: uuid('cost_center_id'),
  amountCents: money('amount_cents').notNull(),
  createdAt: createdAt(),
  createdBy: text('created_by').notNull(),
}, (table) => [primaryKey({ columns: [table.documentId, table.line] })]);

export const finInstallments = pgTable('fin_installments', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  documentId: uuid('document_id').notNull(),
  number: integer('number').notNull(),
  dueDate: date('due_date', { mode: 'string' }).notNull(),
  amountCents: money('amount_cents').notNull(),
  discountCents: money('discount_cents').notNull().default(0),
  discountUntil: date('discount_until', { mode: 'string' }),
  status: text('status').$type<InstallmentStatus>().notNull().default('aberta'),
  paidCents: money('paid_cents').notNull().default(0),
  expectedBankAccountId: uuid('expected_bank_account_id'),
  paymentMethod: text('payment_method').$type<FinancePaymentMethod>(),
  ownerId: text('owner_id').notNull(),
  dunningPaused: boolean('dunning_paused').notNull().default(false),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  cancelReason: text('cancel_reason'),
  legacySource: text('legacy_source'),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
});

export const finRenegotiationItems = pgTable('fin_renegotiation_items', {
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  renegotiationId: uuid('renegotiation_id').notNull(),
  installmentId: uuid('installment_id').notNull(),
  openCents: money('open_cents').notNull(),
  createdAt: createdAt(),
  createdBy: text('created_by').notNull(),
}, (table) => [primaryKey({ columns: [table.renegotiationId, table.installmentId] })]);

export const finSettlements = pgTable('fin_settlements', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  installmentId: uuid('installment_id').notNull(),
  kind: text('kind').$type<SettlementKind>().notNull(),
  reversalOf: uuid('reversal_of'),
  paidOn: date('paid_on', { mode: 'string' }).notNull(),
  // F4-H4 (001370): nula só na baixa sem caixa (`retencao`, `devolucao`); o banco confere pela fonte.
  bankAccountId: uuid('bank_account_id'),
  principalCents: money('principal_cents').notNull(),
  fineCents: money('fine_cents').notNull().default(0),
  interestCents: money('interest_cents').notNull().default(0),
  discountCents: money('discount_cents').notNull().default(0),
  totalCents: money('total_cents').notNull(),
  method: text('method').$type<FinancePaymentMethod>().notNull(),
  source: text('source').$type<SettlementSource>().notNull(),
  sourceRef: text('source_ref'),
  idempotencyKey: text('idempotency_key'),
  reason: text('reason'),
  createdAt: createdAt(),
  createdBy: text('created_by').notNull(),
  // F3-FIX9 (001801): retrato dos encargos do próprio principal quitado (só na baixa; legado e estorno: null).
  ownFineCents: money('own_fine_cents'),
  ownInterestCents: money('own_interest_cents'),
  chargesRoundingRule: text('charges_rounding_rule'),
});

export const finTransfers = pgTable('fin_transfers', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  fromAccountId: uuid('from_account_id').notNull(),
  toAccountId: uuid('to_account_id').notNull(),
  amountCents: money('amount_cents').notNull(),
  transferDate: date('transfer_date', { mode: 'string' }).notNull(),
  description: text('description').notNull(),
  reversalOf: uuid('reversal_of'),
  reason: text('reason'),
  idempotencyKey: text('idempotency_key'),
  createdAt: createdAt(),
  createdBy: text('created_by').notNull(),
});

export const finLedgerEntries = pgTable('fin_ledger_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  basis: text('basis').$type<LedgerBasis>().notNull(),
  entryDate: date('entry_date', { mode: 'string' }).notNull(),
  /** Coluna gerada no banco (`AAAA-MM` da data); nunca gravada pelo app. */
  competence: text('competence').notNull().generatedAlwaysAs(sql`lpad(extract(year from entry_date)::text, 4, '0') || '-' || lpad(extract(month from entry_date)::text, 2, '0')`),
  amountCents: money('amount_cents').notNull(),
  categoryId: uuid('category_id'),
  costCenterId: uuid('cost_center_id'),
  bankAccountId: uuid('bank_account_id'),
  partyId: uuid('party_id'),
  documentId: uuid('document_id'),
  installmentId: uuid('installment_id'),
  settlementId: uuid('settlement_id'),
  transferId: uuid('transfer_id'),
  reversalOf: uuid('reversal_of'),
  sourceKind: text('source_kind').notNull(),
  description: text('description').notNull(),
  createdAt: createdAt(),
  createdBy: text('created_by').notNull(),
});

export const finDocumentAttachments = pgTable('fin_document_attachments', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  documentId: uuid('document_id').notNull(),
  storageKey: text('storage_key').notNull(),
  fileName: text('file_name').notNull(),
  mime: text('mime').$type<AttachmentMime>().notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  createdAt: createdAt(),
  createdBy: text('created_by').notNull(),
});

export type FinDocumentDbRow = typeof finDocuments.$inferSelect;
export type FinAllocationDbRow = typeof finAllocations.$inferSelect;
export type FinInstallmentDbRow = typeof finInstallments.$inferSelect;
export type FinSettlementDbRow = typeof finSettlements.$inferSelect;
export type FinTransferDbRow = typeof finTransfers.$inferSelect;
export type FinLedgerEntryDbRow = typeof finLedgerEntries.$inferSelect;
export type FinAttachmentDbRow = typeof finDocumentAttachments.$inferSelect;
