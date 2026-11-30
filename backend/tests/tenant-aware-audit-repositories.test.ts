import { describe, expect, it } from 'vitest';

import {
  InMemoryStorageAuditRepository,
} from '../api/src/storage/index.js';
import {
  InMemoryAiMemoryAuditRepository,
} from '../api/src/ai/memory/index.js';
import {
  InMemorySofiaForgetAuditRepository,
  InMemorySofiaForgetIdempotencyRepository,
  createSofiaForgetIdempotencyScope,
  hashSofiaForgetRequest,
} from '../api/src/ai/sofia/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type { StorageAuditEvent } from '../api/src/storage/index.js';
import type { AiMemoryAuditEvent } from '../api/src/ai/memory/index.js';
import type {
  SofiaForgetAuditEvent,
  SofiaForgetRequest,
} from '../api/src/ai/sofia/index.js';

const tenantContext = createTenantContext({
  identity: { tenantId: 'tenant_1', companyId: 'company-1' },
  scope: 'company',
  source: 'request_context',
  policy: { allowedCompanyIds: ['company-1'] },
});

const otherTenantContext = createTenantContext({
  identity: { tenantId: 'tenant_2', companyId: 'company-2' },
  scope: 'company',
  source: 'request_context',
  policy: { allowedCompanyIds: ['company-2'] },
});

const storageEvent: StorageAuditEvent = {
  id: 'storage-event-1',
  action: 'upload_stored',
  status: 'success',
  occurredAt: new Date(0).toISOString(),
  payload: {
    tenantId: 'tenant_1',
    companyId: 'company-1',
    module: 'contracts',
    originalFilename: 'contract.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1,
    metadataKeys: [],
    objectKey: 'tenants/tenant_1/contracts/file.pdf',
  },
};

const aiEvent: AiMemoryAuditEvent = {
  id: 'ai-event-1',
  action: 'memory_index_stored',
  status: 'success',
  occurredAt: new Date(0).toISOString(),
  payload: {
    tenantId: 'tenant_1',
    companyId: 'company-1',
    module: 'support',
    memoryDocumentId: 'memory-1',
    metadataKeys: [],
  },
};

const sofiaEvent: SofiaForgetAuditEvent = {
  id: 'forget-event-1',
  action: 'forget_scheduled',
  status: 'scheduled',
  occurredAt: new Date(0).toISOString(),
  payload: {
    tenantId: 'tenant_1',
    companyId: 'company-1',
    scope: 'memory_document',
    documentId: 'memory-1',
    retentionDays: 90,
    physicalDeleteExecuted: false,
    metadataKeys: [],
  },
};

const forgetRequest: SofiaForgetRequest = {
  tenantId: 'tenant_1',
  companyId: 'company-1',
  scope: 'memory_document',
  documentId: 'memory-1',
  idempotencyKey: 'idempotency-key-1',
  authorization: {
    userId: 'actor-1',
    role: 'tenant_owner',
    permissions: ['sofia:forget:memory_document'],
    actor: {
      id: 'actor-1',
      role: 'tenant_owner',
      tenantId: 'tenant_1',
      companyId: 'company-1',
      companyIds: ['company-1'],
    },
  },
};

describe('Tenant-aware audit repositories', () => {
  it('Storage Audit blocks missing and cross-tenant contexts', async () => {
    const repository = new InMemoryStorageAuditRepository();

    await expect(repository.record(undefined, storageEvent)).rejects.toThrow(/TenantContext/u);
    await expect(repository.record(otherTenantContext, storageEvent)).rejects.toThrow(/cross-tenant/u);

    await repository.record(tenantContext, storageEvent);
    await expect(repository.listByTenant(otherTenantContext, 'tenant_1')).rejects.toThrow(/cross-tenant/u);
    await expect(repository.listByTenant(tenantContext, 'tenant_1')).resolves.toHaveLength(1);
  });

  it('AI Memory Audit blocks cross-tenant list and accepts tenant-scoped record', async () => {
    const repository = new InMemoryAiMemoryAuditRepository();

    await expect(repository.record(undefined, aiEvent)).rejects.toThrow(/TenantContext/u);
    await repository.record(tenantContext, aiEvent);

    await expect(repository.listByTenant(otherTenantContext, 'tenant_1')).rejects.toThrow(/cross-tenant/u);
    await expect(repository.listByMemoryDocumentId(tenantContext, 'memory-1')).resolves.toHaveLength(1);
  });

  it('Sofia Forget Audit blocks cross-tenant queries', async () => {
    const repository = new InMemorySofiaForgetAuditRepository();

    await expect(repository.record(undefined, sofiaEvent)).rejects.toThrow(/TenantContext/u);
    await repository.record(tenantContext, sofiaEvent);

    await expect(repository.listByTenant(otherTenantContext, 'tenant_1')).rejects.toThrow(/cross-tenant/u);
    await expect(repository.listByTarget(tenantContext, 'memory_document', 'memory-1')).resolves.toHaveLength(1);
  });

  it('Sofia Forget Idempotency blocks cross-tenant save/get', async () => {
    const repository = new InMemorySofiaForgetIdempotencyRepository();
    const scope = createSofiaForgetIdempotencyScope(forgetRequest);
    const record = {
      id: 'idem-1',
      tenantId: 'tenant_1',
      userId: 'actor-1',
      scope: 'memory_document' as const,
      targetType: 'memory_document' as const,
      targetId: 'memory-1',
      idempotencyKeyHash: scope.idempotencyKeyHash,
      requestHash: hashSofiaForgetRequest(forgetRequest),
      result: {
        success: true,
        status: 'scheduled' as const,
        scope: 'memory_document' as const,
        tenantId: 'tenant_1',
        retentionDays: 90,
        physicalDeleteExecuted: false as const,
      },
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      expiresAt: null,
    };

    await expect(repository.save(undefined, record)).rejects.toThrow(/TenantContext/u);
    await expect(repository.save(otherTenantContext, record)).rejects.toThrow(/cross-tenant/u);
    await repository.save(tenantContext, record);

    await expect(repository.get(otherTenantContext, scope)).rejects.toThrow(/cross-tenant/u);
    await expect(repository.get(tenantContext, scope)).resolves.toMatchObject({ id: 'idem-1' });
  });
});

