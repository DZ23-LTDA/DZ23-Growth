import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const source = async (relativePath: string): Promise<string> => readFile(
  fileURLToPath(new URL(`../api/src/${relativePath}`, import.meta.url)),
  'utf8',
);

describe('tenant mutation scope contracts', () => {
  it.each([
    ['agent-executions/drizzle-agent-tool.repository.ts', 'eq(agentToolLimits.tenantId, limits.tenantId)', 'eq(agentToolLimits.companyId, limits.companyId)'],
    ['developer/drizzle-developer-api-key.repository.ts', 'eq(developerApiKeys.tenantId, input.record.tenantId)', 'eq(developerApiKeys.companyId, input.record.companyId)'],
    ['operational-onboarding/operational-onboarding.repository.ts', 'eq(companySettings.tenantId, input.tenantId)', 'eq(companySettings.companyId, input.companyId)'],
    ['billing/repositories/billing.database-client.ts', 'eq(billingCustomers.tenantId, customer.tenantId)', 'eq(billingCustomers.companyId, customer.companyId)'],
    ['billing/repositories/billing.database-client.ts', 'eq(subscriptions.tenantId, input.tenantId)', 'eq(subscriptions.companyId, input.companyId)'],
    ['billing/provisioning/provisioning.repository.ts', 'eq(companyMemberships.tenantId, input.tenantId)', 'eq(companyMemberships.companyId, input.companyId)'],
    ['plugins/public-push.ts', 'eq(pushSubscriptions.tenantId, scope.tenantId)', 'eq(pushSubscriptions.companyId, scope.companyId)'],
    ['external-identity/drizzle-external-identity.repository.ts', 'eq(externalAccessGrants.tenantId, grant.tenantId)', 'eq(externalAccessGrants.companyId, grant.companyId)'],
    ['billing/provisioning/provisioning.repository.ts', 'eq(billingOnboardingRequests.tenantId, input.tenantId)', 'eq(billingOnboardingRequests.companyId, input.companyId)'],
  ])('keeps the final write scoped in %s', async (path, tenantPredicate, companyPredicate) => {
    const contents = await source(path);
    expect(contents).toContain(tenantPredicate);
    expect(contents).toContain(companyPredicate);
  });

  it('consumes onboarding capabilities atomically inside the resolved tenant and company', async () => {
    const contents = await source('billing/provisioning/provisioning.repository.ts');
    expect(contents).toMatch(/async ensureWorkspace[\s\S]*?return this\.withTenantScope\(input\.tenantId, input\.companyId,[\s\S]*?client\.insert\(workspaces\)/u);
    expect(contents).toContain('isNull(billingOnboardingRequests.setupTokenConsumedAt)');
    expect(contents).toContain('inArray(billingOnboardingRequests.status, openOnboardingStatuses)');
    expect(contents).toContain("required(updated, 'ONBOARDING_COMPLETE_FAILED')");
  });

  it.each([
    ['ai/memory/audit/ai-memory-audit.database-client.ts', 'eq(aiMemoryAuditEvents.tenantId, tenantId)', undefined],
    ['ai/sofia/forget/sofia-forget-audit.database-client.ts', 'eq(sofiaForgetAuditEvents.tenantId, tenantId)', undefined],
    ['storage/audit/storage-audit.database-client.ts', 'eq(storageAuditEvents.tenantId, tenantId)', 'eq(storageAuditEvents.companyId, companyId)'],
  ])('keeps sensitive audit reads scoped in %s', async (path, tenantPredicate, companyPredicate) => {
    const contents = await source(path);
    expect(contents).toContain(tenantPredicate);
    if (companyPredicate) expect(contents).toContain(companyPredicate);
  });

  it.each([
    ['ai/memory/audit/ai-memory-audit.persistence.ts', "if (!memoryDocumentId && typeof tenantContext === 'string')"],
    ['ai/memory/audit/in-memory-ai-memory-audit.repository.ts', "if (!memoryDocumentId && typeof tenantContext === 'string')"],
    ['ai/sofia/forget/sofia-forget-audit.persistence.ts', "if (!targetId && typeof tenantContext === 'string'"],
    ['ai/sofia/forget/sofia-forget.audit.ts', "if (!targetId && typeof tenantContext === 'string'"],
    ['storage/audit/storage-audit.persistence.ts', "if (!objectKey && typeof tenantContext === 'string')"],
    ['storage/audit/in-memory-storage-audit.repository.ts', "if (!objectKey && typeof tenantContext === 'string')"],
  ])('does not preserve an unscoped string-only audit read in %s', async (path, forbidden) => {
    const contents = await source(path);
    expect(contents).not.toContain(forbidden);
  });

  it('keeps subscription upserts tenant-scoped and persists plan changes', async () => {
    const contents = await source('billing/repositories/billing.database-client.ts');
    expect(contents).toContain('setWhere: and(');
    expect(contents).toContain('eq(subscriptions.tenantId, subscription.tenantId)');
    expect(contents).toContain('eq(subscriptions.companyId, subscription.companyId)');
    expect(contents).toContain('planId: subscription.planId');
    expect(contents).toContain('interval: subscription.interval');
  });

  it('keeps authentication capabilities single-use at the final database write', async () => {
    const contents = await source('auth/account-flows/account-flow.database-client.ts');
    expect(contents).toContain("eq(authPasswordResetTokens.status, 'pending')");
    expect(contents).toContain('attempts: sql`${authPasswordResetTokens.attempts} + 1`');
    expect(contents).toContain('lt(authPasswordResetTokens.attempts, authPasswordResetTokens.maxAttempts)');
    expect(contents).toContain('gt(authPasswordResetTokens.expiresAt, consumedAt)');
    expect(contents).toContain("eq(authOtpChallenges.status, 'pending')");
    expect(contents).toContain('attempts: sql`${authOtpChallenges.attempts} + 1`');
    expect(contents).toContain('lt(authOtpChallenges.attempts, authOtpChallenges.maxAttempts)');
    expect(contents).toContain('gt(authOtpChallenges.expiresAt, consumedAt)');
    expect(contents).toContain("eq(authClaimTokens.status, 'pending')");
    expect(contents).toContain('gt(authClaimTokens.expiresAt, acceptedAt)');
    expect(contents).toContain("eq(authTeamInvitations.status, 'pending')");
    expect(contents).toContain('gt(authTeamInvitations.expiresAt, acceptedAt)');
  });
});
