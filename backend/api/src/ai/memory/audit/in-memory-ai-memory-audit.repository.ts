import { sanitizeAiMemoryAuditEvent } from './ai-memory.redaction.js';
import {
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
} from '../../../database/index.js';

import type { AiMemoryAuditEvent, AiMemoryAuditRepository } from './ai-memory-audit.types.js';
import { createTenantContext, type TenantContext } from '../../../tenant/index.js';

export class InMemoryAiMemoryAuditRepository implements AiMemoryAuditRepository {
  private readonly events: AiMemoryAuditEvent[] = [];

  async record(tenantContext: TenantContext | undefined, event?: AiMemoryAuditEvent): Promise<void> {
    const { context, auditEvent } = normalizeRecordArgs(tenantContext, event);
    assertTenantScopedMutation(context, {
      tenantId: auditEvent.payload.tenantId,
      ...(auditEvent.payload.companyId ? { companyId: auditEvent.payload.companyId } : {}),
    });
    this.events.push(sanitizeAiMemoryAuditEvent(auditEvent));
  }

  async listByTenant(tenantContext: TenantContext | undefined, tenantId?: string): Promise<AiMemoryAuditEvent[]> {
    const { context, value: scopedTenantId } = normalizeValueArgs(tenantContext, tenantId, 'tenantId');
    assertTenantScopedQuery(context, { tenantId: scopedTenantId });

    return this.events
      .filter((event) => event.payload.tenantId === scopedTenantId)
      .map(sanitizeAiMemoryAuditEvent);
  }

  async listByMemoryDocumentId(tenantContext: TenantContext | undefined, memoryDocumentId?: string): Promise<AiMemoryAuditEvent[]> {
    const { context, value: documentId } = normalizeValueArgs(tenantContext, memoryDocumentId, 'memoryDocumentId');
    const tenantId = context?.identity.tenantId ?? '';
    assertTenantScopedQuery(context, { tenantId });

    return this.events
      .filter((event) => event.payload.tenantId === tenantId && event.payload.memoryDocumentId === documentId)
      .map(sanitizeAiMemoryAuditEvent);
  }

  async listBySourceObjectKey(tenantContext: TenantContext | undefined, sourceObjectKey?: string): Promise<AiMemoryAuditEvent[]> {
    const { context, value: objectKey } = normalizeValueArgs(tenantContext, sourceObjectKey, 'sourceObjectKey');
    const tenantId = context?.identity.tenantId ?? '';
    assertTenantScopedQuery(context, { tenantId });

    return this.events
      .filter((event) => event.payload.tenantId === tenantId && event.payload.sourceObjectKey === objectKey)
      .map(sanitizeAiMemoryAuditEvent);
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
