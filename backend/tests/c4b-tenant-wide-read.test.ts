import { describe, expect, it } from 'vitest';

import { DrizzleAiMemoryAuditRepository } from '../api/src/ai/memory/index.js';
import { DrizzleStorageAuditRepository } from '../api/src/storage/audit/storage-audit.persistence.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type { AiMemoryAuditPersistenceClient } from '../api/src/ai/memory/index.js';
import type { StorageAuditPersistenceClient } from '../api/src/storage/audit/storage-audit.persistence.js';
import type { ActorRole } from '../api/src/security/index.js';

/*
 * F0-C4b item 2: as leituras do inquilino inteiro (dz23.company_id = '', curinga de empresa nas
 * políticas de ai_memory_audit_events e storage_audit_events) só para papel de inquilino
 * (tenant_owner/tenant_admin) ou plataforma. Um operador da empresa X não lê a empresa Y do mesmo
 * inquilino por esse caminho. (A prova no banco está em c4b-rls-reinforcements.integration.test.ts.)
 */
function actorContext(role: ActorRole) {
  return createTenantContext({
    identity: { tenantId: 'tenant-1', companyId: 'company-x', actorId: `${role}-1`, actorRole: role },
    scope: 'company',
    source: 'authenticated_actor',
    actor: { id: `${role}-1`, role, tenantId: 'tenant-1', companyId: 'company-x', companyIds: ['company-x'] },
    policy: { allowedCompanyIds: ['company-x'] },
  });
}

const reads: string[] = [];
const aiClient = {
  insert: async () => undefined,
  findByTenant: async () => { reads.push('ai:tenant'); return []; },
  findByMemoryDocumentId: async () => { reads.push('ai:document'); return []; },
  findBySourceObjectKey: async () => { reads.push('ai:object'); return []; },
} as unknown as AiMemoryAuditPersistenceClient;
const storageClient = {
  insert: async () => undefined,
  findByObjectKey: async () => [],
  findByTenant: async () => { reads.push('storage:tenant'); return []; },
} as unknown as StorageAuditPersistenceClient;

describe('leitura do inquilino inteiro exige papel de inquilino (F0-C4b item 2)', () => {
  it.each(['operator', 'manager', 'viewer'] as const)('%s da empresa X é recusado antes de ler', async (role) => {
    reads.length = 0;
    const context = actorContext(role);
    const ai = new DrizzleAiMemoryAuditRepository(aiClient);
    const storage = new DrizzleStorageAuditRepository(storageClient);
    await expect(ai.listByTenant(context, 'tenant-1')).rejects.toMatchObject({ code: 'TENANT_WIDE_READ_ROLE_REQUIRED' });
    await expect(ai.listByMemoryDocumentId(context, 'doc-1')).rejects.toMatchObject({ code: 'TENANT_WIDE_READ_ROLE_REQUIRED' });
    await expect(ai.listBySourceObjectKey(context, 'tenants/t/x.pdf')).rejects.toMatchObject({ code: 'TENANT_WIDE_READ_ROLE_REQUIRED' });
    await expect(storage.listByTenant(context, 'tenant-1')).rejects.toMatchObject({ code: 'TENANT_WIDE_READ_ROLE_REQUIRED' });
    expect(reads).toEqual([]);
  });

  it.each(['tenant_owner', 'tenant_admin', 'platform_owner'] as const)('%s lê o inquilino inteiro', async (role) => {
    reads.length = 0;
    const context = actorContext(role);
    await expect(new DrizzleAiMemoryAuditRepository(aiClient).listByTenant(context, 'tenant-1')).resolves.toEqual([]);
    await expect(new DrizzleStorageAuditRepository(storageClient).listByTenant(context, 'tenant-1')).resolves.toEqual([]);
    expect(reads).toEqual(['ai:tenant', 'storage:tenant']);
  });
});
