import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  BillingRepositoryFactory,
  DrizzleBillingProvisioningRepository,
} from '../api/src/billing/index.js';

import type { BillingOnboardingRecord } from '../api/src/billing/index.js';

const checkoutSessionId = readCheckoutSessionId();
const requireCompleted = shouldRequireCompleted();
const requireEmailSent = shouldRequireEmailSent();
const config = ConfigService.fromEnv();
const database = new DatabaseService(config);

try {
  const provisioningRepository = new DrizzleBillingProvisioningRepository(database);
  const billingRepositoryFactory = new BillingRepositoryFactory(config, database);
  const { repository: billingRepository } = await billingRepositoryFactory.create();

  const onboarding = await provisioningRepository.getOnboardingByCheckoutSession(checkoutSessionId);
  if (!onboarding) {
    console.log(JSON.stringify({
      ok: false,
      code: 'BILLING_ONBOARDING_NOT_FOUND',
      checkoutSessionId: maskCheckoutSessionId(checkoutSessionId),
      message: 'No billing onboarding record found for the checkout session.',
    }, null, 2));
    process.exitCode = 1;
  } else {
    const missing = requiredProvisioningFields(onboarding);
    const subscription = onboarding.tenantId && onboarding.companyId
      ? await billingRepository.getActiveSubscription({
        tenantId: onboarding.tenantId,
        companyId: onboarding.companyId,
      })
      : undefined;
    const customer = onboarding.tenantId && onboarding.companyId
      ? await billingRepository.getCustomerByCompany(onboarding.tenantId, onboarding.companyId)
      : undefined;

    const completionMissing = requireCompleted ? requiredCompletedFields(onboarding) : [];
    const emailMissing = requireEmailSent ? requiredEmailFields(onboarding) : [];
    const ok = missing.length === 0
      && completionMissing.length === 0
      && emailMissing.length === 0
      && Boolean(customer)
      && Boolean(subscription)
      && Boolean(onboarding.setupTokenHash)
      && !looksLikeRawToken(onboarding.setupTokenHash);

    console.log(JSON.stringify({
      ok,
      checkoutSessionId: maskCheckoutSessionId(checkoutSessionId),
      onboarding: {
        status: onboarding.status,
        emailStatus: onboarding.emailStatus ?? 'unknown',
        ownerEmail: maskEmail(onboarding.ownerEmail),
        planCode: onboarding.planCode,
        interval: onboarding.interval,
        tenant: present(onboarding.tenantId),
        company: present(onboarding.companyId),
        user: present(onboarding.userId),
        workspace: present(onboarding.workspaceId),
        setupTokenHashOnly: Boolean(onboarding.setupTokenHash) && !looksLikeRawToken(onboarding.setupTokenHash),
        setupTokenConsumed: Boolean(onboarding.setupTokenConsumedAt),
        requireCompleted,
        requireEmailSent,
      },
      billing: {
        customer: present(customer?.id),
        subscription: present(subscription?.id),
        subscriptionStatus: subscription?.status ?? 'missing',
        stripeCustomer: present(onboarding.stripeCustomerId),
        stripeSubscription: present(onboarding.stripeSubscriptionId),
      },
      missing,
      completionMissing,
      emailMissing,
    }, null, 2));

    if (!ok) {
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(JSON.stringify({
    ok: false,
    code: errorCode(error),
    message: 'Billing provisioning verification failed.',
  }, null, 2));
  process.exitCode = 1;
} finally {
  await database.shutdown();
}

function readCheckoutSessionId(): string {
  const flagIndex = process.argv.indexOf('--checkout-session-id');
  const fromFlag = flagIndex >= 0 ? process.argv[flagIndex + 1] : undefined;
  const value = fromFlag ?? process.env.CHECKOUT_SESSION_ID ?? '';
  const trimmed = value.trim();
  if (!trimmed) {
    console.error(JSON.stringify({
      ok: false,
      code: 'CHECKOUT_SESSION_ID_REQUIRED',
      message: 'Set CHECKOUT_SESSION_ID or pass --checkout-session-id.',
    }, null, 2));
    process.exit(1);
  }
  return trimmed;
}

function shouldRequireCompleted(): boolean {
  return process.argv.includes('--require-completed')
    || process.env.REQUIRE_ONBOARDING_COMPLETED === 'true';
}

function shouldRequireEmailSent(): boolean {
  return process.argv.includes('--require-email-sent')
    || process.env.REQUIRE_ONBOARDING_EMAIL_SENT === 'true';
}

function requiredProvisioningFields(record: BillingOnboardingRecord): string[] {
  const required: Array<keyof BillingOnboardingRecord> = [
    'tenantId',
    'companyId',
    'userId',
    'workspaceId',
    'setupTokenHash',
  ];

  return required.filter((field) => !record[field]);
}

function requiredCompletedFields(record: BillingOnboardingRecord): string[] {
  const missing: string[] = [];
  if (record.status !== 'completed') {
    missing.push('status=completed');
  }
  if (!record.setupTokenConsumedAt) {
    missing.push('setupTokenConsumedAt');
  }
  return missing;
}

function requiredEmailFields(record: BillingOnboardingRecord): string[] {
  if (record.emailStatus === 'sent') {
    return [];
  }
  return ['emailStatus=sent'];
}

function maskCheckoutSessionId(value: string): string {
  if (value.length <= 10) {
    return '***';
  }
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function maskEmail(value: string): string {
  const [name, domain] = value.split('@');
  if (!name || !domain) {
    return '***';
  }
  return `${name.slice(0, 2)}***@${domain}`;
}

function present(value: unknown): boolean {
  return typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
}

function looksLikeRawToken(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  return !/^[a-f0-9]{64}$/u.test(value);
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String(error.code);
  }
  return 'BILLING_PROVISIONING_VERIFY_FAILED';
}
