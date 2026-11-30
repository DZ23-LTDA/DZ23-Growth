import { describe, expect, it } from 'vitest';

import {
  DrizzleStorageAuditRepository,
  InternalUploadUseCase,
  StorageAuditPersistenceError,
} from '../api/src/storage/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';

const VALID_PDF = Buffer.from('%PDF-1.7\ndocument\n%%EOF');

import type {
  StorageAuditEvent,
  StorageAuditPersistenceClient,
  StorageAuditPersistenceRow,
  StorageService,
} from '../api/src/storage/index.js';

class FakeStorageAuditPersistenceClient implements StorageAuditPersistenceClient {
  readonly rows: StorageAuditPersistenceRow[] = [];

  constructor(private readonly fail = false) {}

  async insert(row: StorageAuditPersistenceRow): Promise<void> {
    if (this.fail) {
      throw new Error('database unavailable with secret=must-not-leak');
    }

    this.rows.push(row);
  }

  async findByObjectKey(tenantId: string, companyId: string, objectKey: string): Promise<StorageAuditPersistenceRow[]> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    return this.rows.filter((row) => row.tenantId === tenantId && row.companyId === companyId && row.objectKey === objectKey);
  }

  async findByTenant(tenantId: string): Promise<StorageAuditPersistenceRow[]> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    return this.rows.filter((row) => row.tenantId === tenantId);
  }
}

function createEvent(overrides: Partial<StorageAuditEvent> = {}): StorageAuditEvent {
  return {
    id: '123e4567-e89b-12d3-a456-426614174000',
    action: 'upload_stored',
    status: 'success',
    occurredAt: '2026-07-01T18:00:00.000Z',
    payload: {
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      originalFilename: 'contract.pdf',
      normalizedFilename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 3,
      metadataKeys: ['origin'],
      bucket: 'dz23-storage',
      objectKey: 'tenants/tenant_1/companies/company-1/contracts/2026/07/id-contract.pdf',
      sha256: 'abc123',
    },
    ...overrides,
  };
}

function createStorageMock(): StorageService {
  return {
    putObject: async () => undefined,
    getConfig: () => ({
      provider: 'minio',
      internalUrl: 'http://minio-dz23:9000',
      endpoint: 'http://minio-dz23:9000',
      bucket: 'dz23-storage',
      accessKey: 'placeholder-minio-access-key',
      secretKey: 'placeholder-minio-secret-key',
      region: 'us-east-1',
      useSsl: false,
      signedUrlTtlSeconds: 900,
    }),
  } as unknown as StorageService;
}

describe('DrizzleStorageAuditRepository', () => {
  it('records audit events as persistence rows', async () => {
    const client = new FakeStorageAuditPersistenceClient();
    const repository = new DrizzleStorageAuditRepository(client);

    await repository.record(createEvent());

    expect(client.rows).toHaveLength(1);
    expect(client.rows[0]).toMatchObject({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      action: 'upload_stored',
      status: 'success',
      module: 'contracts',
      bucket: 'dz23-storage',
      filename: 'contract.pdf',
      metadataKeys: ['origin'],
    });
  });

  it('lists events by object key', async () => {
    const client = new FakeStorageAuditPersistenceClient();
    const repository = new DrizzleStorageAuditRepository(client);
    const wanted = createEvent();
    const other = createEvent({
      id: '223e4567-e89b-12d3-a456-426614174000',
      payload: {
        ...wanted.payload,
        objectKey: 'tenants/tenant_1/companies/company-1/contracts/2026/07/id-other.pdf',
      },
    });

    await repository.record(wanted);
    await repository.record(other);

    const context = createTenantContext({ identity: { tenantId: 'tenant_1', companyId: 'company-1' }, scope: 'company', source: 'request_context', policy: { allowedCompanyIds: ['company-1'] } });
    const events = await repository.listByObjectKey(context, wanted.payload.objectKey ?? '');

    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe(wanted.id);
  });

  it('lists events by tenant', async () => {
    const client = new FakeStorageAuditPersistenceClient();
    const repository = new DrizzleStorageAuditRepository(client);

    await repository.record(createEvent());
    await repository.record(createEvent({
      id: '323e4567-e89b-12d3-a456-426614174000',
      payload: {
        ...createEvent().payload,
        tenantId: 'tenant_2',
      },
    }));

    const events = await repository.listByTenant('tenant_2');

    expect(events).toHaveLength(1);
    expect(events[0]?.payload.tenantId).toBe('tenant_2');
  });

  it('persists redacted audit data without metadata values or content', async () => {
    const client = new FakeStorageAuditPersistenceClient();
    const repository = new DrizzleStorageAuditRepository(client);

    await repository.record(createEvent({
      payload: {
        ...createEvent().payload,
        metadataKeys: ['source'],
        reason: 'failed token=secret-value',
      },
    }));

    const serialized = JSON.stringify(client.rows);

    expect(serialized).toContain('source');
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('buffer');
    expect(serialized).not.toContain('file-content');
  });

  it('normalizes database errors', async () => {
    const repository = new DrizzleStorageAuditRepository(new FakeStorageAuditPersistenceClient(true));

    await expect(repository.record(createEvent())).rejects.toBeInstanceOf(StorageAuditPersistenceError);
    await expect(repository.record(createEvent())).rejects.toMatchObject({
      code: 'STORAGE_AUDIT_PERSISTENCE_ERROR',
      message: 'Storage audit persistence failed.',
    });
  });

  it('works with InternalUploadUseCase through StorageAuditRepository port', async () => {
    const client = new FakeStorageAuditPersistenceClient();
    const repository = new DrizzleStorageAuditRepository(client);
    const useCase = new InternalUploadUseCase(createStorageMock(), undefined, repository);
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: VALID_PDF.byteLength,
      buffer: VALID_PDF,
    });

    expect(result.success).toBe(true);
    expect(client.rows.map((row) => row.action)).toEqual([
      'upload_requested',
      'upload_validated',
      'upload_stored',
    ]);
  });
});
