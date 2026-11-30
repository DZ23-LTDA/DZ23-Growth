import Stripe from 'stripe';

import { TRIAL_DAYS } from '../../../shared/src/plan-matrix.js';
import { stripeSubscriptionSnapshot } from './stripe-subscription-snapshot.js';

import type {
  BillingPlan,
  CheckoutSessionInput,
  CheckoutSessionResult,
  PortalSessionInput,
  PortalSessionResult,
  PublicCheckoutSessionInput,
  PublicCheckoutSessionResult,
} from './billing.types.js';
import type { BillingRepository } from './repositories/index.js';
import type { BillingCheckoutGateway } from './billing.gateway.js';
import type { StripeSubscriptionSnapshot } from './stripe-subscription-snapshot.js';

/**
 * Versão da API Stripe fixada no cliente (F0-D6c): a mesma do SDK instalado
 * (stripe@22). O formato lido (período nos itens da assinatura, assinatura da
 * fatura em parent.subscription_details) é o desta versão; trocar o SDK exige
 * conferir o changelog e o teste billing-d6c-trial-invoice.
 */
export const STRIPE_API_VERSION = '2026-06-24.dahlia' as const;

export type StripeNodeBillingGatewayOptions = {
  secretKey: string;
  repository: BillingRepository;
};

export class StripeNodeBillingGateway implements BillingCheckoutGateway {
  private readonly stripe: Stripe;

  constructor(private readonly options: StripeNodeBillingGatewayOptions) {
    this.stripe = new Stripe(options.secretKey, {
      apiVersion: STRIPE_API_VERSION,
      typescript: true,
    });
  }

  async createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    const plan = await this.options.repository.getPlanByCode(input.planCode);
    const price = resolveStripePriceId(plan, input.interval);

    if (!price) {
      throw new StripeNodeGatewayError('STRIPE_PRICE_NOT_CONFIGURED', 'Stripe price is not configured.');
    }

    const customer = await this.options.repository.getCustomerByCompany(input.tenantId, input.companyId);
    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      ...(customer?.stripeCustomerId ? { customer: customer.stripeCustomerId } : {}),
      line_items: [{ price, quantity: 1 }],
      metadata: {
        tenantId: input.tenantId,
        companyId: input.companyId,
        planCode: input.planCode,
        interval: input.interval,
      },
      // Quem já é cliente não ganha outro teste grátis: o teste de 14 dias
      // (D19) vale para a conta nova, criada pelo checkout público.
      subscription_data: {
        metadata: {
          tenantId: input.tenantId,
          companyId: input.companyId,
          planCode: input.planCode,
          interval: input.interval,
        },
      },
    });

    if (!session.url) {
      throw new StripeNodeGatewayError('STRIPE_CHECKOUT_URL_MISSING', 'Stripe checkout URL is missing.');
    }

    return {
      checkoutSessionId: session.id,
      url: session.url,
      provider: 'stripe',
    };
  }

  async createPublicCheckoutSession(input: PublicCheckoutSessionInput): Promise<PublicCheckoutSessionResult> {
    const plan = await this.options.repository.getPlanByCode(input.planCode);
    const price = resolveStripePriceId(plan, input.interval);

    if (!price) {
      throw new StripeNodeGatewayError('STRIPE_PRICE_NOT_CONFIGURED', 'Stripe price is not configured.');
    }

    const metadata = {
      checkoutType: 'tenant_provisioning',
      ownerEmail: input.ownerEmail,
      ownerName: input.ownerName,
      companyName: input.companyName,
      tenantSlug: input.tenantSlug,
      companySlug: input.companySlug,
      planCode: input.planCode,
      interval: input.interval,
      termsAcceptedAt: input.termsAcceptedAt,
      termsVersion: input.termsVersion,
      privacyAcceptedAt: input.privacyAcceptedAt,
      privacyVersion: input.privacyVersion,
      ...(input.consentReceivedAt ? { consentReceivedAt: input.consentReceivedAt } : {}),
      ...(input.phone ? { phone: input.phone } : {}),
    };

    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      customer_email: input.ownerEmail,
      client_reference_id: input.ownerEmail,
      line_items: [{ price, quantity: 1 }],
      metadata,
      // D19: 14 dias grátis em qualquer plano, sem exigir cartão. Sem cartão até
      // o fim do teste, o Stripe cancela a assinatura e o webhook encerra a licença.
      // https://docs.stripe.com/payments/checkout/free-trials#free-trials-without-collecting-a-payment-method
      payment_method_collection: 'if_required',
      subscription_data: {
        trial_period_days: TRIAL_DAYS,
        trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
        metadata,
      },
    });

    if (!session.url) {
      throw new StripeNodeGatewayError('STRIPE_CHECKOUT_URL_MISSING', 'Stripe checkout URL is missing.');
    }

    return {
      checkoutSessionId: session.id,
      url: session.url,
      provider: 'stripe',
    };
  }

  /**
   * D6b: grava tenant e empresa no metadata da assinatura criada pelo checkout
   * público (que nasce antes do tenant). Idempotente: mesma chave, mesmo valor.
   */
  async tagSubscriptionScope(input: { stripeSubscriptionId: string; tenantId: string; companyId: string }): Promise<void> {
    await this.stripe.subscriptions.update(
      input.stripeSubscriptionId,
      { metadata: { tenantId: input.tenantId, companyId: input.companyId } },
      { idempotencyKey: `dz23-subscription-scope:${input.stripeSubscriptionId}:${input.tenantId}:${input.companyId}` },
    );
  }

  /** Status, fim do teste e período atual da assinatura, lidos na Stripe (F0-D6c). */
  async retrieveSubscriptionSnapshot(stripeSubscriptionId: string): Promise<StripeSubscriptionSnapshot> {
    const subscription = await this.stripe.subscriptions.retrieve(stripeSubscriptionId);
    return stripeSubscriptionSnapshot(subscription as unknown as Record<string, unknown>);
  }

  async createPortalSession(input: PortalSessionInput): Promise<PortalSessionResult> {
    const customer = await this.options.repository.getCustomerByCompany(input.tenantId, input.companyId);
    if (!customer?.stripeCustomerId) {
      throw new StripeNodeGatewayError('STRIPE_CUSTOMER_NOT_CONFIGURED', 'Stripe customer is not configured.');
    }

    const session = await this.stripe.billingPortal.sessions.create({
      customer: customer.stripeCustomerId,
      return_url: input.returnUrl,
    });

    return {
      portalSessionId: session.id,
      url: session.url,
    };
  }
}

/**
 * O price ID do Stripe para o plano e o ciclo pedidos, lido de
 * STRIPE_PRICE_<PLANO>_<MONTHLY|SIX_MONTH|YEARLY>. Sem o price do ciclo pedido
 * devolve `undefined` — nunca o de outro ciclo (A02).
 */
export function resolveStripePriceId(
  plan: Pick<BillingPlan, 'stripeMonthlyPriceId' | 'stripeSixMonthPriceId' | 'stripeYearlyPriceId'> | undefined,
  interval: CheckoutSessionInput['interval'],
): string | undefined {
  if (!plan) return undefined;
  if (interval === 'monthly') return plan.stripeMonthlyPriceId;
  if (interval === 'sixMonth') return plan.stripeSixMonthPriceId;
  if (interval === 'yearly') return plan.stripeYearlyPriceId;
  return undefined;
}

export class StripeNodeGatewayError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'StripeNodeGatewayError';
  }
}
