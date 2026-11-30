export { DatabaseService, RLS_LOOKUP_KEYS } from './database.service.js';
export { MigrationEngine } from './migration/migration.engine.js';
export {
  BaseRepository,
  TenantAwareBaseRepository,
  TenantMutationGuard,
  TenantQueryGuard,
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
  assertTenantWideReadAllowed,
} from './repository/index.js';
export { SeedEngine } from './seed/seed.engine.js';
export { TransactionManager } from './transaction/transaction.manager.js';
export type { DatabaseHealthStatus } from './health/database-health.js';
export type { DatabaseTransaction } from './connection/client.js';
export type {
  DatabaseAuthSessionAuditScope,
  DatabaseSessionScope,
  DatabaseTenantScope,
  RlsLookupKey,
} from './database.service.js';
export type {
  TenantAwareRepository,
  TenantRepositoryContext,
  TenantScopedMutation,
  TenantScopedQuery,
} from './repository/index.js';
