import type {
  CheckoutSessionInput,
  CheckoutSessionResult,
  PortalSessionInput,
  PortalSessionResult,
  PublicCheckoutSessionInput,
  PublicCheckoutSessionResult,
} from './billing.types.js';
import type { StripeSubscriptionSnapshot } from './stripe-subscription-snapshot.js';

export interface BillingCheckoutGateway {
  createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult>;
  createPublicCheckoutSession(input: PublicCheckoutSessionInput): Promise<PublicCheckoutSessionResult>;
  createPortalSession(input: PortalSessionInput): Promise<PortalSessionResult>;
  /** Opcional: grava tenant/empresa no metadata da assinatura do provedor (D6b). */
  tagSubscriptionScope?(input: { stripeSubscriptionId: string; tenantId: string; companyId: string }): Promise<void>;
  /** Opcional: status, fim do teste e período atual da assinatura no provedor (F0-D6c). */
  retrieveSubscriptionSnapshot?(stripeSubscriptionId: string): Promise<StripeSubscriptionSnapshot>;
}

export class BillingGatewayUnavailableError extends Error {
  readonly code = 'BILLING_GATEWAY_UNAVAILABLE';
  readonly statusCode = 503;

  constructor(message = 'Billing checkout gateway is not configured.') {
    super(message);
    this.name = 'BillingGatewayUnavailableError';
  }
}

export class UnconfiguredBillingCheckoutGateway implements BillingCheckoutGateway {
  async createCheckoutSession(): Promise<never> {
    throw new BillingGatewayUnavailableError();
  }

  async createPublicCheckoutSession(): Promise<never> {
    throw new BillingGatewayUnavailableError();
  }

  async createPortalSession(): Promise<never> {
    throw new BillingGatewayUnavailableError();
  }
}
