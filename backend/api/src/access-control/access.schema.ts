import { boolean, index, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

/**
 * Esquema Drizzle dos perfis de acesso (F1-C1, migração 20261201110000_access_profiles.sql).
 * Todas as tabelas têm RLS forçado por tenant_id + company_id: só leia/grave dentro do escopo
 * da transação (dz23.tenant_id e dz23.company_id).
 */
export const accessProfiles = pgTable('access_profiles', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  name: text('name').notNull(),
  presetKey: text('preset_key'),
  isSystem: boolean('is_system').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('access_profiles_scope_name_key').on(table.tenantId, table.companyId, table.name),
  unique('access_profiles_scope_id_key').on(table.tenantId, table.companyId, table.id),
]);

export const accessProfileGrants = pgTable('access_profile_grants', {
  profileId: uuid('profile_id').notNull(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  resource: text('resource').notNull(),
  actions: text('actions').array().notNull(),
  ownOnly: boolean('own_only').notNull().default(false),
}, (table) => [
  primaryKey({ name: 'access_profile_grants_pkey', columns: [table.profileId, table.resource] }),
  index('idx_access_profile_grants_scope').on(table.tenantId, table.companyId, table.profileId),
]);

export const accessProfileScopes = pgTable('access_profile_scopes', {
  profileId: uuid('profile_id').notNull(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  scopeType: text('scope_type').notNull(),
  scopeId: text('scope_id').notNull(),
}, (table) => [
  primaryKey({ name: 'access_profile_scopes_pkey', columns: [table.profileId, table.scopeType, table.scopeId] }),
  index('idx_access_profile_scopes_scope').on(table.tenantId, table.companyId, table.profileId),
]);

/**
 * Projeção de company_memberships com o perfil de acesso do membro (coluna nova da F1-C1).
 * A tabela completa continua no módulo de membership; esta só serve à leitura do perfil.
 */
export const companyMembershipAccessProfiles = pgTable('company_memberships', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  userId: text('user_id').notNull(),
  role: text('role').notNull(),
  status: text('status').notNull(),
  accessProfileId: uuid('access_profile_id'),
});
