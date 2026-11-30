import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { InternalUploadUseCase, StorageError } from '../api/src/storage/index.js';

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

describe('InternalUploadUseCase', () => {
  it('uploads an allowed file through StorageService mock', async () => {
    const storage = createStorageMock();
    const useCase = new InternalUploadUseCase(storage);
    const buffer = validPdf('contract-pdf-content');
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'Contrato Final.pdf',
      mimeType: 'application/pdf',
      sizeBytes: buffer.byteLength,
      buffer,
      metadata: { origin: 'internal' },
    });

    expect(result).toMatchObject({
      success: true,
      bucket: 'dz23-storage',
      sha256: createHash('sha256').update(buffer).digest('hex'),
      size: buffer.byteLength,
      mime: 'application/pdf',
      normalizedFilename: 'Contrato_Final.pdf',
    });
    expect(result.success && result.objectKey).toMatch(
      /^tenants\/tenant_1\/companies\/company-1\/contracts\/\d{4}\/\d{2}\/.+-Contrato_Final\.pdf$/u,
    );
    expect(storage.putObject).toHaveBeenCalledWith(expect.objectContaining({
      bucket: 'dz23-storage',
      key: result.success ? result.objectKey : '',
      body: buffer,
      contentType: 'application/pdf',
    }));
  });

  it('returns a standardized validation error for forbidden files', async () => {
    const storage = createStorageMock();
    const useCase = new InternalUploadUseCase(storage);
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'attachments',
      filename: 'payload.pdf.exe',
      mimeType: 'application/pdf',
      sizeBytes: 100,
      buffer: Buffer.from('bad'),
    });

    expect(result).toMatchObject({
      success: false,
      code: 'UPLOAD_VALIDATION_FAILED',
      validationCode: 'FILE_EXTENSION_BLOCKED',
      auditPayload: {
        allowed: false,
        tenantId: 'tenant_1',
        companyId: 'company-1',
      },
    });
    expect(storage.putObject).not.toHaveBeenCalled();
  });

  it('returns hash and audit payload for successful upload', async () => {
    const storage = createStorageMock();
    const useCase = new InternalUploadUseCase(storage);
    const buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const expectedHash = createHash('sha256').update(buffer).digest('hex');
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'avatars',
      filename: 'Profile.png',
      mimeType: 'image/png',
      sizeBytes: buffer.byteLength,
      buffer,
      metadata: { source: 'backoffice', public: false },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.sha256).toBe(expectedHash);
      expect(result.auditPayload).toMatchObject({
        allowed: true,
        code: 'UPLOAD_ALLOWED',
        sha256: expectedHash,
        metadataKeys: ['public', 'source'],
        bucket: 'dz23-storage',
        objectKey: result.objectKey,
      });
    }
  });

  it('generates object keys using tenant, company, module and normalized filename', async () => {
    const storage = createStorageMock();
    const useCase = new InternalUploadUseCase(storage);
    const result = await useCase.execute({
      tenantId: 'tenant_x',
      companyId: 'company_y',
      module: 'documents',
      filename: 'Planilha Mensal.csv',
      mimeType: 'text/csv',
      sizeBytes: Buffer.byteLength('coluna\nvalor\n'),
      buffer: Buffer.from('coluna\nvalor\n'),
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.objectKey).toContain('tenants/tenant_x/companies/company_y/documents/');
      expect(result.objectKey.endsWith('-Planilha_Mensal.csv')).toBe(true);
    }
  });

  it('returns storage error without leaking the original exception', async () => {
    const storage = createStorageMock({
      putObject: vi.fn(async () => {
        throw new StorageError('STORAGE_PERMISSION_DENIED', 'Storage permission denied.');
      }) as StorageService['putObject'],
    });
    const useCase = new InternalUploadUseCase(storage);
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
      message: 'Storage upload failed.',
      storageCode: 'STORAGE_PERMISSION_DENIED',
    });
  });

  it('returns validation error for unsafe metadata', async () => {
    const storage = createStorageMock();
    const useCase = new InternalUploadUseCase(storage);
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'documents',
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: Buffer.byteLength('pdf'),
      buffer: Buffer.from('pdf'),
      metadata: { token: 'must-not-be-accepted' },
    });

    expect(result).toMatchObject({
      success: false,
      code: 'UPLOAD_VALIDATION_FAILED',
      validationCode: 'METADATA_UNSAFE',
    });
    expect(result.auditPayload.metadataKeys).toEqual(['token']);
    expect(JSON.stringify(result.auditPayload)).not.toContain('must-not-be-accepted');
  });

  it('rejects declared file sizes that differ from the loaded content', async () => {
    const storage = createStorageMock();
    const useCase = new InternalUploadUseCase(storage);
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'documents',
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1,
      buffer: Buffer.from('larger-content'),
    });

    expect(result).toMatchObject({
      success: false,
      code: 'UPLOAD_VALIDATION_FAILED',
      validationCode: 'FILE_SIZE_MISMATCH',
    });
    expect(storage.putObject).not.toHaveBeenCalled();
  });
});
