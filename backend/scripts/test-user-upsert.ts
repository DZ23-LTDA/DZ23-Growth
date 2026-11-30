import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import {
  Argon2PasswordVerifier,
  CredentialRepositoryFactory,
  CredentialsService,
  DefaultPasswordHashPolicy,
  InMemoryCredentialRepository,
} from '../api/src/auth/index.js';
import { BillingRepositoryFactory, InMemoryBillingRepository } from '../api/src/billing/index.js';
import {
  type BillingProvisioningRepository,
  DrizzleBillingProvisioningRepository,
  InMemoryBillingProvisioningRepository,
} from '../api/src/billing/provisioning/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';

type TestUserEnv = {
  NODE_ENV: string;
  TEST_USER_EMAIL: string;
  TEST_USER_NAME: string;
  TEST_USER_PASSWORD: string;
  TEST_TENANT_NAME: string;
  TEST_TENANT_SLUG: string;
  TEST_COMPANY_NAME: string;
  TEST_COMPANY_SLUG: string;
  TEST_USER_CONFIRM: string;
};

export async function runTestUserUpsertCommand(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const dryRun = argv.includes('--dry-run');
  let database: DatabaseService | undefined;
  let credentials: CredentialsService | undefined;

  try {
    const parsed = parseTestUserEnv(env);
    if (!isOperationalE2eEmail(parsed.TEST_USER_EMAIL)) {
      return fail('TEST_USER_EMAIL_NOT_ALLOWED', 'Only operational E2E users can be created by this command.');
    }
    if (!dryRun && parsed.NODE_ENV === 'production' && parsed.TEST_USER_CONFIRM !== 'yes') {
      return fail('TEST_USER_CONFIRM_REQUIRED', 'Production test user upsert requires explicit confirmation.');
    }

    const passwordPolicy = new DefaultPasswordHashPolicy();
    const passwordDecision = passwordPolicy.validate({
      password: parsed.TEST_USER_PASSWORD,
      email: parsed.TEST_USER_EMAIL,
      userName: parsed.TEST_USER_NAME,
    });
    if (!passwordDecision.allowed) {
      return fail('TEST_USER_PASSWORD_INVALID', 'Test user password does not satisfy the security policy.');
    }

    const config = dryRun ? undefined : ConfigService.fromEnv(env);
    database = config ? new DatabaseService(config) : undefined;
    credentials = new CredentialsService(
      dryRun ? new InMemoryCredentialRepository() : new CredentialRepositoryFactory(config!, database!),
    );

    const provisioningRepository = dryRun
      ? new InMemoryBillingProvisioningRepository()
      : new DrizzleBillingProvisioningRepository(database!);
    const billingRepository = dryRun
      ? new InMemoryBillingRepository()
      : (await new BillingRepositoryFactory(config!, database!).create()).repository;
    const passwordVerifier = new Argon2PasswordVerifier();

    const tenant = await findOrCreateTenant(provisioningRepository, parsed);
    const company = await findOrCreateCompany(provisioningRepository, tenant.id, parsed);
    const user = await findOrCreateActiveUser(provisioningRepository, parsed);

    await provisioningRepository.ensureTenantMembership({ tenantId: tenant.id, userId: user.id, role: 'operator' });
    await provisioningRepository.ensureCompanyMembership({
      tenantId: tenant.id,
      companyId: company.id,
      userId: user.id,
      role: 'operator',
    });
    await provisioningRepository.ensureWorkspace({
      tenantId: tenant.id,
      companyId: company.id,
      slug: parsed.TEST_COMPANY_SLUG,
      name: parsed.TEST_COMPANY_NAME,
    });

    const existingCredential = dryRun ? undefined : await credentials.getByUserId(user.id);
    const passwordHash = await passwordVerifier.hashPassword(parsed.TEST_USER_PASSWORD);
    if (!dryRun && existingCredential) {
      await credentials.rotatePasswordHash({
        userId: user.id,
        passwordHash,
        passwordAlgorithm: 'argon2id',
        passwordVersion: existingCredential.passwordVersion + 1,
      });
    } else if (!dryRun) {
      await credentials.savePasswordHash({
        userId: user.id,
        passwordHash,
        passwordAlgorithm: 'argon2id',
        passwordVersion: 1,
        status: 'active',
      });
    }

    const plan = await billingRepository.getPlanByCode('enterprise');
    if (!plan) {
      await shutdown(credentials, database);
      return fail('ENTERPRISE_PLAN_NOT_FOUND', 'Enterprise plan is not available. Run billing plan seed first.');
    }

    const customer = await billingRepository.saveCustomer({
      id: crypto.randomUUID(),
      tenantId: tenant.id,
      companyId: company.id,
      email: parsed.TEST_USER_EMAIL,
      name: parsed.TEST_USER_NAME,
      status: 'active',
      metadata: { source: 'operational_test_user' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const existingSubscription = await billingRepository.getActiveSubscription({ tenantId: tenant.id, companyId: company.id });
    const now = new Date().toISOString();
    const subscription = await billingRepository.saveSubscription({
      id: existingSubscription?.id ?? crypto.randomUUID(),
      tenantId: tenant.id,
      companyId: company.id,
      billingCustomerId: customer.id,
      planId: plan.id,
      status: 'active',
      interval: 'yearly',
      currentPeriodStart: existingSubscription?.currentPeriodStart ?? now,
      // F0-D6d: 'active' só libera com período conhecido; renova um ano a cada upsert.
      currentPeriodEnd: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      cancelAtPeriodEnd: false,
      createdAt: existingSubscription?.createdAt ?? now,
      updatedAt: now,
    });

    await billingRepository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: tenant.id,
      companyId: company.id,
      eventType: 'plan_changed',
      status: 'processed',
      metadata: {
        source: 'operational_test_user_upsert',
        planCode: 'enterprise',
        subscriptionId: subscription.id,
      },
      createdAt: now,
    });

    console.log(JSON.stringify({
      success: true,
      dryRun,
      user: {
        id: user.id,
        email: maskEmail(parsed.TEST_USER_EMAIL),
        status: 'active',
      },
      tenant: {
        slug: parsed.TEST_TENANT_SLUG,
      },
      company: {
        slug: parsed.TEST_COMPANY_SLUG,
      },
      membership: {
        tenantRole: 'operator',
        companyRole: 'operator',
      },
      billing: {
        planCode: 'enterprise',
        status: subscription.status,
        interval: subscription.interval,
        expiresAt: null,
      },
      credentialRotated: Boolean(existingCredential),
    }, null, 2));

    await shutdown(credentials, database);
    return 0;
  } catch {
    await shutdown(credentials, database);
    return fail('TEST_USER_UPSERT_FAILED', 'Test user could not be created or updated.');
  }
}

function parseTestUserEnv(env: NodeJS.ProcessEnv): TestUserEnv {
  return {
    NODE_ENV: env.NODE_ENV ?? 'development',
    TEST_USER_EMAIL: requiredEnv(env, 'TEST_USER_EMAIL').trim().toLowerCase(),
    TEST_USER_NAME: requiredEnv(env, 'TEST_USER_NAME').trim(),
    TEST_USER_PASSWORD: requiredEnv(env, 'TEST_USER_PASSWORD'),
    TEST_TENANT_NAME: requiredEnv(env, 'TEST_TENANT_NAME').trim(),
    TEST_TENANT_SLUG: normalizeSlug(requiredEnv(env, 'TEST_TENANT_SLUG')),
    TEST_COMPANY_NAME: requiredEnv(env, 'TEST_COMPANY_NAME').trim(),
    TEST_COMPANY_SLUG: normalizeSlug(requiredEnv(env, 'TEST_COMPANY_SLUG')),
    TEST_USER_CONFIRM: env.TEST_USER_CONFIRM ?? 'no',
  };
}

function requiredEnv(env: NodeJS.ProcessEnv, name: keyof TestUserEnv): string {
  const value = env[name];
  if (!value) {
    throw new Error(`${name}_REQUIRED`);
  }
  return value;
}

function normalizeSlug(value: string): string {
  const slug = value.trim().toLowerCase();
  if (!/^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug)) {
    throw new Error('TEST_USER_SLUG_INVALID');
  }
  return slug;
}

