import { sanitizeStorageAuditEvent } from './storage-audit.redaction.js';
import {
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
  assertTenantWideReadAllowed,
} from '../../database/index.js';

import type { StorageModule } from '../policies/upload-policy.js';
import { createTenantContext, type TenantContext } from '../../tenant/index.js';
import type {
  StorageAuditAction,
  StorageAuditEvent,
  StorageAuditRepository,
  StorageAuditStatus,
} from './storage-audit.types.js';

export type StorageAuditPersistenceRow = {
  id: string;
  tenantId: string;
  companyId: string;
  userId: string | null;
  requestId: string | null;
  action: StorageAuditAction;
  status: StorageAuditStatus;
  module: StorageModule;
  bucket: string | null;
  objectKey: string | null;
  filename: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  errorCode: string | null;
  metadataKeys: string[];
  createdAt: Date;
};

export interface StorageAuditPersistenceClient {
  insert(row: StorageAuditPersistenceRow): Promise<void>;
  findByObjectKey(tenantId: string, companyId: string, objectKey: string): Promise<StorageAuditPersistenceRow[]>;
  findByTenant(tenantId: string): Promise<StorageAuditPersistenceRow[]>;
}

export class StorageAuditPersistenceError extends Error {
  readonly code = 'STORAGE_AUDIT_PERSISTENCE_ERROR';

  constructor(message = 'Storage audit persistence failed.') {
    super(message);
    this.name = 'StorageAuditPersistenceError';
  }
}

export class DrizzleStorageAuditRepository implements StorageAuditRepository {
  constructor(private readonly client: StorageAuditPersistenceClient) {}

  async record(tenantContext: TenantContext | undefined, event?: StorageAuditEvent): Promise<void> {
    const { context, auditEvent } = normalizeRecordArgs(tenantContext, event);
    assertTenantScopedMutation(context, {
      tenantId: auditEvent.payload.tenantId,
      companyId: auditEvent.payload.companyId,
      companyScoped: true,
    });

    try {
      await this.client.insert(toPersistenceRow(sanitizeStorageAuditEvent(auditEvent)));
    } catch {
      throw new StorageAuditPersistenceError();
    }
  }

  async listByObjectKey(tenantContext: TenantContext | undefined, objectKey?: string): Promise<StorageAuditEvent[]> {
    const { context, value: key } = normalizeValueArgs(tenantContext, objectKey, 'objectKey');
    const tenantId = context?.identity.tenantId ?? '';
    const companyId = context?.identity.companyId ?? '';
    assertTenantScopedQuery(context, { tenantId, companyId });

    try {
      const rows = await this.client.findByObjectKey(tenantId, companyId, key);
      return rows.map(toAuditEvent);
    } catch {
      throw new StorageAuditPersistenceError();
    }
  }

  async listByTenant(tenantContext: TenantContext | undefined, tenantId?: string): Promise<StorageAuditEvent[]> {
    const { context, value: scopedTenantId } = normalizeValueArgs(tenantContext, tenantId, 'tenantId');
    assertTenantScopedQuery(context, { tenantId: scopedTenantId });
    assertTenantWideReadAllowed(context);

    try {
      const rows = await this.client.findByTenant(scopedTenantId);

      return rows.map(toAuditEvent);
    } catch {
      throw new StorageAuditPersistenceError();
    }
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

function toPersistenceRow(event: StorageAuditEvent): StorageAuditPersistenceRow {
  return {
    id: event.id,
    tenantId: event.payload.tenantId,
    companyId: event.payload.companyId,
    userId: event.payload.actorId ?? null,
    requestId: event.payload.requestId ?? null,
    action: event.action,
    status: event.status,
    module: event.payload.module,
    bucket: event.payload.bucket ?? null,
    objectKey: event.payload.objectKey ?? null,
    filename: event.payload.normalizedFilename ?? event.payload.originalFilename,
    mimeType: event.payload.mimeType,
    sizeBytes: event.payload.sizeBytes,
    sha256: event.payload.sha256 ?? null,
    errorCode: event.payload.storageCode ?? event.payload.validationCode ?? null,
    metadataKeys: event.payload.metadataKeys,
    createdAt: new Date(event.occurredAt),
  };
}

function toAuditEvent(row: StorageAuditPersistenceRow): StorageAuditEvent {
  return sanitizeStorageAuditEvent({
    id: row.id,
    action: row.action,
    status: row.status,
    occurredAt: row.createdAt.toISOString(),
    payload: {
      tenantId: row.tenantId,
      companyId: row.companyId,
      module: row.module,
      originalFilename: row.filename ?? '',
      mimeType: row.mimeType ?? '',
      sizeBytes: row.sizeBytes ?? 0,
      metadataKeys: row.metadataKeys,
      ...(row.userId ? { actorId: row.userId } : {}),
      ...(row.requestId ? { requestId: row.requestId } : {}),
      ...(row.filename ? { normalizedFilename: row.filename } : {}),
      ...(row.bucket ? { bucket: row.bucket } : {}),
      ...(row.objectKey ? { objectKey: row.objectKey } : {}),
      ...(row.sha256 ? { sha256: row.sha256 } : {}),
      ...(row.errorCode ? { storageCode: row.errorCode } : {}),
    },
  });
}
