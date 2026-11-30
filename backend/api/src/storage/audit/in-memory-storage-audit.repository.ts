import { sanitizeStorageAuditEvent } from './storage-audit.redaction.js';
import {
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
} from '../../database/index.js';

import type { StorageAuditEvent, StorageAuditRepository } from './storage-audit.types.js';
import { createTenantContext, type TenantContext } from '../../tenant/index.js';

export class InMemoryStorageAuditRepository implements StorageAuditRepository {
  private readonly events: StorageAuditEvent[] = [];

  async record(tenantContext: TenantContext | undefined, event?: StorageAuditEvent): Promise<void> {
    const { context, auditEvent } = normalizeRecordArgs(tenantContext, event);
    assertTenantScopedMutation(context, {
      tenantId: auditEvent.payload.tenantId,
      companyId: auditEvent.payload.companyId,
      companyScoped: true,
    });
    this.events.push(sanitizeStorageAuditEvent(auditEvent));
  }

  async listByObjectKey(tenantContext: TenantContext | undefined, objectKey?: string): Promise<StorageAuditEvent[]> {
    const { context, value: key } = normalizeValueArgs(tenantContext, objectKey, 'objectKey');
    assertTenantScopedQuery(context, { tenantId: context?.identity.tenantId ?? '', companyId: context?.identity.companyId ?? '' });

    return this.events
      .filter((event) => event.payload.tenantId === context?.identity.tenantId && event.payload.companyId === context?.identity.companyId && event.payload.objectKey === key)
      .map((event) => sanitizeStorageAuditEvent(event));
  }

  async listByTenant(tenantContext: TenantContext | undefined, tenantId?: string): Promise<StorageAuditEvent[]> {
    const { context, value: scopedTenantId } = normalizeValueArgs(tenantContext, tenantId, 'tenantId');
    assertTenantScopedQuery(context, { tenantId: scopedTenantId });

    return this.events
      .filter((event) => event.payload.tenantId === scopedTenantId)
      .map((event) => sanitizeStorageAuditEvent(event));
  }
}

function requireEvent(event: StorageAuditEvent | undefined): StorageAuditEvent {
  if (!event) {
    throw new TenantRepositoryGuardError('TENANT_REQUIRED', 'Storage audit record requires TenantContext.');
  }

  return event;
}

function requireValue(value: string | undefined, name: string): string {
  if (!value?.trim()) {
    throw new TenantRepositoryGuardError('TENANT_REQUIRED', `Storage audit ${name} query requires TenantContext.`);
  }

  return value;
}

function normalizeRecordArgs(
  tenantContext: TenantContext | StorageAuditEvent | undefined,
  event: StorageAuditEvent | undefined,
): { context: TenantContext | undefined; auditEvent: StorageAuditEvent } {
  if (!event && tenantContext && 'payload' in tenantContext) {
    return {
      context: contextFromStoragePayload(tenantContext.payload),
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
      context: contextFromStoragePayload({ tenantId: tenantContext, companyId: '', module: 'attachments', originalFilename: '', mimeType: '', sizeBytes: 0, metadataKeys: [] }),
      value: tenantContext,
    };
  }

  return {
    context: tenantContext as TenantContext | undefined,
    value: requireValue(value, name),
  };
}

function contextFromStoragePayload(payload: StorageAuditEvent['payload']): TenantContext {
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
