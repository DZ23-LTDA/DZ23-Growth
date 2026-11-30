export { BaseRepository } from './base.repository.js';
export {
  TenantAwareBaseRepository,
  TenantMutationGuard,
  TenantQueryGuard,
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
  assertTenantWideReadAllowed,
} from './tenant-aware.repository.js';
export type {
  TenantAwareRepository,
  TenantRepositoryContext,
  TenantScopedMutation,
  TenantScopedQuery,
} from './tenant-aware.repository.js';

