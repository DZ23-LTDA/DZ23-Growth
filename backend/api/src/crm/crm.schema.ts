import { boolean, date, integer, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type { CrmOpportunityStatus, CrmStageKind } from './crm.types.js';

/**
 * F2-C7: tabelas da migração 20261202001300_f2_funil.sql. RLS por empresa
 * (`dz23.tenant_id`/`dz23.company_id`); o app não apaga linha (funil, etapa e oportunidade saem por
 * `deleted_at`; o histórico é só-inserção). Valor em `numeric(14,2)` (string no driver, centavos no
 * domínio); probabilidade em pontos-base.
 */
const audit = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
};

export const crmPipelines = pgTable('crm_pipelines', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  name: text('name').notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  position: integer('position').notNull().default(0),
  ...audit,
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const crmStages = pgTable('crm_stages', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  pipelineId: uuid('pipeline_id').notNull(),
  name: text('name').notNull(),
  position: integer('position').notNull().default(0),
  probabilityBp: integer('probability_bp').notNull().default(0),
  kind: text('kind').$type<CrmStageKind>().notNull(),
  ...audit,
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const crmOpportunities = pgTable('crm_opportunities', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  pipelineId: uuid('pipeline_id').notNull(),
  stageId: uuid('stage_id').notNull(),
  partyId: uuid('party_id'),
  contactName: text('contact_name'),
  title: text('title').notNull(),
  value: numeric('value', { precision: 14, scale: 2 }).notNull().default('0'),
  expectedCloseDate: date('expected_close_date', { mode: 'string' }),
  salespersonId: uuid('salesperson_id'),
  ownerId: text('owner_id').notNull(),
  status: text('status').$type<CrmOpportunityStatus>().notNull().default('aberta'),
  lostReason: text('lost_reason'),
  quoteId: uuid('quote_id'),
  position: integer('position').notNull().default(0),
  notes: text('notes'),
  wonAt: timestamp('won_at', { withTimezone: true }),
  lostAt: timestamp('lost_at', { withTimezone: true }),
  searchText: text('search_text'),
  legacySource: text('legacy_source'),
  isDemo: boolean('is_demo').notNull().default(false),
  ...audit,
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const crmStageHistory = pgTable('crm_stage_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  opportunityId: uuid('opportunity_id').notNull(),
  fromStageId: uuid('from_stage_id'),
  toStageId: uuid('to_stage_id').notNull(),
  fromStatus: text('from_status').$type<CrmOpportunityStatus>(),
  toStatus: text('to_status').$type<CrmOpportunityStatus>().notNull(),
  reason: text('reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by'),
});

export type CrmPipelineRow = typeof crmPipelines.$inferSelect;
export type CrmStageRow = typeof crmStages.$inferSelect;
export type CrmOpportunityRow = typeof crmOpportunities.$inferSelect;
export type CrmStageHistoryRow = typeof crmStageHistory.$inferSelect;
