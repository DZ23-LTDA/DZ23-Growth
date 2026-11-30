import { describe, expect, it } from 'vitest';

import { InMemoryMembershipRepository } from '../api/src/membership/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type { CompanyMembership, TenantMembership } from '../api/src/membership/index.js';

/**
 * F0-G3 item 3 no repositório em memória (o mesmo contrato do Postgres, provado em
 * membership-tenant-admin-f0g3.integration.test.ts): rebaixar/suspender um admin de inquilino
 * passa pela mesma trava por inquilino e pela guarda de último admin.
 */
const tenantId = 'tenant-g3';
const companyId = 'company-g3';

function repository(companyAdminActive = true) {
  const tenantMemberships: TenantMembership[] = [
    { tenantId, actorId: 'tenant-admin', role: 'tenant_admin', status: 'active' },
    { tenantId, actorId: 'company-admin', role: 'operator', status: 'active' },
  ];
  const companyMemberships: CompanyMembership[] = [
    { tenantId, companyId, actorId: 'tenant-admin', role: 'operator', status: 'active' },
    { tenantId, companyId, actorId: 'company-admin', role: companyAdminActive ? 'company_admin' : 'operator', status: 'active' },
  ];
  const context = createTenantContext({ identity: { tenantId, companyId }, scope: 'company', source: 'request_context', policy: { allowedCompanyIds: [companyId] } });
  return new InMemoryMembershipRepository(context, { tenantMemberships, companyMemberships });
}

describe('F0-G3 item 3: último admin no papel de inquilino (em memória)', () => {
  it('suspender ou rebaixar o último admin de inquilino é 409 e nada muda', async () => {
    const repo = repository(false);
    await expect(repo.updateTenantMembership({ tenantId, actorId: 'tenant-admin', status: 'suspended' }))
      .rejects.toMatchObject({ code: 'USER_LAST_ADMIN_REQUIRED', statusCode: 409 });
    await expect(repo.updateTenantMembership({ tenantId, actorId: 'tenant-admin', role: 'manager' }))
      .rejects.toMatchObject({ code: 'USER_LAST_ADMIN_REQUIRED' });
    expect(await repo.getTenantMembership({ tenantId, actorId: 'tenant-admin' })).toMatchObject({ role: 'tenant_admin', status: 'active' });
  });

  it('com outro admin ativo na empresa, passa; trocar tenant_admin por tenant_owner nunca é bloqueado', async () => {
    const repo = repository(false);
    await expect(repo.updateTenantMembership({ tenantId, actorId: 'tenant-admin', role: 'tenant_owner' })).resolves.toMatchObject({ role: 'tenant_owner' });
    const withOther = repository(true);
    await expect(withOther.updateTenantMembership({ tenantId, actorId: 'tenant-admin', status: 'suspended' })).resolves.toMatchObject({ status: 'suspended' });
  });

  it('rebaixar no inquilino e na empresa ao mesmo tempo: um passa, o outro é 409', async () => {
    const repo = repository(true);
    const results = await Promise.allSettled([
      repo.updateTenantMembership({ tenantId, actorId: 'tenant-admin', role: 'operator' }),
      repo.updateCompanyMembershipKeepingAdmin({ tenantId, companyId, actorId: 'company-admin', role: 'operator' }, (others) => {
        if (others === 0) throw Object.assign(new Error('last admin'), { code: 'USER_LAST_ADMIN_REQUIRED', statusCode: 409 });
      }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
});
