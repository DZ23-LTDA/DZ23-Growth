import type { StorageAuditEvent, StorageAuditPayload } from './storage-audit.types.js';

const maxReasonLength = 240;
const maxUserAgentLength = 240;

export function sanitizeStorageAuditPayload(payload: StorageAuditPayload): StorageAuditPayload {
  return {
    tenantId: payload.tenantId,
    companyId: payload.companyId,
    ...(payload.requestId ? { requestId: payload.requestId } : {}),
    ...(payload.actorId ? { actorId: payload.actorId } : {}),
    ...(payload.actorRole ? { actorRole: payload.actorRole } : {}),
    ...(payload.ip ? { ip: payload.ip } : {}),
    ...(payload.userAgent ? { userAgent: sanitizeUserAgent(payload.userAgent) } : {}),
    module: payload.module,
    originalFilename: payload.originalFilename,
    mimeType: payload.mimeType,
    sizeBytes: payload.sizeBytes,
    metadataKeys: [...new Set(payload.metadataKeys)].sort(),
    ...(payload.normalizedFilename ? { normalizedFilename: payload.normalizedFilename } : {}),
    ...(payload.bucket ? { bucket: payload.bucket } : {}),
    ...(payload.objectKey ? { objectKey: payload.objectKey } : {}),
    ...(payload.sha256 ? { sha256: payload.sha256 } : {}),
    ...(payload.validationCode ? { validationCode: payload.validationCode } : {}),
    ...(payload.storageCode ? { storageCode: payload.storageCode } : {}),
    ...(payload.reason ? { reason: sanitizeReason(payload.reason) } : {}),
  };
}

export function sanitizeStorageAuditEvent(event: StorageAuditEvent): StorageAuditEvent {
  return {
    id: event.id,
    action: event.action,
    status: event.status,
    payload: sanitizeStorageAuditPayload(event.payload),
    occurredAt: event.occurredAt,
  };
}

function sanitizeReason(reason: string): string {
  return reason
    .replace(/(access[_-]?key|secret[_-]?key|token|password|authorization)=\S+/giu, '$1=[redacted]')
    .slice(0, maxReasonLength);
}

function sanitizeUserAgent(userAgent: string): string {
  return userAgent.replace(/[\r\n\t]/gu, ' ').trim().slice(0, maxUserAgentLength);
}
