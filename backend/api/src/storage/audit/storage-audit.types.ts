import type { StorageModule } from '../policies/upload-policy.js';
import type { UploadValidationCode } from '../validation/upload-validation.js';
import type { AuditRequestContext } from '../../security/index.js';
import type { TenantContext } from '../../tenant/index.js';

export type StorageAuditAction =
  | 'upload_requested'
  | 'upload_validated'
  | 'upload_rejected'
  | 'upload_stored'
  | 'upload_failed'
  | 'download_signed_url_created'
  | 'delete_requested'
  | 'delete_completed'
  | 'delete_failed';

export type StorageAuditStatus = 'success' | 'denied' | 'failed';

export type StorageAuditPayload = {
  tenantId: string;
  companyId: string;
  requestId?: string;
  actorId?: string;
  actorRole?: AuditRequestContext['actorRole'];
  ip?: string;
  userAgent?: string;
  module: StorageModule;
  originalFilename: string;
  normalizedFilename?: string;
  mimeType: string;
  sizeBytes: number;
  metadataKeys: string[];
  bucket?: string;
  objectKey?: string;
  sha256?: string;
  validationCode?: UploadValidationCode;
  storageCode?: string;
  reason?: string;
};

export type StorageAuditEvent = {
  id: string;
  action: StorageAuditAction;
  status: StorageAuditStatus;
  payload: StorageAuditPayload;
  occurredAt: string;
};

export interface StorageAuditRepository {
  record(tenantContext: TenantContext | undefined, event?: StorageAuditEvent): Promise<void>;
  listByObjectKey(tenantContext: TenantContext | undefined, objectKey?: string): Promise<StorageAuditEvent[]>;
  listByTenant(tenantContext: TenantContext | undefined, tenantId?: string): Promise<StorageAuditEvent[]>;
}
