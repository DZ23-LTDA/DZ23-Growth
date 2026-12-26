/**
 * Contracts frontend do checkout — prontos para integração backend billing.
 *
 * ⚠️ IMPORTANTE
 *  - O frontend NUNCA processa webhooks de pagamento.
 *  - O frontend NUNCA guarda a secret key.
 *  - O frontend NUNCA cria PaymentIntents diretamente.
 *  - O backend expõe POST /api/billing/checkout/session e devolve `checkoutUrl`.
 *  - Eventos de provedor esperados (tratados 100% no backend):
 *      checkout.session.completed
 *      customer.subscription.created
 *      customer.subscription.updated
 *      customer.subscription.deleted
 *      invoice.payment_succeeded
 *      invoice.payment_failed
 */

import type { SubscriptionPlanId, BillingCycle } from "./subscription";

export type CheckoutPlan = SubscriptionPlanId;
export type CheckoutCycle = BillingCycle;

export type PaymentProvider = "stripe" | "manual" | "mock";
export type BillingProvider = PaymentProvider;

export type CheckoutStatus =
  | "idle"
  | "validating"
  | "creating_session"
  | "redirecting"
  | "success"
  | "canceled"
  | "invalid_plan"
  | "invalid_cycle"
  | "billing_unavailable"
  | "error";

export interface CheckoutSessionRequest {
  tenantId: string;
  companyId: string;
  planCode: SubscriptionPlanId;
  interval: BillingCycle;
  successUrl: string;
  cancelUrl: string;
  /** Opcional: e-mail do usuário para pré-preencher no checkout do provedor. */
  customerEmail?: string;
  /** Metadados livres que o backend anexa à sessão de checkout. */
  metadata?: Record<string, string>;
  provider?: Extract<PaymentProvider, "stripe">;
}

export interface PublicCheckoutSessionRequest {
  ownerEmail: string;
  ownerName: string;
  companyName: string;
  phone?: string;
  planCode: CheckoutPlan;
  interval: BillingCycle;
  successUrl: string;
  cancelUrl: string;
  /** Aceite explícito, com as versões em vigor e o momento do aceite (A03). */
  consents: CheckoutConsents;
  provider?: Extract<PaymentProvider, "stripe">;
  /** `false` = contratar já, sem teste grátis (não pede documento nem código). */
  trial?: boolean;
  /** CNPJ ou CPF: um teste grátis por empresa e por pessoa, decidido no servidor. */
  document?: string;
  trialVerification?: { id: string; code: string };
}

export interface TrialVerificationResponse {
  verificationId: string;
  expiresAt: string;
}

export interface CheckoutConsents {
  termsVersion: string;
  privacyVersion: string;
  acceptedAt: string;
}

export interface CheckoutSessionResponse {
  sessionId: string;
  checkoutUrl: string;
  provider: PaymentProvider;
  expiresAt?: string;
}
