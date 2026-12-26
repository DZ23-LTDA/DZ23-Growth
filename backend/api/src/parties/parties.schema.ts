import { boolean, date, integer, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type { ForeignTaxIdAbsenceReason } from '../../../shared/src/pais-bacen.js';
import type { BuyerType } from '../../../shared/src/public-buyer.js';
import type { PartyAddressKind, PartyCreditStatus, PartyDocumentKind, PartyKind, PartyRole, TaxpayerIndicator } from './parties.types.js';

/**
 * F2-B1: tabelas de pessoas (migração 20261202000400_f2_pessoas.sql). RLS forçado por empresa nas
 * três; `parties` não aceita DELETE do app (só exclusão lógica em `deleted_at`); `search_text` e
 * `updated_at` são calculados pelos gatilhos do banco (o que o app gravar ali é sobrescrito).
 */
export const parties = pgTable('parties', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  kind: text('kind').$type<PartyKind>().notNull(),
  roles: text('roles').array().$type<PartyRole[]>().notNull(),
  name: text('name').notNull(),
  tradeName: text('trade_name'),
  documentKind: text('document_kind').$type<PartyDocumentKind>(),
  documentValue: text('document_value'),
  stateRegistration: text('state_registration'),
  stateRegistrationUf: text('state_registration_uf'),
  municipalRegistration: text('municipal_registration'),
  // F4 (ONB-T16, migração 20261210001383): NIF do estrangeiro ou o motivo de não ter (DPS cNaoNIF).
  foreignTaxId: text('foreign_tax_id'),
  foreignTaxIdAbsenceReason: text('foreign_tax_id_absence_reason').$type<ForeignTaxIdAbsenceReason>(),
  /** R27 (migração 20261228000320): órgão público ou particular; vazio = ninguém respondeu. Só pessoa jurídica. */
  buyerType: text('buyer_type').$type<BuyerType>(),
  taxpayerIndicator: text('taxpayer_indicator').$type<TaxpayerIndicator>().notNull().default('nao_contribuinte'),
  email: text('email'),
  phone: text('phone'),
  mobile: text('mobile'),
  birthDate: date('birth_date', { mode: 'string' }),
  notes: text('notes'),
  tags: text('tags').array().notNull().default([]),
  creditLimit: numeric('credit_limit', { precision: 14, scale: 2 }),
  creditStatus: text('credit_status').$type<PartyCreditStatus>().notNull().default('sem_consulta'),
  defaultPriceListId: uuid('default_price_list_id'),
  defaultSalespersonId: uuid('default_salesperson_id'),
  paymentTermsDays: integer('payment_terms_days'),
  active: boolean('active').notNull().default(true),
  ownerId: text('owner_id').notNull(),
  importBatchId: uuid('import_batch_id'),
  isDemo: boolean('is_demo').notNull().default(false),
  anonymizedAt: timestamp('anonymized_at', { withTimezone: true }),
  retentionUntil: date('retention_until', { mode: 'string' }),
  searchText: text('search_text'),
  legacySource: text('legacy_source'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by').notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const partyAddresses = pgTable('party_addresses', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  partyId: uuid('party_id').notNull(),
  kind: text('kind').$type<PartyAddressKind>().notNull(),
  postalCode: text('postal_code'),
  street: text('street'),
  number: text('number'),
  complement: text('complement'),
  district: text('district'),
  city: text('city'),
  cityIbge: text('city_ibge'),
  state: text('state'),
  country: text('country').notNull().default('BR'),
  /** F4 (ONB-T16): código de país do Banco Central escolhido no cadastro (tabela `pais_bacen`). */
  countryBacen: text('country_bacen'),
  position: integer('position').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by').notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const partyContacts = pgTable('party_contacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  partyId: uuid('party_id').notNull(),
  name: text('name').notNull(),
  role: text('role'),
  email: text('email'),
  phone: text('phone'),
  isBilling: boolean('is_billing').notNull().default(false),
  position: integer('position').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by').notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export type PartyRow = typeof parties.$inferSelect;
export type PartyAddressRow = typeof partyAddresses.$inferSelect;
export type PartyContactRow = typeof partyContacts.$inferSelect;
