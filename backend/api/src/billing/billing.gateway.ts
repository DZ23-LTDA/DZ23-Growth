import type {
  CheckoutSessionInput,
  CheckoutSessionResult,
  PortalSessionInput,
  PortalSessionResult,
  PublicCheckoutSessionInput,
  PublicCheckoutSessionResult,
} from './billing.types.js';
import type { StripeSubscriptionSnapshot } from './stripe-subscription-snapshot.js';

export type ResolvedPaymentSubscription = { stripeSubscriptionId: string; invoiceId: string; periodEnd?: string };

/** ended: já encerrada no provedor. Senão, termina no fim do período (endsAt). */
export type ConfirmedCancellation = { ended: boolean; endsAt?: string };

export interface BillingCheckoutGateway {
  createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult>;
  createPublicCheckoutSession(input: PublicCheckoutSessionInput): Promise<PublicCheckoutSessionResult>;
  createPortalSession(input: PortalSessionInput): Promise<PortalSessionResult>;
  /** Opcional: grava tenant/empresa no metadata da assinatura do provedor (D6b). */
  tagSubscriptionScope?(input: { stripeSubscriptionId: string; tenantId: string; companyId: string }): Promise<void>;
  /** Opcional: status, fim do teste e período atual da assinatura no provedor (F0-D6c). */
  retrieveSubscriptionSnapshot?(stripeSubscriptionId: string): Promise<StripeSubscriptionSnapshot>;
  /** Opcional: de qual assinatura e fatura é este pagamento; undefined = não é de assinatura. */
  resolvePaymentSubscription?(payment: { paymentIntentId?: string; chargeId?: string }): Promise<ResolvedPaymentSubscription | undefined>;
  /** Opcional: a assinatura não cobra o próximo ciclo (cancela no fim do período pago; dá para desfazer até lá). Pode repetir. */
  stopSubscriptionRenewal?(stripeSubscriptionId: string): Promise<void>;
  /** Opcional: volta a renovar, só se foi o servidor que parou (stopSubscriptionRenewal). true = desfez. Pode repetir. */
  resumeSubscriptionRenewal?(stripeSubscriptionId: string): Promise<boolean>;
  /** Opcional: cancelamento pedido pelo cliente. Só devolve o que o provedor confirmou; pode repetir. */
  cancelSubscription?(stripeSubscriptionId: string, options: { atPeriodEnd: boolean }): Promise<ConfirmedCancellation>;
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
