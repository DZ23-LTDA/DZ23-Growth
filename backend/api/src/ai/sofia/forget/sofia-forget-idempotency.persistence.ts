import type {
  SofiaForgetIdempotencyRecord,
  SofiaForgetIdempotencyRepository,
  SofiaForgetIdempotencyScope,
} from './idempotency/index.js';
import type { SofiaForgetResult, SofiaForgetScope } from './sofia-forget.types.js';
import {
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
} from '../../../database/index.js';
import { createTenantContext, type TenantContext } from '../../../tenant/index.js';

export type SofiaForgetIdempotencyPersistenceRow = {
  id: string;
  tenantId: string;
  userId: string;
  scope: SofiaForgetScope;
  targetType: SofiaForgetScope;
  targetId: string | null;
  idempotencyKeyHash: string;
  requestHash: string;
  resultStatus: SofiaForgetResult['status'];
  resultPayload: SofiaForgetResult;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
};

export interface SofiaForgetIdempotencyPersistenceClient {
  upsert(row: SofiaForgetIdempotencyPersistenceRow): Promise<void>;
  findByScope(
    scope: SofiaForgetIdempotencyScope,
  ): Promise<SofiaForgetIdempotencyPersistenceRow | undefined>;
  exists(scope: SofiaForgetIdempotencyScope): Promise<boolean>;
  deleteExpired(tenantId: string, now: Date): Promise<number>;
}

export class SofiaForgetIdempotencyUnavailableError extends Error {
  readonly code = 'SOFIA_FORGET_IDEMPOTENCY_UNAVAILABLE';

  constructor(message = 'Sofia forget idempotency persistence is unavailable.') {
    super(message);
    this.name = 'SofiaForgetIdempotencyUnavailableError';
  }
}

export class DrizzleSofiaForgetIdempotencyRepository implements SofiaForgetIdempotencyRepository {
  constructor(private readonly client: SofiaForgetIdempotencyPersistenceClient) {}

  async get(
    tenantContext: TenantContext | undefined,
    scope?: SofiaForgetIdempotencyScope,
  ): Promise<SofiaForgetIdempotencyRecord | undefined> {
    const { context, scope: scoped } = normalizeScopeArgs(tenantContext, scope);
    assertTenantScopedQuery(context, { tenantId: scoped.tenantId });

    try {
      const row = await this.client.findByScope(scoped);

      return row ? fromPersistenceRow(row) : undefined;
    } catch {
      throw new SofiaForgetIdempotencyUnavailableError();
    }
  }

  async save(
    tenantContext: TenantContext | undefined,
    record?: SofiaForgetIdempotencyRecord,
  ): Promise<void> {
    const { context, record: scopedRecord } = normalizeRecordArgs(tenantContext, record);
    assertTenantScopedMutation(context, { tenantId: scopedRecord.tenantId });

    try {
      await this.client.upsert(toPersistenceRow(scopedRecord));
    } catch {
      throw new SofiaForgetIdempotencyUnavailableError();
    }
  }

  async exists(
    tenantContext: TenantContext | undefined,
    scope?: SofiaForgetIdempotencyScope,
  ): Promise<boolean> {
    const { context, scope: scoped } = normalizeScopeArgs(tenantContext, scope);
    assertTenantScopedQuery(context, { tenantId: scoped.tenantId });

    try {
      return await this.client.exists(scoped);
    } catch {
      throw new SofiaForgetIdempotencyUnavailableError();
    }
  }

  async deleteExpired(tenantContext: TenantContext | undefined, now?: Date): Promise<number> {
    const { context, date: referenceDate } = normalizeDateArgs(tenantContext, now);
    assertTenantScopedMutation(context, { tenantId: context?.identity.tenantId ?? '' });

    try {
      return await this.client.deleteExpired(context?.identity.tenantId ?? '', referenceDate);
    } catch {
      throw new SofiaForgetIdempotencyUnavailableError();
    }
  }
}

function requireScope(scope: SofiaForgetIdempotencyScope | undefined): SofiaForgetIdempotencyScope {
  if (!scope) {
    throw new TenantRepositoryGuardError(
      'TENANT_REQUIRED',
      'Sofia forget idempotency scope requires TenantContext.',
    );
  }

  return scope;
}

function requireRecord(
  record: SofiaForgetIdempotencyRecord | undefined,
): SofiaForgetIdempotencyRecord {
  if (!record) {
    throw new TenantRepositoryGuardError(
      'TENANT_REQUIRED',
      'Sofia forget idempotency record requires TenantContext.',
    );
  }

  return record;
}

function requireDate(now: Date | undefined): Date {
  if (!now) {
    throw new TenantRepositoryGuardError(
      'TENANT_REQUIRED',
      'Sofia forget idempotency deleteExpired requires TenantContext.',
    );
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

export function sanitizeSofiaForgetIdempotencyResult(result: SofiaForgetResult): SofiaForgetResult {
  return redactValue(result) as SofiaForgetResult;
}

function toPersistenceRow(
  record: SofiaForgetIdempotencyRecord,
): SofiaForgetIdempotencyPersistenceRow {
  const createdAt = new Date(record.createdAt);
  const updatedAt = new Date(record.updatedAt);

  return {
    id: record.id,
    tenantId: record.tenantId,
    userId: record.userId,
    scope: record.scope,
    targetType: record.targetType,
    targetId: record.targetId,
    idempotencyKeyHash: record.idempotencyKeyHash,
    requestHash: record.requestHash,
    resultStatus: record.result.status,
    resultPayload: sanitizeSofiaForgetIdempotencyResult(record.result),
    createdAt,
    updatedAt,
    expiresAt: record.expiresAt ? new Date(record.expiresAt) : null,
  };
}

function fromPersistenceRow(
  row: SofiaForgetIdempotencyPersistenceRow,
): SofiaForgetIdempotencyRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    userId: row.userId,
    scope: row.scope,
    targetType: row.targetType,
    targetId: row.targetId,
    idempotencyKeyHash: row.idempotencyKeyHash,
    requestHash: row.requestHash,
    result: sanitizeSofiaForgetIdempotencyResult(row.resultPayload),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }

  if (Array.isArray(value)) {
    return value.map(redactValue);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        isSensitiveKey(key) ? '[redacted]' : redactValue(nested),
      ]),
    );
  }

  return value;
}

function redactString(value: string): string {
  return value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, '[redacted-email]')
    .replace(/\b(?:token|password|secret|api[_-]?key)=\S+/giu, '[redacted-secret]');
}

function isSensitiveKey(key: string): boolean {
  return /token|password|secret|apiKey|api_key|authorization|buffer|content|raw/i.test(key);
}
