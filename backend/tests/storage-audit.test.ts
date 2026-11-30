import { describe, expect, it, vi } from 'vitest';

import {
  InMemoryStorageAuditRepository,
  InternalUploadUseCase,
  StorageError,
} from '../api/src/storage/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type { StorageService } from '../api/src/storage/index.js';

const validPdf = (content = 'document') => Buffer.from(`%PDF-1.7\n${content}\n%%EOF`);

function createStorageMock(overrides: Partial<Pick<StorageService, 'putObject' | 'getConfig'>> = {}): StorageService {
  return {
    putObject: vi.fn(async () => undefined),
    getConfig: vi.fn(() => ({
      provider: 'minio',
      internalUrl: 'http://minio-dz23:9000',
      endpoint: 'http://minio-dz23:9000',
      bucket: 'dz23-storage',
      accessKey: 'placeholder-minio-access-key',
      secretKey: 'placeholder-minio-secret-key',
      region: 'us-east-1',
      useSsl: false,
      signedUrlTtlSeconds: 900,
    })),
    ...overrides,
  } as unknown as StorageService;
}

function companyContext() {
  return createTenantContext({ identity: { tenantId: 'tenant_1', companyId: 'company-1' }, scope: 'company', source: 'request_context', policy: { allowedCompanyIds: ['company-1'] } });
}

describe('Storage Audit Contract', () => {
  it('records requested, validated and stored events on success', async () => {
    const repository = new InMemoryStorageAuditRepository();
    const storage = createStorageMock();
    const useCase = new InternalUploadUseCase(storage, undefined, repository);
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: validPdf().byteLength,
      buffer: validPdf(),
      metadata: { origin: 'internal' },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error('Expected upload success.');
    }

    const events = await repository.listByObjectKey(companyContext(), result.objectKey);
    expect(events.map((event) => event.action)).toEqual(['upload_stored']);

    const tenantEvents = await repository.listByTenant('tenant_1');
    expect(tenantEvents.map((event) => event.action)).toEqual([
      'upload_requested',
      'upload_validated',
      'upload_stored',
    ]);
    expect(tenantEvents.every((event) => event.status === 'success')).toBe(true);
  });

  it('records rejected event when validation fails', async () => {
    const repository = new InMemoryStorageAuditRepository();
    const storage = createStorageMock();
    const useCase = new InternalUploadUseCase(storage, undefined, repository);
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'attachments',
      filename: 'payload.pdf.exe',
      mimeType: 'application/pdf',
      sizeBytes: 3,
      buffer: Buffer.from('bad'),
    });

    expect(result).toMatchObject({
      success: false,
      code: 'UPLOAD_VALIDATION_FAILED',
    });

    const events = await repository.listByTenant('tenant_1');
    expect(events.map((event) => event.action)).toEqual(['upload_requested', 'upload_rejected']);
    expect(events[1]).toMatchObject({
      status: 'denied',
      payload: {
        validationCode: 'FILE_EXTENSION_BLOCKED',
      },
    });
  });

  it('records failed event when storage fails', async () => {
    const repository = new InMemoryStorageAuditRepository();
    const storage = createStorageMock({
      putObject: vi.fn(async () => {
        throw new StorageError('STORAGE_UNAVAILABLE', 'Storage service is unavailable.');
      }) as StorageService['putObject'],
    });
    const useCase = new InternalUploadUseCase(storage, undefined, repository);
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: validPdf().byteLength,
      buffer: validPdf(),
    });

    expect(result).toMatchObject({
      success: false,
      code: 'STORAGE_UPLOAD_FAILED',
      storageCode: 'STORAGE_UNAVAILABLE',
    });

    const events = await repository.listByTenant('tenant_1');
    expect(events.map((event) => event.action)).toEqual([
      'upload_requested',
      'upload_validated',
      'upload_failed',
    ]);
    expect(events[2]).toMatchObject({
      status: 'failed',
      payload: {
        storageCode: 'STORAGE_UNAVAILABLE',
      },
    });
  });

  it('does not record buffer or file content in audit events', async () => {
    const repository = new InMemoryStorageAuditRepository();
    const useCase = new InternalUploadUseCase(createStorageMock(), undefined, repository);
    await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: validPdf('super-sensitive-file').byteLength,
      buffer: validPdf('super-sensitive-file'),
    });

    const events = await repository.listByTenant('tenant_1');
    const serialized = JSON.stringify(events);

    expect(serialized).not.toContain('super-sensitive-file');
    expect(serialized).not.toContain('buffer');
    expect(serialized).not.toContain('body');
  });

  it('does not record secrets or metadata values in audit events', async () => {
    const repository = new InMemoryStorageAuditRepository();
    const useCase = new InternalUploadUseCase(createStorageMock(), undefined, repository);
    await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: validPdf().byteLength,
      buffer: validPdf(),
      metadata: { source: 'private-metadata-value' },
    });

    const events = await repository.listByTenant('tenant_1');
    const serialized = JSON.stringify(events);

    expect(serialized).toContain('source');
    expect(serialized).not.toContain('private-metadata-value');
    expect(serialized).not.toContain('placeholder-minio-secret-key');
    expect(serialized).not.toContain('placeholder-minio-access-key');
  });

  it('listByObjectKey returns only events for that object key', async () => {
    const repository = new InMemoryStorageAuditRepository();
    const useCase = new InternalUploadUseCase(createStorageMock(), undefined, repository);
    const first = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'first.pdf',
      mimeType: 'application/pdf',
      sizeBytes: validPdf('one').byteLength,
      buffer: validPdf('one'),
    });
    const second = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'second.pdf',
      mimeType: 'application/pdf',
      sizeBytes: validPdf('two').byteLength,
      buffer: validPdf('two'),
    });

    if (!first.success || !second.success) {
      throw new Error('Expected both uploads to succeed.');
    }

    const firstEvents = await repository.listByObjectKey(companyContext(), first.objectKey);

    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]?.payload.objectKey).toBe(first.objectKey);
    expect(firstEvents[0]?.payload.objectKey).not.toBe(second.objectKey);
  });

  it('listByTenant returns only events for that tenant', async () => {
    const repository = new InMemoryStorageAuditRepository();
    const useCase = new InternalUploadUseCase(createStorageMock(), undefined, repository);
    await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'first.pdf',
      mimeType: 'application/pdf',
      sizeBytes: validPdf('one').byteLength,
      buffer: validPdf('one'),
    });
    await useCase.execute({
      tenantId: 'tenant_2',
      companyId: 'company-2',
      module: 'contracts',
      filename: 'second.pdf',
      mimeType: 'application/pdf',
      sizeBytes: validPdf('two').byteLength,
      buffer: validPdf('two'),
    });

    const tenantEvents = await repository.listByTenant('tenant_2');

    expect(tenantEvents).toHaveLength(3);
    expect(tenantEvents.every((event) => event.payload.tenantId === 'tenant_2')).toBe(true);
  });
});
