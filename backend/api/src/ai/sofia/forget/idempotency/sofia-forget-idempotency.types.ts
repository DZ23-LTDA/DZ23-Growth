import { createHash } from 'node:crypto';

import type { SofiaForgetRequest, SofiaForgetResult, SofiaForgetScope } from '../sofia-forget.types.js';
import type { TenantContext } from '../../../../tenant/index.js';

export type SofiaForgetIdempotencyKey = string;

export type SofiaForgetIdempotencyScope = {
  tenantId: string;
  userId: string;
  scope: SofiaForgetScope;
  targetType: SofiaForgetScope;
  targetId: string | null;
  idempotencyKeyHash: string;
};

export type SofiaForgetIdempotencyRecord = {
  id: string;
  tenantId: string;
  userId: string;
  scope: SofiaForgetScope;
  targetType: SofiaForgetScope;
  targetId: string | null;
  idempotencyKeyHash: string;
  requestHash: string;
  result: SofiaForgetResult;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string | null;
};

export interface SofiaForgetIdempotencyRepository {
  get(tenantContext: TenantContext | undefined, scope?: SofiaForgetIdempotencyScope): Promise<SofiaForgetIdempotencyRecord | undefined>;
  save(tenantContext: TenantContext | undefined, record?: SofiaForgetIdempotencyRecord): Promise<void>;
  exists(tenantContext: TenantContext | undefined, scope?: SofiaForgetIdempotencyScope): Promise<boolean>;
  deleteExpired(tenantContext: TenantContext | undefined, now?: Date): Promise<number>;
}

export function createSofiaForgetIdempotencyScope(input: SofiaForgetRequest): SofiaForgetIdempotencyScope {
  const userId = input.authorization?.userId ?? 'anonymous';

  return {
    tenantId: input.tenantId,
    userId,
    scope: input.scope,
    targetType: input.scope,
    targetId: targetIdForRequest(input),
    idempotencyKeyHash: hashSofiaForgetIdempotencyKey(input.idempotencyKey ?? ''),
  };
}

export function buildSofiaForgetIdempotencyScopedKey(input: SofiaForgetRequest): string {
  const scope = createSofiaForgetIdempotencyScope(input);

  return buildSofiaForgetIdempotencyScopeKey(scope);
}

export function buildSofiaForgetIdempotencyScopeKey(scope: SofiaForgetIdempotencyScope): string {
  return [
    scope.tenantId,
    scope.userId,
    scope.scope,
    scope.targetType,
    scope.targetId ?? 'null',
    scope.idempotencyKeyHash,
  ].join(':');
}

export function hashSofiaForgetIdempotencyKey(key: SofiaForgetIdempotencyKey): string {
  return sha256(key);
}

export function hashSofiaForgetRequest(input: SofiaForgetRequest): string {
  return sha256(stableStringify({
    tenantId: input.tenantId,
    scope: input.scope,
    targetId: targetIdForRequest(input),
    userId: input.authorization?.userId ?? null,
    dryRun: input.dryRun
      ? {
          affectedScope: input.dryRun.affectedScope,
          estimatedRecords: input.dryRun.estimatedRecords,
          physicalDeleteAllowed: input.dryRun.physicalDeleteAllowed,
          requiresApproval: input.dryRun.requiresApproval,
        }
      : null,
  }));
}

export function targetIdForRequest(input: SofiaForgetRequest): string | null {
  return input.documentId
    ?? input.customerId
    ?? input.conversationId
    ?? input.companyId
    ?? input.module
    ?? (input.scope === 'tenant' ? input.tenantId : null);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableStringify(nested)}`);

    return `{${entries.join(',')}}`;
  }

  return JSON.stringify(value);
}
