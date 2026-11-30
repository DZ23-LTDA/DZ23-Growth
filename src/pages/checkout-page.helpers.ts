import { LEGAL_DOCUMENT_VERSIONS } from "@matrix";
import { ApiError } from "@/lib/http/ApiError";
import { hasConfiguredCheckoutPrice, isAutomaticCheckoutPlan } from "@/features/billing/checkoutEligibility";
import type { BillingPlanDto } from "@/services/billing/billing-api-client";
import type {
  CheckoutPlan,
  CheckoutSessionRequest,
  PublicCheckoutSessionRequest,
} from "@/types/checkout";
import type { BillingCycle, SubscriptionPlanId } from "@/types/subscription";

interface CheckoutUrlInput {
  origin: string;
  planCode: SubscriptionPlanId;
  interval: BillingCycle;
  firstAccess?: boolean;
}

export function buildCheckoutUrls(input: CheckoutUrlInput): {
  successUrl: string;
  cancelUrl: string;
} {
  const origin = input.origin.replace(/\/$/u, "");
  const commonParams = new URLSearchParams({
    plan: input.planCode,
    cycle: input.interval,
  });
  const successParams = new URLSearchParams(commonParams);
  if (input.firstAccess) successParams.set("firstAccess", "1");

  return {
    successUrl: `${origin}/checkout/success?${successParams.toString()}`,
    cancelUrl: `${origin}/checkout/cancel?${commonParams.toString()}`,
  };
}

export function buildAuthenticatedCheckoutRequest(input: {
  tenantId: string;
  companyId: string;
  planCode: SubscriptionPlanId;
  interval: BillingCycle;
  origin: string;
  provider?: "stripe";
}): CheckoutSessionRequest {
  return {
    tenantId: input.tenantId,
    companyId: input.companyId,
    planCode: input.planCode,
    interval: input.interval,
    ...(input.provider ? { provider: input.provider } : {}),
    ...buildCheckoutUrls({
      origin: input.origin,
      planCode: input.planCode,
      interval: input.interval,
    }),
  };
}

export function buildPublicCheckoutRequest(input: {
  ownerName: string;
  ownerEmail: string;
  companyName: string;
  phone: string;
  planCode: CheckoutPlan;
  interval: BillingCycle;
  origin: string;
  /** Momento em que o cliente marcou os dois aceites (ISO 8601). */
  acceptedAt: string;
  provider?: "stripe";
}): PublicCheckoutSessionRequest {
  const phone = input.phone.trim();
  return {
    ownerName: input.ownerName.trim(),
    ownerEmail: input.ownerEmail.trim(),
    companyName: input.companyName.trim(),
    ...(phone ? { phone } : {}),
    planCode: input.planCode,
    interval: input.interval,
    consents: {
      termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
      privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
      acceptedAt: input.acceptedAt,
    },
    ...(input.provider ? { provider: input.provider } : {}),
    ...buildCheckoutUrls({
      origin: input.origin,
      planCode: input.planCode,
      interval: input.interval,
      firstAccess: true,
    }),
  };
}

export function canStartCheckout(
  billingPlans: readonly BillingPlanDto[] | null | undefined,
  planCode: SubscriptionPlanId,
  interval: BillingCycle,
): boolean {
  // D6b: o Starter também passa pela checagem do price do ciclo (o gateway
  // recusa com STRIPE_PRICE_NOT_CONFIGURED quando não há price).
  if (!isAutomaticCheckoutPlan(planCode)) return false;
  return hasConfiguredCheckoutPrice(billingPlans, planCode, interval);
}

export function checkoutErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const backendCode = typeof error.details?.code === "string" ? error.details.code : undefined;
    if (error.httpStatus === 409 || backendCode === "BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED") {
      return "Este e-mail já possui acesso ao DZ23. Entre com sua conta ou use recuperar senha antes de alterar o plano.";
    }
  }

  const raw = error instanceof Error ? error.message : "Erro desconhecido";
  if (raw === "CHECKOUT_UNAVAILABLE") {
    return "Checkout temporariamente indisponível para este plano. Tente novamente em instantes ou escolha outro ciclo.";
  }
  if (raw === "CHECKOUT_INVALID_PLAN") {
    return "Este plano não está disponível para ativação automática.";
  }

  return raw;
}
