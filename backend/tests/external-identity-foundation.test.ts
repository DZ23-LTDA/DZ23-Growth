import { describe, expect, it } from 'vitest';

import {
  ExternalIdentityError,
  ExternalIdentityService,
  InMemoryExternalIdentityRepository,
} from '../api/src/external-identity/index.js';

const now = new Date('2026-07-25T18:00:00.000Z');
const pepper = 'external-identity-test-pepper-32-characters-minimum';

describe('external identity foundation', () => {
  it('issues hash-only grant, redeems once, authenticates and audits every write', async () => {
    const repository = new InMemoryExternalIdentityRepository();
    const service = new ExternalIdentityService(repository, { emailHashPepper: pepper, now: () => now });
    const issued = await service.issueGrant({
      scope: { tenantId: 'tenant-a', companyId: 'company-a' },
      actorUserId: 'admin-a',
      kind: 'customer',
      subjectRef: 'contact-1',
      email: 'Customer@Example.com',
      scopes: ['portal.customer.read'],
    });
    expect(JSON.stringify(repository)).not.toContain(issued.grantToken);
    expect(JSON.stringify(repository)).not.toContain('customer@example.com');
    const redeemed = await service.redeemGrant(issued.grantToken);
    expect(await service.authenticate(redeemed.sessionToken)).toMatchObject({
      tenantId: 'tenant-a', companyId: 'company-a', kind: 'customer', subjectRef: 'contact-1',
    });
    await expect(service.redeemGrant(issued.grantToken)).rejects.toMatchObject({ code: 'EXTERNAL_GRANT_INVALID' });
    expect(repository.audit.map((event) => event.action)).toEqual(['grant_issued', 'grant_redeemed']);
  });

  it('isolates identity listing and session revocation by tenant and company', async () => {
    const repository = new InMemoryExternalIdentityRepository();
    const service = new ExternalIdentityService(repository, { emailHashPepper: pepper, now: () => now });
    const grantA = await service.issueGrant({ scope: { tenantId: 'tenant-a', companyId: 'company-a' }, actorUserId: 'admin-a', kind: 'employee', subjectRef: 'employee-a', email: 'a@example.com', scopes: ['portal.employee.read'] });
    await service.issueGrant({ scope: { tenantId: 'tenant-b', companyId: 'company-b' }, actorUserId: 'admin-b', kind: 'employee', subjectRef: 'employee-b', email: 'b@example.com', scopes: ['portal.employee.read'] });
    const sessionA = await service.redeemGrant(grantA.grantToken);
    expect((await service.listIdentities({ tenantId: 'tenant-a', companyId: 'company-a' })).map((identity) => identity.subjectRef)).toEqual(['employee-a']);
    expect((await service.listIdentities({ tenantId: 'tenant-b', companyId: 'company-b' })).map((identity) => identity.subjectRef)).toEqual(['employee-b']);
    expect(await service.revokeSession({ tenantId: 'tenant-b', companyId: 'company-b' }, sessionA.principal.sessionId, 'admin-b')).toBe(false);
    expect(await service.authenticate(sessionA.sessionToken)).toBeTruthy();
    expect(await service.revokeSession({ tenantId: 'tenant-a', companyId: 'company-a' }, sessionA.principal.sessionId, 'admin-a')).toBe(true);
    await expect(service.authenticate(sessionA.sessionToken)).rejects.toBeInstanceOf(ExternalIdentityError);
  });

  it('rejects expired grants and malformed scopes without leaking token values', async () => {
    const repository = new InMemoryExternalIdentityRepository();
    const service = new ExternalIdentityService(repository, { emailHashPepper: pepper, grantTtlMs: -1, now: () => now });
    const issued = await service.issueGrant({ scope: { tenantId: 'tenant-a', companyId: 'company-a' }, actorUserId: 'admin-a', kind: 'customer', subjectRef: 'contact-1', email: 'a@example.com', scopes: ['portal.customer.read'] });
    await expect(service.redeemGrant(issued.grantToken)).rejects.toMatchObject({ code: 'EXTERNAL_GRANT_EXPIRED' });
    await expect(service.issueGrant({ scope: { tenantId: 'tenant-a', companyId: 'company-a' }, actorUserId: 'admin-a', kind: 'customer', subjectRef: 'contact-2', email: 'b@example.com', scopes: ['INVALID SCOPE'] })).rejects.toMatchObject({ code: 'EXTERNAL_SCOPES_INVALID' });
  });
});
