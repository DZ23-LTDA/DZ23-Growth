import { randomUUID } from 'node:crypto';

import { ObjectKeyBuilder } from '../objects/object-key-builder.js';
import { StorageError } from '../storage.errors.js';
import { validateUpload } from '../validation/upload-validation.js';
import { validateFileContent } from '../validation/file-content-validation.js';
import {
  assertTenantContextMatchesInput,
  createTenantContext,
  tenantRuntimeScope,
} from '../../tenant/index.js';

import type { StorageService } from '../storage.service.js';
import type { AuditRequestContext } from '../../security/index.js';
import type { TenantContext } from '../../tenant/index.js';
import type {
  StorageAuditAction,
  StorageAuditPayload,
  StorageAuditRepository,
  StorageAuditStatus,
} from '../audit/storage-audit.types.js';
import type { StorageModule } from '../policies/upload-policy.js';
import type { UploadAuditPayload, UploadValidationCode } from '../validation/upload-validation.js';

export type InternalUploadInput = {
  tenantId: string;
  companyId: string;
  module: StorageModule;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  buffer: Buffer | Uint8Array;
  metadata?: Record<string, unknown>;
  auditContext?: AuditRequestContext;
  tenantContext?: TenantContext;
};

export type InternalUploadAuditPayload = UploadAuditPayload & {
  tenantId: string;
  companyId: string;
  bucket?: string;
  objectKey?: string;
  auditContext?: AuditRequestContext;
  tenantContext?: TenantContext;
};

export type InternalUploadSuccessResult = {
  success: true;
  objectKey: string;
  bucket: string;
  sha256: string;
  size: number;
  mime: string;
  normalizedFilename: string;
  auditPayload: InternalUploadAuditPayload;
};

export type InternalUploadErrorCode =
  | 'UPLOAD_VALIDATION_FAILED'
  | 'STORAGE_UPLOAD_FAILED';

export type InternalUploadErrorResult = {
  success: false;
  code: InternalUploadErrorCode;
  message: string;
  validationCode?: UploadValidationCode;
  storageCode?: string;
  auditPayload: InternalUploadAuditPayload;
};

export type InternalUploadResult = InternalUploadSuccessResult | InternalUploadErrorResult;

export class InternalUploadUseCase {
  constructor(
    private readonly storage: StorageService,
    private readonly objectKeyBuilder = new ObjectKeyBuilder(),
    private readonly auditRepository?: StorageAuditRepository,
  ) {}

  async execute(input: InternalUploadInput): Promise<InternalUploadResult> {
    const tenantContext = input.tenantContext ?? createUseCaseTenantContext(input.tenantId, input.companyId);
    assertTenantContextMatchesInput(tenantContext, input);
    const tenantScope = tenantRuntimeScope(tenantContext);
    const companyId = tenantScope.companyId ?? input.companyId;
    const effectiveInput = {
      ...input,
      tenantId: tenantScope.tenantId,
      companyId,
      tenantContext,
    };
    await this.recordAudit(tenantContext, 'upload_requested', 'success', this.createInitialAuditPayload(effectiveInput));

    const validation = validateUpload({
      module: effectiveInput.module,
      filename: effectiveInput.filename,
      mimeType: effectiveInput.mimeType,
      sizeBytes: effectiveInput.sizeBytes,
      buffer: effectiveInput.buffer,
      ...(effectiveInput.metadata ? { metadata: effectiveInput.metadata } : {}),
    });
    const auditPayload = this.createAuditPayload(effectiveInput, validation.audit);

    if (!validation.allowed || !validation.normalizedFilename || !validation.sha256) {
      await this.recordAudit(tenantContext, 'upload_rejected', 'denied', this.toStorageAuditPayload(auditPayload, {
        validationCode: validation.code,
        reason: validation.reason ?? 'Upload validation failed.',
      }));

      return {
        success: false,
        code: 'UPLOAD_VALIDATION_FAILED',
        message: validation.reason ?? 'Upload validation failed.',
        validationCode: validation.code,
        auditPayload,
      };
    }

    const contentValidation = validateFileContent(effectiveInput.buffer, effectiveInput.mimeType);
    if (!contentValidation.valid || contentValidation.derivedMimeType !== effectiveInput.mimeType.trim().toLowerCase()) {
      const reason = contentValidation.valid ? 'Uploaded content type does not match the declared MIME type.' : contentValidation.reason;
      const rejectedAudit = { ...auditPayload, allowed: false, code: 'FILE_CONTENT_INVALID' as const, reason };
      await this.recordAudit(tenantContext, 'upload_rejected', 'denied', this.toStorageAuditPayload(rejectedAudit, { validationCode: 'FILE_CONTENT_INVALID', reason }));
      return { success: false, code: 'UPLOAD_VALIDATION_FAILED', message: reason, validationCode: 'FILE_CONTENT_INVALID', auditPayload: rejectedAudit };
    }

    await this.recordAudit(tenantContext, 'upload_validated', 'success', this.toStorageAuditPayload(auditPayload, {
      validationCode: validation.code,
    }));

    const bucket = this.storage.getConfig().bucket;
    const objectKey = this.objectKeyBuilder.build({
      tenantId: tenantScope.tenantId,
      companyId,
      module: effectiveInput.module,
      filename: validation.normalizedFilename,
    });
    const uploadAuditPayload = {
      ...auditPayload,
      bucket,
      objectKey,
    };

    try {
      await this.storage.putObject({
        bucket,
        key: objectKey,
        body: effectiveInput.buffer,
        contentType: effectiveInput.mimeType,
      });
    } catch (error) {
      const storageCode = error instanceof StorageError ? error.code : undefined;
      await this.recordAudit(tenantContext, 'upload_failed', 'failed', this.toStorageAuditPayload(uploadAuditPayload, {
        ...(storageCode ? { storageCode } : {}),
        reason: 'Storage upload failed.',
      }));

      return {
        success: false,
        code: 'STORAGE_UPLOAD_FAILED',
        message: 'Storage upload failed.',
        ...(storageCode ? { storageCode } : {}),
        auditPayload: uploadAuditPayload,
      };
    }

    await this.recordAudit(tenantContext, 'upload_stored', 'success', this.toStorageAuditPayload(uploadAuditPayload, {
      validationCode: validation.code,
    }));

    return {
      success: true,
      objectKey,
      bucket,
      sha256: validation.sha256,
      size: effectiveInput.sizeBytes,
      mime: effectiveInput.mimeType,
      normalizedFilename: validation.normalizedFilename,
      auditPayload: uploadAuditPayload,
    };
  }