function isOperationalE2eEmail(email: string): boolean {
  return /^e2e(?:\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$/u.test(email);
}

async function findOrCreateTenant(
  repository: BillingProvisioningRepository,
  env: TestUserEnv,
) {
  const existing = await repository.findTenantBySlug(env.TEST_TENANT_SLUG);
  if (existing) {
    throw new Error('TEST_USER_TENANT_MUST_BE_NEW');
  }
  return repository.createTenant({ slug: env.TEST_TENANT_SLUG, name: env.TEST_TENANT_NAME });
}

async function findOrCreateCompany(
  repository: BillingProvisioningRepository,
  tenantId: string,
  env: TestUserEnv,
) {
  const existing = await repository.findCompanyBySlug(tenantId, env.TEST_COMPANY_SLUG);
  if (existing) {
    throw new Error('TEST_USER_COMPANY_MUST_BE_NEW');
  }
  return repository.createCompany({ tenantId, slug: env.TEST_COMPANY_SLUG, name: env.TEST_COMPANY_NAME });
}

async function findOrCreateActiveUser(
  repository: BillingProvisioningRepository,
  env: TestUserEnv,
) {
  const existing = await repository.findUserByEmail(env.TEST_USER_EMAIL);
  if (existing) {
    if (existing.status !== 'active') {
      await repository.activateUser(existing.id);
    }
    return { ...existing, status: 'active' };
  }

  const created = await repository.createPendingUser({ email: env.TEST_USER_EMAIL, name: env.TEST_USER_NAME });
  await repository.activateUser(created.id);
  return { ...created, status: 'active' };
}

function maskEmail(email: string): string {
  const [localPart = '', domain = ''] = email.split('@');
  if (!domain) {
    return '***';
  }
  const visible = localPart.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(localPart.length - visible.length, 3))}@${domain}`;
}

function fail(code: string, message: string): number {
  console.error(JSON.stringify({
    success: false,
    code,
    message,
  }, null, 2));
  return 1;
}

async function shutdown(credentials: CredentialsService | undefined, database: DatabaseService | undefined): Promise<void> {
  await credentials?.shutdown();
  await database?.shutdown();
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  process.exit(await runTestUserUpsertCommand());
}
