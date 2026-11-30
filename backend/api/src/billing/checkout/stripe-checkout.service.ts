import type {
  BillingInterval,
  BillingPlanCode,
  CheckoutSessionInput,
  CheckoutSessionResult,
  PublicCheckoutSessionInput,
  PublicCheckoutSessionResult,
} from '../billing.types.js';
import type { BillingRepository } from '../repositories/index.js';
import type { BillingCheckoutGateway } from '../billing.gateway.js';

export class StripeCheckoutService {
  constructor(
    private readonly repository: BillingRepository,
    private readonly gateway: BillingCheckoutGateway,
  ) {}

  async createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    const plan = await this.requirePlan(input.planCode, input.interval);
    const result = await this.gateway.createCheckoutSession(input);
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: input.tenantId,
      companyId: input.companyId,
      eventType: 'checkout_session_created',
      status: 'recorded',
      metadata: {
        planCode: plan.code,
        interval: input.interval,
        checkoutSessionId: result.checkoutSessionId,
        provider: result.provider,
        ...(result.providerCorrelationId ? { providerCorrelationId: result.providerCorrelationId } : {}),
        checkoutType: 'authenticated',
      },
      createdAt: new Date().toISOString(),
    });
    return result;
  }

  async createPublicCheckoutSession(input: PublicCheckoutSessionInput): Promise<PublicCheckoutSessionResult> {
    const plan = await this.requirePlan(input.planCode, input.interval);
    const result = await this.gateway.createPublicCheckoutSession(input);
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: 'public_checkout',
      eventType: 'public_checkout_session_created',
      status: 'recorded',
      metadata: {
        planCode: plan.code,
        interval: input.interval,
        checkoutSessionId: result.checkoutSessionId,
        provider: result.provider,
        ...(result.providerCorrelationId ? { providerCorrelationId: result.providerCorrelationId } : {}),
        checkoutType: 'tenant_provisioning',
        ownerEmail: input.ownerEmail,
        ownerName: input.ownerName,
        companyName: input.companyName,
        tenantSlug: input.tenantSlug,
        companySlug: input.companySlug,
        termsAcceptedAt: input.termsAcceptedAt,
        termsVersion: input.termsVersion,
        privacyAcceptedAt: input.privacyAcceptedAt,
        privacyVersion: input.privacyVersion,
        ...(input.consentReceivedAt ? { consentReceivedAt: input.consentReceivedAt } : {}),
        ...(input.phone ? { phone: input.phone } : {}),
      },
      createdAt: new Date().toISOString(),
    });
    return result;
  }

  async changePlan(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    return this.createCheckoutSession(input);
  }

  private async requirePlan(code: BillingPlanCode, _interval: BillingInterval) {
    const plan = await this.repository.getPlanByCode(code);

    if (!plan || plan.status !== 'active') {
      throw new BillingCheckoutError('BILLING_PLAN_UNAVAILABLE', 'Billing plan is not available.');
    }

    return plan;
  }
}

export class BillingCheckoutError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'BillingCheckoutError';
  }
}