  private createAuditPayload(input: InternalUploadInput, audit: UploadAuditPayload): InternalUploadAuditPayload {
    return {
      ...audit,
      tenantId: input.tenantId,
      companyId: input.companyId,
      ...(input.auditContext ? { auditContext: input.auditContext } : {}),
      ...(input.tenantContext ? { tenantContext: input.tenantContext } : {}),
    };
  }

  private createInitialAuditPayload(input: InternalUploadInput): StorageAuditPayload {
    return {
      tenantId: input.tenantId,
      companyId: input.companyId,
      module: input.module,
      originalFilename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      metadataKeys: input.metadata ? Object.keys(input.metadata).sort() : [],
      ...auditFields(input.auditContext),
    };
  }

  private toStorageAuditPayload(
    audit: InternalUploadAuditPayload,
    overrides: Partial<Pick<StorageAuditPayload, 'validationCode' | 'storageCode' | 'reason'>> = {},
  ): StorageAuditPayload {
    return {
      tenantId: audit.tenantId,
      companyId: audit.companyId,
      ...auditFields(audit.auditContext),
      module: audit.module,
      originalFilename: audit.originalFilename,
      mimeType: audit.mimeType,
      sizeBytes: audit.sizeBytes,
      metadataKeys: audit.metadataKeys,
      ...(audit.normalizedFilename ? { normalizedFilename: audit.normalizedFilename } : {}),
      ...(audit.bucket ? { bucket: audit.bucket } : {}),
      ...(audit.objectKey ? { objectKey: audit.objectKey } : {}),
      ...(audit.sha256 ? { sha256: audit.sha256 } : {}),
      ...overrides,
    };
  }

  private async recordAudit(
    tenantContext: TenantContext | undefined,
    action: StorageAuditAction,
    status: StorageAuditStatus,
    payload: StorageAuditPayload,
  ): Promise<void> {
    if (!this.auditRepository) {
      return;
    }

    await this.auditRepository.record(tenantContext, {
      id: randomUUID(),
      action,
      status,
      payload,
      occurredAt: new Date().toISOString(),
    });
  }
}

function auditFields(auditContext?: AuditRequestContext): Pick<
  StorageAuditPayload,
  'requestId' | 'actorId' | 'actorRole' | 'ip' | 'userAgent'
> {
  return {
    ...(auditContext?.requestId ? { requestId: auditContext.requestId } : {}),
    ...(auditContext?.actorId ? { actorId: auditContext.actorId } : {}),
    ...(auditContext?.actorRole ? { actorRole: auditContext.actorRole } : {}),
    ...(auditContext?.ip ? { ip: auditContext.ip } : {}),
    ...(auditContext?.userAgent ? { userAgent: auditContext.userAgent } : {}),
  };
}

function createUseCaseTenantContext(tenantId: string, companyId: string): TenantContext {
  return createTenantContext({
    identity: {
      tenantId,
      companyId,
    },
    scope: 'company',
    source: 'request_context',
    policy: {
      allowedCompanyIds: [companyId],
    },
  });
}
