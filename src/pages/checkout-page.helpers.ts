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
  /** Com teste: documento e código do e-mail. `false`: contratar sem teste. */
  trial: false | { document: string; verificationId: string; code: string };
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
    ...(input.trial
      ? { document: input.trial.document.trim(), trialVerification: { id: input.trial.verificationId, code: input.trial.code.trim() } }
      : { trial: false }),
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

/** O texto do teste indisponível é um só: não diz se foi o e-mail, o CNPJ ou o CPF, nem se já existe cadastro. */
const TRIAL_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  BILLING_TRIAL_NOT_AVAILABLE:
    "O teste grátis não está disponível para estes dados. Você pode contratar agora, sem teste, ou falar com o suporte: contato@dz23.com.br.",
  BILLING_TRIAL_LIMIT_REACHED:
    "Já houve muitos testes grátis deste domínio de e-mail ou desta rede. Você pode contratar agora, sem teste, ou pedir a liberação ao suporte: contato@dz23.com.br.",
  BILLING_TRIAL_CODE_INVALID: "Código incorreto ou vencido. Confira o e-mail ou peça outro código.",
  BILLING_TRIAL_DOCUMENT_INVALID: "Confira o CNPJ ou CPF informado.",
  BILLING_TRIAL_VERIFICATION_REQUIRED: "Para o teste grátis, informe o CNPJ ou CPF e o código que enviamos ao seu e-mail.",
  BILLING_TRIAL_EMAIL_UNAVAILABLE: "Não conseguimos enviar o código agora. Tente de novo em instantes ou contrate sem teste.",
  BILLING_TRIAL_VERIFICATION_UNAVAILABLE: "O teste grátis está indisponível no momento. Tente de novo em instantes ou contrate sem teste.",
};

export function isAlreadyCustomerError(error: unknown): boolean {
  return error instanceof ApiError
    && [error.details?.serverCode, error.details?.code].includes("BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED");
}

export function checkoutErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const trialMessage = TRIAL_ERROR_MESSAGES[String(error.details?.serverCode ?? "")];
    if (trialMessage) return trialMessage;
    // Cada recusa do servidor já vem explicada; só a de quem já tem conta ganha o texto com o caminho para entrar.
    if (isAlreadyCustomerError(error)) {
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
