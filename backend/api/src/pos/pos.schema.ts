import {
  sql,
} from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import type { PosPaymentMethod } from './pos.types.js';

/**
 * F5-D1 (ADR-0008 §2.5, convivência até a L1): cada coluna de dinheiro em reais (`numeric(12,2)`) ganhou a irmã em
 * centavos (`bigint`). No banco, as duas são NOT NULL onde a antiga era; na ESCRITA, qualquer uma basta: quem grava só a
 * antiga (caminho antigo, `pos.repository.ts`) ou só a nova (código novo da D2/D3) tem a outra calculada pelo gatilho
 * `trg_<tabela>_money_sync`; as duas juntas e diferentes → POS_MONEY_COLUMNS_DIVERGENT. O `.default(sql\`NULL\`)` abaixo só
 * torna a coluna opcional no tipo de inserção do Drizzle (para coluna ausente o Drizzle manda a palavra DEFAULT; o banco
 * não tem padrão e o gatilho preenche). Ler dinheiro novo SEMPRE pelas colunas `*_cents` (número inteiro, sem `Number`
 * de `numeric`).
 */
const writableEither = sql`NULL`;
const reais = (name: string) => numeric(name, { precision: 12, scale: 2 });
const cents = (name: string) => bigint(name, { mode: 'number' });

