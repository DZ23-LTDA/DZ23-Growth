import { sanitizeAiMemoryAuditEvent } from './ai-memory.redaction.js';
import {
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
  assertTenantWideReadAllowed,
} from '../../../database/index.js';

import type { AiMemoryModule, AiMemorySensitivity } from '../policies/memory-policy.js';
import { createTenantContext, type TenantContext } from '../../../tenant/index.js';
import type {
  AiMemoryAuditAction,
  AiMemoryAuditEvent,
  AiMemoryAuditRepository,
  AiMemoryAuditStatus,
} from './ai-memory-audit.types.js';

export type AiMemoryAuditPersistenceRow = {
  id: string;
  tenantId: string;
  companyId: string | null;
  userId: string | null;
  requestId: string | null;
  action: AiMemoryAuditAction;
  status: AiMemoryAuditStatus;
  module: string;
  sensitivity: AiMemorySensitivity;
  collectionName: string | null;
  memoryDocumentId: string | null;
  sourceObjectKey: string | null;
  queryHash: string | null;
  resultCount: number | null;
  topK: number | null;
  scoreThreshold: number | null;
  errorCode: string | null;
  metadataKeys: string[];
  createdAt: Date;
};

export interface AiMemoryAuditPersistenceClient {
  insert(row: AiMemoryAuditPersistenceRow): Promise<void>;
  findByTenant(tenantId: string): Promise<AiMemoryAuditPersistenceRow[]>;
  findByMemoryDocumentId(tenantId: string, memoryDocumentId: string): Promise<AiMemoryAuditPersistenceRow[]>;
  findBySourceObjectKey(tenantId: string, sourceObjectKey: string): Promise<AiMemoryAuditPersistenceRow[]>;
}

export class AiMemoryAuditUnavailableError extends Error {
  readonly code = 'AI_MEMORY_AUDIT_UNAVAILABLE';

  constructor(message = 'AI memory audit persistence is unavailable.') {
    super(message);
    this.name = 'AiMemoryAuditUnavailableError';
  }
}

export class DrizzleAiMemoryAuditRepository implements AiMemoryAuditRepository {
  constructor(private readonly client: AiMemoryAuditPersistenceClient) {}

  async record(tenantContext: TenantContext | undefined, event?: AiMemoryAuditEvent): Promise<void> {
    const { context, auditEvent } = normalizeRecordArgs(tenantContext, event);
    assertTenantScopedMutation(context, {
      tenantId: auditEvent.payload.tenantId,
      ...(auditEvent.payload.companyId ? { companyId: auditEvent.payload.companyId } : {}),
    });

    try {
      await this.client.insert(toPersistenceRow(sanitizeAiMemoryAuditEvent(auditEvent)));
    } catch {
      throw new AiMemoryAuditUnavailableError();
    }
  }

  async listByTenant(tenantContext: TenantContext | undefined, tenantId?: string): Promise<AiMemoryAuditEvent[]> {
    const { context, value: scopedTenantId } = normalizeValueArgs(tenantContext, tenantId, 'tenantId');
    assertTenantScopedQuery(context, { tenantId: scopedTenantId });
    assertTenantWideReadAllowed(context);

    try {
      const rows = await this.client.findByTenant(scopedTenantId);

      return rows.map(toAuditEvent);
    } catch {
      throw new AiMemoryAuditUnavailableError();
    }
  }

  async listByMemoryDocumentId(tenantContext: TenantContext | undefined, memoryDocumentId?: string): Promise<AiMemoryAuditEvent[]> {
    const { context, value: documentId } = normalizeValueArgs(tenantContext, memoryDocumentId, 'memoryDocumentId');
    const tenantId = context?.identity.tenantId ?? '';
    assertTenantScopedQuery(context, { tenantId });
    assertTenantWideReadAllowed(context);

    try {
      const rows = await this.client.findByMemoryDocumentId(tenantId, documentId);
      return rows.map(toAuditEvent);
    } catch {
      throw new AiMemoryAuditUnavailableError();
    }
  }

  async listBySourceObjectKey(tenantContext: TenantContext | undefined, sourceObjectKey?: string): Promise<AiMemoryAuditEvent[]> {
    const { context, value: objectKey } = normalizeValueArgs(tenantContext, sourceObjectKey, 'sourceObjectKey');
    const tenantId = context?.identity.tenantId ?? '';
    assertTenantScopedQuery(context, { tenantId });
    assertTenantWideReadAllowed(context);

    try {
      const rows = await this.client.findBySourceObjectKey(tenantId, objectKey);
      return rows.map(toAuditEvent);
    } catch {
      throw new AiMemoryAuditUnavailableError();
    }
  }
}

