import type { CheckoutPlan } from "@/types/checkout";
import type { BillingCycle, SubscriptionPlanId } from "@/types/subscription";
import type { BillingPlanDto } from "@/services/billing/billing-api-client";

export type CheckoutAvailability = "available" | "unavailable" | "loading" | "error";

const AUTOMATIC_CHECKOUT_PLANS = new Set<CheckoutPlan>([
  "starter",
  "professional",
  "business",
  "enterprise",
]);

export function isAutomaticCheckoutPlan(planId: SubscriptionPlanId): planId is CheckoutPlan {
  return AUTOMATIC_CHECKOUT_PLANS.has(planId as CheckoutPlan);
}

/** Link do checkout para o plano no ciclo escolhido — vale para todos os planos (D6b). */
export function checkoutHref(planId: SubscriptionPlanId, cycle: BillingCycle): string {
  return `/checkout?plan=${planId}&cycle=${cycle}`;
}

export function hasConfiguredCheckoutPrice(
  billingPlans: readonly BillingPlanDto[] | null | undefined,
  planId: SubscriptionPlanId,
  cycle: BillingCycle,
): boolean {
  return getCheckoutAvailability(billingPlans, planId, cycle) === "available";
}

export function getCheckoutAvailability(
  billingPlans: readonly BillingPlanDto[] | null | undefined,
  planId: SubscriptionPlanId,
  cycle: BillingCycle,
  state: "ready" | "loading" | "error" = "ready",
): CheckoutAvailability {
  if (state === "loading") return "loading";
  if (state === "error") return "error";

  const backendPlan = billingPlans?.find((item) => item.code === planId);
  if (!backendPlan?.checkout) return "unavailable";
  if (backendPlan.checkout.provider !== "stripe") {
    return "unavailable";
  }

  const configured = cycle === "yearly"
    ? backendPlan.checkout.yearly
    : cycle === "sixMonth"
      ? backendPlan.checkout.sixMonth
      : backendPlan.checkout.monthly;
  return configured
    ? "available"
    : "unavailable";
}
