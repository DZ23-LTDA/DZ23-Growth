import { describe, expect, it } from 'vitest';

import { DrizzleBillingProvisioningRepository, InMemoryBillingProvisioningRepository } from '../api/src/billing/provisioning/provisioning.repository.js';
import type { BillingOnboardingRecord } from '../api/src/billing/provisioning/provisioning.types.js';
import type { DatabaseService } from '../api/src/database/index.js';

type Kind = 'read' | 'write';
class Query implements PromiseLike<unknown[]> {
  constructor(private readonly fake: FakeClient, private readonly kind: Kind) {}
  from() { return this; } where() { return this; } limit() { return this; } orderBy() { return this; } returning() { return this; }
  values(value: unknown) { this.fake.values.push(value); return this; }
  set(value: unknown) { this.fake.values.push(value); return this; }
  then<TResult1 = unknown[], TResult2 = never>(fulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null, rejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.fake.next(this.kind)).then(fulfilled, rejected);
  }
}
class FakeClient {
  readonly reads: unknown[][] = []; readonly writes: unknown[][] = []; readonly executeRows: unknown[][] = []; readonly values: unknown[] = []; readonly tenantScopes: unknown[] = []; executions = 0;
  select() { return new Query(this, 'read'); } insert() { return new Query(this, 'write'); } update() { return new Query(this, 'write'); }
  readonly executed: unknown[] = [];
  async execute(query?: unknown) { this.executions += 1; this.executed.push(query); return { rows: this.executeRows.shift() ?? [] }; }
  async transaction<T>(handler: (client: FakeClient) => Promise<T>) { return handler(this); }
  next(kind: Kind) { return (kind === 'read' ? this.reads : this.writes).shift() ?? []; }
}
function repository(fake: FakeClient) {
  const database = {
    getClient: () => fake,
    transactions: () => ({ run: <T>(handler: (input: { client: FakeClient }) => Promise<T>) => handler({ client: fake }) }),
    withTenantReadScope: <T>(_tenantId: string, handler: (client: FakeClient) => Promise<T>) => handler(fake),
    withTenantScope: <T>(scope: unknown, handler: (client: FakeClient) => Promise<T>) => {
      fake.tenantScopes.push(scope);
      return handler(fake);
    },
  } as unknown as DatabaseService;
  return new DrizzleBillingProvisioningRepository(database);
}

const now = new Date('2026-07-30T10:00:00.000Z');
const tenantRow = { id: 'tenant-id', slug: 'empresa', name: 'Empresa', status: 'active' };
const companyRow = { id: 'company-id', tenantId: tenantRow.id, slug: 'matriz', name: 'Matriz', status: 'active' };
const userRow = { id: 'user-id', name: 'Responsável', status: 'pending' };
const workspaceRow = { id: 'workspace-id', tenantId: tenantRow.id, companyId: companyRow.id, slug: 'principal', name: 'Principal', status: 'active' };
const onboarding: BillingOnboardingRecord = {
  id: 'onboarding-id', checkoutSessionId: 'checkout-id', stripeCustomerId: 'customer-id', stripeSubscriptionId: 'subscription-id',
  ownerEmail: 'owner@example.com', ownerName: 'Responsável', companyName: 'Empresa', tenantSlug: 'empresa', companySlug: 'matriz',
  planCode: 'business', interval: 'monthly', status: 'provisioned', tenantId: tenantRow.id, companyId: companyRow.id,
  userId: userRow.id, workspaceId: workspaceRow.id, setupTokenHash: 'token-hash', setupTokenExpiresAt: now.toISOString(),
  emailStatus: 'sent', metadata: { source: 'checkout' }, createdAt: now.toISOString(), updatedAt: now.toISOString(),
};
const onboardingRow = {
  ...onboarding, setupTokenExpiresAt: now, setupTokenConsumedAt: null, profileOnboardingCompletedAt: null,
  profileOnboardingCompletedBy: null, errorCode: null, errorMessage: null, createdAt: now, updatedAt: now,
};

