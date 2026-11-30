import type {
  SofiaForgetIdempotencyRecord,
  SofiaForgetIdempotencyRepository,
  SofiaForgetIdempotencyScope,
} from './sofia-forget-idempotency.types.js';
import { buildSofiaForgetIdempotencyScopeKey } from './sofia-forget-idempotency.types.js';
import {
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
} from '../../../../database/index.js';
import { createTenantContext, type TenantContext } from '../../../../tenant/index.js';

export class InMemorySofiaForgetIdempotencyRepository implements SofiaForgetIdempotencyRepository {
  private readonly records = new Map<string, SofiaForgetIdempotencyRecord>();

  async get(tenantContext: TenantContext | undefined, scope?: SofiaForgetIdempotencyScope): Promise<SofiaForgetIdempotencyRecord | undefined> {
    const { context, scope: scoped } = normalizeScopeArgs(tenantContext, scope);
    assertTenantScopedQuery(context, { tenantId: scoped.tenantId });
    return this.records.get(buildSofiaForgetIdempotencyScopeKey(scoped));
  }

  async save(tenantContext: TenantContext | undefined, record?: SofiaForgetIdempotencyRecord): Promise<void> {
    const { context, record: scopedRecord } = normalizeRecordArgs(tenantContext, record);
    assertTenantScopedMutation(context, { tenantId: scopedRecord.tenantId });
    this.records.set(buildSofiaForgetIdempotencyScopeKey(scopedRecord), scopedRecord);
  }

  async exists(tenantContext: TenantContext | undefined, scope?: SofiaForgetIdempotencyScope): Promise<boolean> {
    const { context, scope: scoped } = normalizeScopeArgs(tenantContext, scope);
    assertTenantScopedQuery(context, { tenantId: scoped.tenantId });
    return this.records.has(buildSofiaForgetIdempotencyScopeKey(scoped));
  }

  async deleteExpired(tenantContext: TenantContext | undefined, now?: Date): Promise<number> {
    const { context, date: referenceDate } = normalizeDateArgs(tenantContext, now);
    assertTenantScopedMutation(context, { tenantId: context?.identity.tenantId ?? '' });
    let deleted = 0;

    for (const [key, record] of this.records.entries()) {
      if (
        record.tenantId === context?.identity.tenantId
        && record.expiresAt
        && new Date(record.expiresAt).getTime() <= referenceDate.getTime()
      ) {
        this.records.delete(key);
        deleted += 1;
      }
    }

    return deleted;
  }
}

function requireScope(scope: SofiaForgetIdempotencyScope | undefined): SofiaForgetIdempotencyScope {
  if (!scope) {
    throw new TenantRepositoryGuardError('TENANT_REQUIRED', 'Sofia forget idempotency scope requires TenantContext.');
  }

  return scope;
}

function requireRecord(record: SofiaForgetIdempotencyRecord | undefined): SofiaForgetIdempotencyRecord {
  if (!record) {
    throw new TenantRepositoryGuardError('TENANT_REQUIRED', 'Sofia forget idempotency record requires TenantContext.');
  }

  return record;
}

function requireDate(now: Date | undefined): Date {
  if (!now) {
    throw new TenantRepositoryGuardError('TENANT_REQUIRED', 'Sofia forget idempotency deleteExpired requires TenantContext.');
  }

  return now;
}

function normalizeScopeArgs(
  tenantContext: TenantContext | SofiaForgetIdempotencyScope | undefined,
  scope: SofiaForgetIdempotencyScope | undefined,
): { context: TenantContext | undefined; scope: SofiaForgetIdempotencyScope } {
  if (!scope && tenantContext && 'idempotencyKeyHash' in tenantContext) {
    return {
      context: contextFromTenantId(tenantContext.tenantId),
      scope: tenantContext,
    };
  }

  return {
    context: tenantContext as TenantContext | undefined,
    scope: requireScope(scope),
  };
}

function normalizeRecordArgs(
  tenantContext: TenantContext | SofiaForgetIdempotencyRecord | undefined,
  record: SofiaForgetIdempotencyRecord | undefined,
): { context: TenantContext | undefined; record: SofiaForgetIdempotencyRecord } {
  if (!record && tenantContext && 'requestHash' in tenantContext) {
    return {
      context: contextFromTenantId(tenantContext.tenantId),
      record: tenantContext,
    };
  }

  return {
    context: tenantContext as TenantContext | undefined,
    record: requireRecord(record),
  };
}

function normalizeDateArgs(
  tenantContext: TenantContext | Date | undefined,
  now: Date | undefined,
): { context: TenantContext | undefined; date: Date } {
  if (!now && tenantContext instanceof Date) {
    return {
      context: contextFromTenantId('tenant_1'),
      date: tenantContext,
    };
  }

  return {
    context: tenantContext as TenantContext | undefined,
    date: requireDate(now),
  };
}

function contextFromTenantId(tenantId: string): TenantContext {
  return createTenantContext({
    identity: { tenantId },
    scope: 'tenant',
    source: 'request_context',
  });
}
