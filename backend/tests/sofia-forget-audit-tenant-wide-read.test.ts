import { describe, expect, it } from 'vitest';

import { DrizzleSofiaForgetAuditRepository } from '../api/src/ai/sofia/forget/sofia-forget-audit.persistence.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type { SofiaForgetAuditPersistenceClient } from '../api/src/ai/sofia/forget/sofia-forget-audit.persistence.js';
import type { ActorRole } from '../api/src/security/index.js';

/*
 * F0-B7 (auditoria Qwen da C4b): a trilha do "esquecer" da Sofia é lida pelo inquilino inteiro
 * (sem filtro de empresa). Como as demais trilhas (C4b item 2), só papel de inquilino ou
 * plataforma lê por esse caminho; um operador da empresa X é recusado antes de ler.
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
const client = {
  insert: async () => undefined,
  findByTenant: async () => { reads.push('tenant'); return []; },
  findByTarget: async () => { reads.push('target'); return []; },
  findByStatus: async () => { reads.push('status'); return []; },
} as unknown as SofiaForgetAuditPersistenceClient;

describe('trilha do esquecer da Sofia exige papel de inquilino para ler tudo (F0-B7)', () => {
  it.each(['operator', 'manager', 'viewer'] as const)('%s da empresa X é recusado antes de ler', async (role) => {
    reads.length = 0;
    const repository = new DrizzleSofiaForgetAuditRepository(client);
    const context = actorContext(role);
    await expect(repository.listByTenant(context, 'tenant-1')).rejects.toMatchObject({ code: 'TENANT_WIDE_READ_ROLE_REQUIRED' });
    await expect(repository.listByTarget(context, 'memory_document', 'mem-1')).rejects.toMatchObject({ code: 'TENANT_WIDE_READ_ROLE_REQUIRED' });
    await expect(repository.listByStatus(context, 'validated')).rejects.toMatchObject({ code: 'TENANT_WIDE_READ_ROLE_REQUIRED' });
    expect(reads).toEqual([]);
  });

  it.each(['tenant_owner', 'tenant_admin', 'platform_owner'] as const)('%s lê a trilha do inquilino', async (role) => {
    reads.length = 0;
    const repository = new DrizzleSofiaForgetAuditRepository(client);
    const context = actorContext(role);
    await expect(repository.listByTenant(context, 'tenant-1')).resolves.toEqual([]);
    await expect(repository.listByTarget(context, 'memory_document', 'mem-1')).resolves.toEqual([]);
    await expect(repository.listByStatus(context, 'validated')).resolves.toEqual([]);
    expect(reads).toEqual(['tenant', 'target', 'status']);
  });
});