describe('DrizzleBillingProvisioningRepository', () => {
  it('holds an advisory transaction lock and reuses its transaction client', async () => {
    const fake = new FakeClient(); const client = repository(fake); fake.executeRows.push([], [tenantRow]);
    await expect(client.withProvisioningLock({ ownerEmail: ' OWNER@EXAMPLE.COM ', checkoutSessionId: 'checkout-id' }, async (locked) => locked.findTenantBySlug('empresa'))).resolves.toEqual(tenantRow);
    expect(fake.executions).toBe(2);
  });

  it('creates and reads the tenant, company, user and workspace identities', async () => {
    const fake = new FakeClient(); const client = repository(fake);
    // F1-C3: createCompany chama provision_company_access_presets na mesma transação (uma execute a mais).
    // F3-B1: e, antes dela, f3_provision_finance_defaults (mais uma execute).
    fake.executeRows.push([tenantRow], [tenantRow], [], [], [userRow], [userRow]);
    fake.reads.push([companyRow], [], [workspaceRow]);
    fake.writes.push([companyRow], [workspaceRow]);
    await expect(client.findTenantBySlug('empresa')).resolves.toEqual(tenantRow);
    await expect(client.createTenant({ slug: 'empresa', name: 'Empresa' })).resolves.toEqual(tenantRow);
    await expect(client.findCompanyBySlug(tenantRow.id, 'matriz')).resolves.toEqual(companyRow);
    await expect(client.createCompany({ tenantId: tenantRow.id, slug: 'matriz', name: 'Matriz' })).resolves.toEqual(companyRow);
    expect(JSON.stringify(fake.executed.at(-1))).toContain('provision_company_access_presets');
    expect(JSON.stringify(fake.executed.at(-2))).toContain('f3_provision_finance_defaults');
    await expect(client.findUserByEmail(onboarding.ownerEmail)).resolves.toEqual(userRow);
    await expect(client.createPendingUser({ email: onboarding.ownerEmail, name: onboarding.ownerName })).resolves.toEqual(userRow);
    const workspaceRef = { id: workspaceRow.id, tenantId: workspaceRow.tenantId, slug: workspaceRow.slug, name: workspaceRow.name, status: workspaceRow.status };
    fake.tenantScopes.length = 0;
    await expect(client.ensureWorkspace({ tenantId: tenantRow.id, companyId: companyRow.id, slug: 'principal', name: 'Principal' })).resolves.toEqual(workspaceRef);
    await expect(client.ensureWorkspace({ tenantId: tenantRow.id, companyId: companyRow.id, slug: 'principal', name: 'Principal' })).resolves.toEqual(workspaceRef);
    expect(fake.tenantScopes).toEqual([
      { tenantId: tenantRow.id, companyId: companyRow.id },
      { tenantId: tenantRow.id, companyId: companyRow.id },
    ]);
  });

  it('activates identity and upserts scoped memberships without retaining conflicting active access', async () => {
    const fake = new FakeClient(); const client = repository(fake);
    fake.executeRows.push([{ id: userRow.id }], []);
    fake.reads.push([], [], [{ id: 'tenant-membership-id' }], [{ id: 'company-membership-id' }]);
    fake.writes.push([], [], [], [], [], [], [], []);
    await client.activateUser(userRow.id);
    await client.restrictActiveMembershipsTo({ tenantId: tenantRow.id, companyId: companyRow.id, userId: userRow.id });
    await client.ensureTenantMembership({ tenantId: tenantRow.id, userId: userRow.id, role: 'company_owner' });
    await client.ensureCompanyMembership({ tenantId: tenantRow.id, companyId: companyRow.id, userId: userRow.id, role: 'company_owner' });
    await client.ensureTenantMembership({ tenantId: tenantRow.id, userId: userRow.id, role: 'company_owner' });
    await client.ensureCompanyMembership({ tenantId: tenantRow.id, companyId: companyRow.id, userId: userRow.id, role: 'company_owner' });
    // F1-C3: cada ensureCompanyMembership liga o vínculo ao perfil pronto do papel (UPDATE ... access_profile_id).
    expect(fake.executions).toBe(4);
    expect(fake.executed.slice(2).map((query) => JSON.stringify(query)).every((query) => query.includes('access_profile_id'))).toBe(true);
    expect(fake.values).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'company_owner', status: 'active' }),
    ]));
  });

  it('persists, finds and completes onboarding records atomically', async () => {
    const fake = new FakeClient(); const client = repository(fake);
    fake.executeRows.push([], []);
    fake.reads.push([onboardingRow], [onboardingRow], [onboardingRow], [], [onboardingRow]);
    fake.writes.push([onboardingRow], [{ id: onboarding.id }], [onboardingRow]);
    await expect(client.getOnboardingByCheckoutSession(onboarding.checkoutSessionId)).resolves.toEqual(onboarding);
    await expect(client.getOpenOnboardingByOwnerEmail(onboarding.ownerEmail)).resolves.toEqual(onboarding);
    await expect(client.getOnboardingBySetupTokenHash('token-hash')).resolves.toEqual(onboarding);
    await expect(client.saveOnboardingRequest(onboarding)).resolves.toEqual(onboarding);
    await expect(client.markOnboardingCompleted({ id: onboarding.id, tenantId: tenantRow.id, companyId: companyRow.id, consumedAt: now })).resolves.toBeUndefined();
    await expect(client.getLatestOnboardingByCompany({ tenantId: tenantRow.id, companyId: companyRow.id })).resolves.toEqual(onboarding);
    await expect(client.markProfileOnboardingCompleted({ id: onboarding.id, tenantId: tenantRow.id, companyId: companyRow.id, actorId: userRow.id, completedAt: now })).resolves.toEqual(onboarding);
  });

  it('updates existing onboarding and falls back idempotently after a concurrent profile completion', async () => {
    const fake = new FakeClient(); const client = repository(fake);
    fake.reads.push([{ id: onboarding.id }], [onboardingRow]); fake.writes.push([onboardingRow], []);
    await expect(client.saveOnboardingRequest(onboarding)).resolves.toEqual(onboarding);
    await expect(client.markProfileOnboardingCompleted({ id: onboarding.id, tenantId: tenantRow.id, companyId: companyRow.id, actorId: userRow.id, completedAt: now })).resolves.toEqual(onboarding);
  });

  it('F0-C4: looks up pre-tenant onboarding only with the RLS key of that lookup in the transaction', async () => {
    const fake = new FakeClient(); const client = repository(fake);
    fake.reads.push([onboardingRow], [onboardingRow], [onboardingRow]);
    await client.getOnboardingByCheckoutSession('checkout-id');
    await client.getOpenOnboardingByOwnerEmail('owner@example.com');
    await client.getOnboardingBySetupTokenHash('token-hash');
    const keys = fake.executed.map((query) => JSON.stringify(query));
    expect(keys).toHaveLength(3);
    for (const text of keys) {
      expect(text).toContain('dz23.onboarding_checkout_session_id');
      expect(text).toContain('dz23.onboarding_setup_token_hash');
      expect(text).toContain('dz23.onboarding_owner_email');
    }
    expect(keys[0]).toContain('checkout-id');
    expect(keys[1]).toContain('owner@example.com');
    expect(keys[2]).toContain('token-hash');
    expect(fake.tenantScopes).toEqual([]);
  });

  it('returns misses and rejects mandatory writes that return no row', async () => {
    const fake = new FakeClient(); const client = repository(fake);
    fake.reads.push([], [], [], [], [], [], [], []); fake.writes.push([], [], [], [], [], []);
    await expect(client.findTenantBySlug('missing')).resolves.toBeUndefined();
    await expect(client.findCompanyBySlug(tenantRow.id, 'missing')).resolves.toBeUndefined();
    await expect(client.findUserByEmail('missing@example.com')).resolves.toBeUndefined();
    await expect(client.getOnboardingByCheckoutSession('missing')).resolves.toBeUndefined();
    await expect(client.getOpenOnboardingByOwnerEmail('missing@example.com')).resolves.toBeUndefined();
    await expect(client.getOnboardingBySetupTokenHash('missing')).resolves.toBeUndefined();
    await expect(client.createTenant({ slug: 'missing', name: 'Missing' })).rejects.toMatchObject({ code: 'TENANT_CREATE_FAILED' });
    await expect(client.createCompany({ tenantId: tenantRow.id, slug: 'missing', name: 'Missing' })).rejects.toMatchObject({ code: 'COMPANY_CREATE_FAILED' });
    await expect(client.createPendingUser({ email: 'missing@example.com', name: 'Missing' })).rejects.toMatchObject({ code: 'USER_CREATE_FAILED' });
    await expect(client.ensureWorkspace({ tenantId: tenantRow.id, companyId: companyRow.id, slug: 'missing', name: 'Missing' })).rejects.toMatchObject({ code: 'WORKSPACE_CREATE_FAILED' });
    await expect(client.saveOnboardingRequest(onboarding)).rejects.toMatchObject({ code: 'ONBOARDING_SAVE_FAILED' });
    await expect(client.markOnboardingCompleted({ id: onboarding.id, tenantId: tenantRow.id, companyId: companyRow.id, consumedAt: now })).rejects.toMatchObject({ code: 'ONBOARDING_COMPLETE_FAILED' });
  });
});