export const posCashRegisters = pgTable('pos_cash_registers', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  businessUnitId: uuid('business_unit_id'),
  /**
   * F5-D1: o terminal do turno (ADR-0008 §2.1). Nulo só na escrita do caminho antigo: o gatilho
   * `trg_pos_cash_registers_terminal` preenche com o "Caixa 1" da unidade. A L1 torna NOT NULL.
   */
  terminalId: uuid('terminal_id'),
  operator: text('operator').notNull(),
  /** 'aberto' | 'fechando' | 'fechado' | 'divergente' (F5-D1 acrescentou 'fechando'). */
  status: text('status').notNull(),
  initialAmount: reais('initial_amount').notNull().default(writableEither),
  expectedAmount: reais('expected_amount'),
  informedAmount: reais('informed_amount'),
  difference: reais('difference'),
  initialAmountCents: cents('initial_amount_cents').notNull().default(writableEither),
  expectedAmountCents: cents('expected_amount_cents'),
  informedAmountCents: cents('informed_amount_cents'),
  differenceCents: cents('difference_cents'),
  /** F5-D1: muda só nas transições de estado e nos movimentos de caixa (D2); nenhuma venda faz UPDATE no turno. */
  version: integer('version').notNull().default(1),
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
  index('idx_pos_cash_registers_terminal_opened').on(table.tenantId, table.companyId, table.terminalId, table.openedAt, table.id),
  uniqueIndex('uq_pos_cash_registers_one_open_per_terminal')
    .on(table.tenantId, table.companyId, table.terminalId)
    .where(sql`${table.status} IN ('aberto', 'fechando') AND ${table.deletedAt} IS NULL`),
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
  discount: reais('discount').notNull().default(writableEither),
  subtotal: reais('subtotal').notNull().default(writableEither),
  total: reais('total').notNull().default(writableEither),
  discountCents: cents('discount_cents').notNull().default(writableEither),
  subtotalCents: cents('subtotal_cents').notNull().default(writableEither),
  totalCents: cents('total_cents').notNull().default(writableEither),
  /** F5-D1 (ADR-0008 §2.3): troco devolvido em dinheiro (Σ pagamentos − troco = total, regra da D3). Só centavos. */
  changeCents: cents('change_cents').notNull().default(0),
  status: text('status').notNull(),
  cancelReason: text('cancel_reason'),
  canceledAt: timestamp('canceled_at', { withTimezone: true }),
  canceledBy: text('canceled_by'),
  synced: boolean('synced').notNull().default(true),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** FIX-F6-RISCO: dia da venda no fuso que a empresa tinha. Quem grava é o banco (gatilho da 20261222000898); nunca muda. */
  businessDate: date('business_date', { mode: 'string' }).notNull().default(writableEither),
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
  unitPrice: reais('unit_price').notNull().default(writableEither),
  /** Quantidade continua numeric(12,3): ler por numericToQtyMilli (A5). */
  quantity: numeric('quantity', { precision: 12, scale: 3 }).notNull(),
  /** Sem padrão no banco desde a F5-D1: nenhuma das duas colunas de desconto informada → o gatilho grava 0 nas duas. */
  discount: reais('discount').notNull().default(writableEither),
  unitPriceCents: cents('unit_price_cents').notNull().default(writableEither),
  discountCents: cents('discount_cents').notNull().default(writableEither),
  /** Composição do kit na hora da venda; nula no que não é kit e na venda anterior à coluna. */
  kitComponents: jsonb('kit_components').$type<Array<{ productId: string; factor4: number }>>(),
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
  amount: reais('amount').notNull().default(writableEither),
  amountCents: cents('amount_cents').notNull().default(writableEither),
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
  amount: reais('amount').notNull().default(writableEither),
  amountCents: cents('amount_cents').notNull().default(writableEither),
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

/**
 * F5-D1 (ADR-0008 §2.1): terminal do PDV ("Caixa 1", "Caixa 2"). Código único por empresa; `CAIXA-1…` só no "Caixa 1"
 * do caminho antigo (`isLegacyDefault`). Unidade e código não mudam (gatilho); nunca apagado (desativado).
 */
export const posTerminals = pgTable('pos_terminals', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  businessUnitId: uuid('business_unit_id'),
  establishmentId: uuid('establishment_id'),
  name: text('name').notNull(),
  code: text('code').notNull(),
  defaultLocationId: uuid('default_location_id'),
  active: boolean('active').notNull().default(true),
  isLegacyDefault: boolean('is_legacy_default').notNull().default(false),
  createRequestSha256: text('create_request_sha256'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
}, (table) => [
  uniqueIndex('pos_terminals_code_key').on(table.tenantId, table.companyId, table.code),
  index('pos_terminals_scope_unit_idx').on(table.tenantId, table.companyId, table.businessUnitId, table.code, table.id),
]);

/** F5-D1 (ADR-0008 §2.2, §2.7): configurações do PDV por empresa (uma linha). Venda offline nasce desligada. */
export const posSettings = pgTable('pos_settings', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  offlineSalesEnabled: boolean('offline_sales_enabled').notNull().default(false),
  blindClosing: boolean('blind_closing').notNull().default(false),
  scaleLabelFormat: text('scale_label_format'),
  /** Taxa contratada por bandeira/forma, em partes por milhão (D5). */
  cardFeePpm: jsonb('card_fee_ppm'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
}, (table) => [
  uniqueIndex('pos_settings_company_key').on(table.tenantId, table.companyId),
]);

/**
 * Tipos de evento do turno (ADR-0008 §2.4), iguais ao CHECK pos_shift_events_type_check. F5-D2 / R-F5-10 (migração
 * 20261213000380): `estorno_venda` = dinheiro devolvido ao cancelar venda, no turno atual do terminal.
 */
export const POS_SHIFT_EVENT_TYPES = [
  'aberto', 'suprimento', 'sangria', 'fechamento_iniciado', 'fechamento_cancelado', 'fechamento', 'fechamento_forcado', 'reabertura',
  'divergencia_aceita', 'venda_apos_fechamento', 'estorno_venda',
] as const;
export type PosShiftEventType = (typeof POS_SHIFT_EVENT_TYPES)[number];

/** Formas conferidas no fechamento (iguais ao CHECK pos_shift_closing_lines_method_check e às formas de pagamento). */
export const POS_SHIFT_CLOSING_METHODS = ['dinheiro', 'pix', 'debito', 'credito', 'vale', 'voucher', 'fiado', 'crediario', 'link'] as const satisfies readonly PosPaymentMethod[];

/**
 * F5-D1 (ADR-0008 §2.4): histórico do turno, SÓ-INSERÇÃO (UPDATE/DELETE recusados pelo gatilho e sem privilégio). A
 * unidade é sempre a do turno (gatilho). `idempotencyKey` + `requestFingerprint` (SHA-256 hex): a mesma operação de turno
 * repetida devolve o mesmo evento; índice único por empresa.
 */
export const posShiftEvents = pgTable('pos_shift_events', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  businessUnitId: uuid('business_unit_id'),
  registerId: uuid('register_id').notNull().references(() => posCashRegisters.id),
  eventType: text('event_type').$type<PosShiftEventType>().notNull(),
  /** Fechamento a que o evento se refere (obrigatório em fechamento, fechamento_forcado, reabertura e divergencia_aceita). */
  closingSeq: integer('closing_seq'),
  /** Valor da sangria/suprimento (> 0) ou dinheiro inicial na abertura (>= 0). */
  amountCents: cents('amount_cents'),
  cashMovementId: uuid('cash_movement_id').references(() => posCashMovements.id),
  /** Motivo (10–500 caracteres); obrigatório com aprovador em reabertura, fechamento_forcado e divergencia_aceita. */
  reason: text('reason'),
  approvedBy: text('approved_by'),
  payload: jsonb('payload').notNull().default({}),
  idempotencyKey: text('idempotency_key'),
  requestFingerprint: text('request_fingerprint'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
}, (table) => [
  uniqueIndex('pos_shift_events_idempotency_key')
    .on(table.tenantId, table.companyId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
  index('pos_shift_events_register_idx').on(table.tenantId, table.companyId, table.registerId, table.createdAt, table.id),
]);

/**
 * F5-D1 (ADR-0008 §2.3, §2.4): fechamentos por forma, SÓ-INSERÇÃO, numerados por `closingSeq` (1, 2, 3… por turno).
 * `differenceCents` = informado − esperado (CHECK); diferença ≠ 0 exige justificativa (10–500 caracteres).
 */
export const posShiftClosingLines = pgTable('pos_shift_closing_lines', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  businessUnitId: uuid('business_unit_id'),
  registerId: uuid('register_id').notNull().references(() => posCashRegisters.id),
  closingSeq: integer('closing_seq').notNull(),
  method: text('method').$type<PosPaymentMethod>().notNull(),
  expectedCents: cents('expected_cents').notNull(),
  informedCents: cents('informed_cents').notNull(),
  differenceCents: cents('difference_cents').notNull(),
  justification: text('justification'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
}, (table) => [
  uniqueIndex('pos_shift_closing_lines_seq_method_key').on(table.tenantId, table.companyId, table.registerId, table.closingSeq, table.method),
  index('pos_shift_closing_lines_register_idx').on(table.tenantId, table.companyId, table.registerId, table.closingSeq, table.method, table.id),
]);

export type PosCashRegisterRow = typeof posCashRegisters.$inferSelect;
export type PosTerminalRow = typeof posTerminals.$inferSelect;
export type PosSettingsRow = typeof posSettings.$inferSelect;
export type PosShiftEventRow = typeof posShiftEvents.$inferSelect;
export type PosShiftClosingLineRow = typeof posShiftClosingLines.$inferSelect;
export type PosSaleRow = typeof posSales.$inferSelect;
export type PosSaleItemRow = typeof posSaleItems.$inferSelect;
export type PosSalePaymentRow = typeof posSalePayments.$inferSelect;
export type PosCashMovementRow = typeof posCashMovements.$inferSelect;
export type PosSaleIntegrationOutboxRow = typeof posSaleIntegrationOutbox.$inferSelect;
