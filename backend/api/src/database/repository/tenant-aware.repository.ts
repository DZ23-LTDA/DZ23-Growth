import { BaseRepository } from './base.repository.js';

import type { DatabaseClient } from '../connection/client.js';
import type {
  TenantContext,
  TenantValidationCode,
} from '../../tenant/index.js';

export type TenantRepositoryContext = {
  tenantContext: TenantContext;
  repositoryName?: string;
};

export type TenantScopedQuery = {
  tenantId: string;
  companyId?: string;
  requireCompany?: boolean;
  allowSystemOperation?: boolean;
  operationName?: string;
};

export type TenantScopedMutation = TenantScopedQuery & {
  companyScoped?: boolean;
};

export interface TenantAwareRepository {
  readonly tenantContext: TenantContext;
}

export class TenantRepositoryGuardError extends Error {
  constructor(
    readonly code: TenantValidationCode,
    message: string,
  ) {
    super(message);
    this.name = 'TenantRepositoryGuardError';
  }
}

export class TenantQueryGuard {
  assert(context: TenantContext | undefined, query: TenantScopedQuery): void {
    assertTenantScopedQuery(context, query);
  }
}

export class TenantMutationGuard {
  assert(context: TenantContext | undefined, mutation: TenantScopedMutation): void {
    assertTenantScopedMutation(context, mutation);
  }
}

export abstract class TenantAwareBaseRepository
  extends BaseRepository
  implements TenantAwareRepository {
  protected constructor(
    db: DatabaseClient,
    readonly tenantContext: TenantContext,
    private readonly queryGuard = new TenantQueryGuard(),
    private readonly mutationGuard = new TenantMutationGuard(),
  ) {
    super(db);
  }

  protected assertTenantScopedQuery(query: TenantScopedQuery): void {
    this.queryGuard.assert(this.tenantContext, query);
  }

  protected assertTenantScopedMutation(mutation: TenantScopedMutation): void {
    this.mutationGuard.assert(this.tenantContext, mutation);
  }

  protected tenantId(): string {
    return this.tenantContext.identity.tenantId;
  }

  protected companyId(): string | undefined {
    return this.tenantContext.identity.companyId;
  }
}

export function assertTenantScopedQuery(
  context: TenantContext | undefined,
  query: TenantScopedQuery,
): void {
  assertTenantContext(context);
  assertSystemOperation(context, query.allowSystemOperation);
  assertSameTenant(context, query.tenantId);

  if (query.requireCompany && !query.companyId?.trim()) {
    throw guardError('COMPANY_REQUIRED', 'Company is required for this tenant-scoped query.');
  }

  if (query.companyId) {
    assertCompanyAllowed(context, query.companyId);
  }
}

/**
 * F0-C4b item 2: leitura do inquilino inteiro (dz23.company_id = '', curinga de empresa nas
 * políticas) só para papel de inquilino ou plataforma. Ator de empresa (manager/operator/viewer)
 * é recusado; contexto sem ator humano (serviço interno, sistema) segue a regra de sempre.
 */
const TENANT_WIDE_READ_ROLES = new Set(['platform_owner', 'system', 'tenant_owner', 'tenant_admin']);

export function assertTenantWideReadAllowed(context: TenantContext | undefined): void {
  assertTenantContext(context);
  const role = context.actor?.role ?? context.identity.actorRole;
  // F0-B7: papel vazio ('') não conta como "sem papel" (contexto de sistema); só ausência total.
  if (role !== undefined && role !== null && !TENANT_WIDE_READ_ROLES.has(role)) {
    throw guardError('TENANT_WIDE_READ_ROLE_REQUIRED', 'Tenant-wide read requires a tenant or platform role.');
  }
}

export function assertTenantScopedMutation(
  context: TenantContext | undefined,
  mutation: TenantScopedMutation,
): void {
  assertTenantScopedQuery(context, mutation);
  assertTenantContext(context);

  if (mutation.companyScoped && !mutation.companyId?.trim()) {
    throw guardError('COMPANY_REQUIRED', 'Company is required for this tenant-scoped mutation.');
  }

  if (mutation.companyScoped && mutation.companyId) {
    assertCompanyAllowed(context, mutation.companyId);
  }
}

function assertTenantContext(context: TenantContext | undefined): asserts context is TenantContext {
  if (!context?.identity.tenantId?.trim()) {
    throw guardError('TENANT_REQUIRED', 'TenantContext is required before any repository operation.');
  }
}

function assertSameTenant(context: TenantContext, tenantId: string): void {
  if (!tenantId?.trim()) {
    throw guardError('TENANT_REQUIRED', 'Tenant-scoped repository operations require tenantId in the query.');
  }

  if (context.identity.tenantId !== tenantId) {
    throw guardError('TENANT_CROSS_ACCESS_DENIED', 'Repository operation attempted cross-tenant access.');
  }
}

function assertCompanyAllowed(context: TenantContext, companyId: string): void {
  if (context.identity.companyId && context.identity.companyId !== companyId) {
    throw guardError('COMPANY_TENANT_MISMATCH', 'Repository operation company does not match TenantContext.');
  }

  if (
    context.policy.allowedCompanyIds.length > 0
    && !context.policy.allowedCompanyIds.includes(companyId)
  ) {
    throw guardError('COMPANY_TENANT_MISMATCH', 'Repository operation company is not allowed by TenantContext.');
  }
}

function assertSystemOperation(context: TenantContext, allowSystemOperation?: boolean): void {
  if (!context.systemOperation) {
    return;
  }

  if (!context.policy.allowSystemOperation || allowSystemOperation !== true) {
    throw guardError(
      'SYSTEM_OPERATION_EXPLICIT_FLAG_REQUIRED',
      'System repository operation requires explicit system-operation flag.',
    );
  }
}

function guardError(code: TenantValidationCode, message: string): TenantRepositoryGuardError {
  return new TenantRepositoryGuardError(code, message);
}