describe('InMemoryBillingProvisioningRepository contract parity', () => {
  it('runs the complete identity, membership, workspace and onboarding lifecycle', async () => {
    const client = new InMemoryBillingProvisioningRepository();
    const locked = await client.withProvisioningLock({ ownerEmail: onboarding.ownerEmail, checkoutSessionId: onboarding.checkoutSessionId }, async (repository) => repository.createTenant({ slug: tenantRow.slug, name: tenantRow.name }));
    expect(locked).toMatchObject({ slug: tenantRow.slug, status: 'active' });
    const tenant = await client.findTenantBySlug(tenantRow.slug);
    const company = await client.createCompany({ tenantId: tenant!.id, slug: companyRow.slug, name: companyRow.name });
    const user = await client.createPendingUser({ email: onboarding.ownerEmail, name: onboarding.ownerName });
    await client.activateUser(user.id);
    await client.ensureTenantMembership({ tenantId: tenant!.id, userId: user.id, role: 'company_owner' });
    await client.ensureCompanyMembership({ tenantId: tenant!.id, companyId: company.id, userId: user.id, role: 'company_owner' });
    const workspace = await client.ensureWorkspace({ tenantId: tenant!.id, companyId: company.id, slug: workspaceRow.slug, name: workspaceRow.name });
    await expect(client.ensureWorkspace({ tenantId: tenant!.id, companyId: company.id, slug: workspaceRow.slug, name: workspaceRow.name })).resolves.toEqual(workspace);
    await expect(client.findCompanyBySlug(tenant!.id, companyRow.slug)).resolves.toEqual(company);
    await expect(client.findUserByEmail(onboarding.ownerEmail)).resolves.toMatchObject({ id: user.id, status: 'active' });

    const record = { ...onboarding, tenantId: tenant!.id, companyId: company.id, userId: user.id, workspaceId: workspace.id };
    await client.saveOnboardingRequest(record);
    await expect(client.getOnboardingByCheckoutSession(record.checkoutSessionId)).resolves.toEqual(record);
    await expect(client.getOpenOnboardingByOwnerEmail(record.ownerEmail)).resolves.toEqual(record);
    await expect(client.getOnboardingBySetupTokenHash(record.setupTokenHash!)).resolves.toEqual(record);
    await expect(client.getLatestOnboardingByCompany({ tenantId: tenant!.id, companyId: company.id })).resolves.toEqual(record);
    const profile = await client.markProfileOnboardingCompleted({ id: record.id, tenantId: tenant!.id, companyId: company.id, actorId: user.id, completedAt: now });
    await expect(client.markProfileOnboardingCompleted({ id: record.id, tenantId: tenant!.id, companyId: company.id, actorId: user.id, completedAt: now })).resolves.toEqual(profile);
    await client.markOnboardingCompleted({ id: record.id, tenantId: tenant!.id, companyId: company.id, consumedAt: now });
    await expect(client.getOpenOnboardingByOwnerEmail(record.ownerEmail)).resolves.toBeUndefined();
  });

  it('removes conflicting memberships and rejects missing terminal transitions', async () => {
    const client = new InMemoryBillingProvisioningRepository();
    client.tenantMemberships.set('old', { tenantId: 'old-tenant', userId: userRow.id, role: 'member' });
    client.companyMemberships.set('old', { tenantId: 'old-tenant', companyId: 'old-company', userId: userRow.id, role: 'member' });
    await client.restrictActiveMembershipsTo({ tenantId: tenantRow.id, companyId: companyRow.id, userId: userRow.id });
    expect(client.tenantMemberships.size).toBe(0);
    expect(client.companyMemberships.size).toBe(0);
    await expect(client.markOnboardingCompleted({ id: 'missing', tenantId: tenantRow.id, companyId: companyRow.id, consumedAt: now })).rejects.toMatchObject({ code: 'ONBOARDING_COMPLETE_FAILED' });
    await expect(client.markProfileOnboardingCompleted({ id: 'missing', tenantId: tenantRow.id, companyId: companyRow.id, actorId: userRow.id, completedAt: now })).rejects.toMatchObject({ code: 'PROFILE_ONBOARDING_COMPLETE_FAILED' });
  });
});