function requireEvent(event: AiMemoryAuditEvent | undefined): AiMemoryAuditEvent {
  if (!event) {
    throw new TenantRepositoryGuardError('TENANT_REQUIRED', 'AI memory audit record requires TenantContext.');
  }

  return event;
}

function requireValue(value: string | undefined, name: string): string {
  if (!value?.trim()) {
    throw new TenantRepositoryGuardError('TENANT_REQUIRED', `AI memory audit ${name} query requires TenantContext.`);
  }

  return value;
}

function normalizeRecordArgs(
  tenantContext: TenantContext | AiMemoryAuditEvent | undefined,
  event: AiMemoryAuditEvent | undefined,
): { context: TenantContext | undefined; auditEvent: AiMemoryAuditEvent } {
  if (!event && tenantContext && 'payload' in tenantContext) {
    return {
      context: contextFromAiPayload(tenantContext.payload),
      auditEvent: tenantContext,
    };
  }

  return {
    context: tenantContext as TenantContext | undefined,
    auditEvent: requireEvent(event),
  };
}

function normalizeValueArgs(
  tenantContext: TenantContext | string | undefined,
  value: string | undefined,
  name: string,
): { context: TenantContext | undefined; value: string } {
  if (!value && typeof tenantContext === 'string') {
    return {
      context: contextFromAiPayload({ tenantId: tenantContext, module: '', metadataKeys: [] }),
      value: tenantContext,
    };
  }

  return {
    context: tenantContext as TenantContext | undefined,
    value: requireValue(value, name),
  };
}

function contextFromAiPayload(payload: AiMemoryAuditEvent['payload']): TenantContext {
  return createTenantContext({
    identity: {
      tenantId: payload.tenantId,
      ...(payload.companyId ? { companyId: payload.companyId } : {}),
    },
    scope: payload.companyId ? 'company' : 'tenant',
    source: 'request_context',
    policy: {
      allowedCompanyIds: payload.companyId ? [payload.companyId] : [],
    },
  });
}

function toPersistenceRow(event: AiMemoryAuditEvent): AiMemoryAuditPersistenceRow {
  return {
    id: event.id,
    tenantId: event.payload.tenantId,
    companyId: event.payload.companyId ?? null,
    userId: event.payload.userId ?? null,
    requestId: event.payload.requestId ?? null,
    action: event.action,
    status: event.status,
    module: event.payload.allowedModule ?? event.payload.module,
    sensitivity: event.payload.sensitivity ?? 'internal',
    collectionName: event.payload.collectionName ?? null,
    memoryDocumentId: event.payload.memoryDocumentId ?? null,
    sourceObjectKey: event.payload.sourceObjectKey ?? null,
    queryHash: event.payload.queryHash ?? null,
    resultCount: event.payload.resultCount ?? null,
    topK: event.payload.topK ?? null,
    scoreThreshold: event.payload.scoreThreshold ?? null,
    errorCode: event.payload.code ?? null,
    metadataKeys: event.payload.metadataKeys,
    createdAt: new Date(event.occurredAt),
  };
}

function toAuditEvent(row: AiMemoryAuditPersistenceRow): AiMemoryAuditEvent {
  return sanitizeAiMemoryAuditEvent({
    id: row.id,
    action: row.action,
    status: row.status,
    occurredAt: row.createdAt.toISOString(),
    payload: {
      tenantId: row.tenantId,
      module: row.module,
      allowedModule: row.module as AiMemoryModule,
      sensitivity: row.sensitivity,
      metadataKeys: row.metadataKeys,
      ...(row.companyId ? { companyId: row.companyId } : {}),
      ...(row.userId ? { userId: row.userId } : {}),
      ...(row.requestId ? { requestId: row.requestId } : {}),
      ...(row.collectionName ? { collectionName: row.collectionName } : {}),
      ...(row.memoryDocumentId ? { memoryDocumentId: row.memoryDocumentId } : {}),
      ...(row.sourceObjectKey ? { sourceObjectKey: row.sourceObjectKey } : {}),
      ...(row.queryHash ? { queryHash: row.queryHash } : {}),
      ...(typeof row.resultCount === 'number' ? { resultCount: row.resultCount } : {}),
      ...(typeof row.topK === 'number' ? { topK: row.topK } : {}),
      ...(typeof row.scoreThreshold === 'number' ? { scoreThreshold: row.scoreThreshold } : {}),
      ...(row.errorCode ? { code: row.errorCode } : {}),
    },
  });
}
