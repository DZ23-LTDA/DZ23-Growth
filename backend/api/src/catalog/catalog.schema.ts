import { boolean, integer, jsonb, numeric, pgTable, primaryKey, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type { CatalogFormat, CatalogItemType, KitPricing } from './catalog.types.js';

/**
 * F2-B2: tabelas do catálogo (migração 20261202000500_f2_catalogo.sql). Dinheiro em
 * `numeric(14,2)` (texto no Drizzle; o repositório converte para centavos), quantidade e peso em
 * `numeric(14,4)`. `search_text` e `attributes_key` são do banco (gatilho e coluna gerada): a
 * aplicação não grava nelas. Exclusão lógica por `deleted_at` (o app não tem DELETE, exceto nos
 * componentes do kit).
 */
const standardColumns = {
  id: uuid('id').notNull().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
};

export const catalogCategories = pgTable('catalog_categories', {
  ...standardColumns,
  name: text('name').notNull(),
  parentId: uuid('parent_id'),
}, (table) => [primaryKey({ name: 'catalog_categories_pkey', columns: [table.id] })]);

export const catalogItems = pgTable('catalog_items', {
  ...standardColumns,
  type: text('type').$type<CatalogItemType>().notNull(),
  format: text('format').$type<CatalogFormat>().notNull().default('simples'),
  name: text('name').notNull(),
  sku: text('sku').notNull(),
  gtin: text('gtin'),
  unit: text('unit').notNull().default('UN'),
  salePrice: numeric('sale_price', { precision: 14, scale: 2 }).notNull().default('0'),
  costPrice: numeric('cost_price', { precision: 14, scale: 2 }),
  categoryId: uuid('category_id'),
  description: text('description'),
  ncm: text('ncm'),
  cest: text('cest'),
  origin: smallint('origin'),
  nbs: text('nbs'),
  cclasstrib: text('cclasstrib'),
  indOp: text('ind_op'),
  serviceCodeLc116: text('service_code_lc116'),
  /** F4 (ONB-T10): código de tributação nacional do ISSQN (cTribNac, 6 dígitos), migração 20261210001340. */
  cTribNac: text('ctribnac'),
  grossWeightKg: numeric('gross_weight_kg', { precision: 14, scale: 4 }),
  netWeightKg: numeric('net_weight_kg', { precision: 14, scale: 4 }),
  kitPricing: text('kit_pricing').$type<KitPricing>(),
  active: boolean('active').notNull().default(true),
  /** F5-B1 (migração 20261213000200) / FIX-O11B: controle de lote e de validade, gravados pelo cadastro. */
  tracksLots: boolean('tracks_lots').notNull().default(false),
  tracksExpiry: boolean('tracks_expiry').notNull().default(false),
  ownerId: text('owner_id').notNull(),
  importBatchId: uuid('import_batch_id'),
  isDemo: boolean('is_demo').notNull().default(false),
  legacySource: text('legacy_source'),
  searchText: text('search_text'),
}, (table) => [primaryKey({ name: 'catalog_items_pkey', columns: [table.id] })]);

export const catalogItemVariants = pgTable('catalog_item_variants', {
  ...standardColumns,
  itemId: uuid('item_id').notNull(),
  attributes: jsonb('attributes').$type<Record<string, string>>().notNull(),
  attributesKey: text('attributes_key'),
  sku: text('sku').notNull(),
  gtin: text('gtin'),
  salePrice: numeric('sale_price', { precision: 14, scale: 2 }),
  costPrice: numeric('cost_price', { precision: 14, scale: 2 }),
  active: boolean('active').notNull().default(true),
  position: integer('position').notNull().default(0),
}, (table) => [primaryKey({ name: 'catalog_item_variants_pkey', columns: [table.id] })]);

export const catalogKitComponents = pgTable('catalog_kit_components', {
  ...standardColumns,
  kitItemId: uuid('kit_item_id').notNull(),
  componentItemId: uuid('component_item_id').notNull(),
  componentVariantId: uuid('component_variant_id'),
  quantity: numeric('quantity', { precision: 14, scale: 4 }).notNull(),
  unitPrice: numeric('unit_price', { precision: 14, scale: 2 }).notNull().default('0'),
  position: integer('position').notNull().default(0),
}, (table) => [primaryKey({ name: 'catalog_kit_components_pkey', columns: [table.id] })]);

export type CatalogItemRow = typeof catalogItems.$inferSelect;
export type CatalogItemVariantRow = typeof catalogItemVariants.$inferSelect;
export type CatalogKitComponentRow = typeof catalogKitComponents.$inferSelect;
export type CatalogCategoryRow = typeof catalogCategories.$inferSelect;
