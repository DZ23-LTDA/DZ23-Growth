import { isDatabaseReadOnly } from '../../database/read-only.js';

import type {
  BillingSubscription,
  LicenseStatus,
  LicenseValidationInput,
  LicenseValidationResult,
} from '../billing.types.js';
import type { BillingRepository } from '../repositories/index.js';

export class LicenseService {
  constructor(private readonly repository: BillingRepository) {}

  async validateLicense(input: LicenseValidationInput): Promise<LicenseValidationResult> {
    const now = input.now ?? new Date();
    const subscription = await this.repository.getActiveSubscription(input);

    if (!subscription) {
      const result = denied('suspended', 'BILLING_LICENSE_NOT_FOUND');
      await this.recordValidation(input, result);
      return result;
    }

    const plan = await this.repository.getPlanById(subscription.planId);
    const planCode = plan?.code;
    const periodExpired = subscription.currentPeriodEnd && now > new Date(subscription.currentPeriodEnd);

    let result: LicenseValidationResult;

    if (subscription.status === 'canceled') {
      result = denied('canceled', 'BILLING_LICENSE_CANCELED', subscription, planCode);
    } else if (subscription.status === 'paused') {
      result = denied('suspended', 'BILLING_LICENSE_SUSPENDED', subscription, planCode);
    } else if (subscription.status === 'trialing') {
      // D19 e F0-D6c: o teste só vale com fim conhecido e no prazo. Vencido sem
      // o cancelamento da Stripe chegar não vira plano grátis eterno; sem
      // trialEndsAt não há prazo para conferir, então nega.
      if (!subscription.trialEndsAt) {
        result = denied('suspended', 'BILLING_LICENSE_TRIAL_UNKNOWN', subscription, planCode);
      } else if (now <= new Date(subscription.trialEndsAt)) {
        result = allowed('trialing', 'BILLING_LICENSE_TRIAL_ACTIVE', subscription, planCode);
      } else {
        result = denied('expired', 'BILLING_LICENSE_TRIAL_EXPIRED', subscription, planCode);
      }
    } else if (subscription.status === 'active') {
      // F0-D6c/D6d: 'active' só com período pago conhecido, com ou sem teste.
      // Sem currentPeriodEnd não há prazo para conferir: um cancelamento perdido
      // viraria acesso sem fim. A assinatura real da Stripe sempre traz período.
      if (periodExpired) {
        result = denied('expired', 'BILLING_LICENSE_EXPIRED', subscription, planCode);
      } else if (!subscription.currentPeriodEnd) {
        result = denied('expired', 'BILLING_LICENSE_PERIOD_UNKNOWN', subscription, planCode);
      } else {
        result = allowed('active', 'BILLING_LICENSE_ACTIVE', subscription, planCode);
      }
    } else if (
      (subscription.status === 'past_due' || subscription.status === 'unpaid')
      && subscription.gracePeriodEndsAt
      && now <= new Date(subscription.gracePeriodEndsAt)
    ) {
      result = allowed('grace_period', 'BILLING_LICENSE_GRACE_PERIOD', subscription, planCode);
    } else if (subscription.status === 'past_due' || subscription.status === 'unpaid') {
      result = denied('past_due', 'BILLING_LICENSE_PAST_DUE', subscription, planCode);
    } else if (periodExpired) {
      result = denied('expired', 'BILLING_LICENSE_EXPIRED', subscription, planCode);
    } else {
      result = denied('suspended', 'BILLING_LICENSE_SUSPENDED', subscription, planCode);
    }

    await this.recordValidation(input, result);
    return result;
  }

  /** R-F7-43: licença que vale não grava (seria uma linha por chamada); a recusa grava sempre, menos na consulta de uma IA, que não grava nada (SEG2-2). */
  private async recordValidation(
    input: LicenseValidationInput,
    result: LicenseValidationResult,
  ): Promise<void> {
    if (result.allowed || isDatabaseReadOnly()) return;
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: input.tenantId,
      companyId: input.companyId,
      eventType: 'license_denied',
      status: 'failed',
      reasonCode: result.reasonCode,
      metadata: {
        licenseStatus: result.status,
        ...(result.planCode ? { planCode: result.planCode } : {}),
      },
      createdAt: new Date().toISOString(),
    });
  }
}

function allowed(
  status: LicenseStatus,
  reasonCode: string,
  subscription: BillingSubscription,
  planCode?: LicenseValidationResult['planCode'],
): LicenseValidationResult {
  return {
    allowed: true,
    status,
    reasonCode,
    ...(planCode ? { planCode } : {}),
    ...(subscription.currentPeriodEnd ? { expiresAt: subscription.currentPeriodEnd } : {}),
    ...(subscription.gracePeriodEndsAt ? { gracePeriodEndsAt: subscription.gracePeriodEndsAt } : {}),
  };
}

function denied(
  status: LicenseStatus,
  reasonCode: string,
  subscription?: BillingSubscription,
  planCode?: LicenseValidationResult['planCode'],
): LicenseValidationResult {
  return {
    allowed: false,
    status,
    reasonCode,
    ...(planCode ? { planCode } : {}),
    ...(subscription?.currentPeriodEnd ? { expiresAt: subscription.currentPeriodEnd } : {}),
    ...(subscription?.gracePeriodEndsAt ? { gracePeriodEndsAt: subscription.gracePeriodEndsAt } : {}),
  };
}
