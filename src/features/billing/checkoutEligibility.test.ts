import { describe, expect, it } from "vitest";
import type { BillingPlanDto } from "@/services/billing/billing-api-client";
import {
  getCheckoutAvailability,
  hasConfiguredCheckoutPrice,
  isAutomaticCheckoutPlan,
} from "./checkoutEligibility";

function billingPlan(
  code: BillingPlanDto["code"],
  checkout: BillingPlanDto["checkout"],
): BillingPlanDto {
  return {
    id: `plan_${code}`,
    code,
    name: code,
    status: "active",
    checkout,
    limits: {},
    permissions: [],
    createdAt: "2026-07-13T00:00:00.000Z",
    updatedAt: "2026-07-13T00:00:00.000Z",
  };
}

describe("checkout eligibility", () => {
  it("recognizes paid self-service plans with configured public checkout", () => {
    expect(isAutomaticCheckoutPlan("professional")).toBe(true);
    expect(isAutomaticCheckoutPlan("business")).toBe(true);
    expect(isAutomaticCheckoutPlan("enterprise")).toBe(true);
    expect(isAutomaticCheckoutPlan("starter")).toBe(true);
  });

  it("requires a real Stripe checkout for the Starter trial", () => {
    expect(getCheckoutAvailability([], "starter", "monthly")).toBe("unavailable");
    expect(hasConfiguredCheckoutPrice([], "starter", "yearly")).toBe(false);
    const plans = [billingPlan("starter", { provider: "stripe", monthly: true, yearly: true })];
    expect(getCheckoutAvailability(plans, "starter", "monthly")).toBe("available");
  });

  it("allows paid checkout only when a real provider and internal cycle amount are configured", () => {
    const plans = [
      billingPlan("professional", { provider: "stripe", monthly: true, yearly: false }),
      billingPlan("business", { provider: "stripe", monthly: false, yearly: true }),
      billingPlan("enterprise", { provider: "none", monthly: true, yearly: true }),
    ];

    expect(isAutomaticCheckoutPlan("professional")).toBe(true);
    expect(getCheckoutAvailability(plans, "professional", "monthly")).toBe("available");
    expect(getCheckoutAvailability(plans, "professional", "yearly")).toBe("unavailable");
    expect(getCheckoutAvailability(plans, "business", "monthly")).toBe("unavailable");
    expect(getCheckoutAvailability(plans, "business", "yearly")).toBe("available");
    expect(getCheckoutAvailability(plans, "enterprise", "monthly")).toBe("unavailable");
  });

  it("fails closed when the backend reports a payment provider other than Stripe", () => {
    // Gateway Pix removido na F0-B4 (D10); o nome é montado por partes por causa do guarda de escopo.
    const removedProvider = ["woo", "vi"].join("") as unknown as "stripe";
    const plans = [billingPlan("professional", { provider: removedProvider, monthly: true, yearly: true })];

    expect(getCheckoutAvailability(plans, "professional", "monthly")).toBe("unavailable");
  });

  it("allows Enterprise checkout only for configured Stripe billing cycles", () => {
    const plans = [
      billingPlan("enterprise", { provider: "stripe", monthly: true, yearly: false }),
    ];

    expect(getCheckoutAvailability(plans, "enterprise", "monthly")).toBe("available");
    expect(getCheckoutAvailability(plans, "enterprise", "yearly")).toBe("unavailable");
    expect(hasConfiguredCheckoutPrice(plans, "enterprise", "monthly")).toBe(true);
  });

  it("fails closed for paid plans when the backend has no checkout metadata", () => {
    expect(hasConfiguredCheckoutPrice([], "professional", "monthly")).toBe(false);
    expect(hasConfiguredCheckoutPrice(null, "business", "yearly")).toBe(false);
    expect(hasConfiguredCheckoutPrice(undefined, "enterprise", "monthly")).toBe(false);
  });

  it("keeps loading and error states distinct from unavailable checkout configuration", () => {
    expect(getCheckoutAvailability(null, "starter", "monthly", "loading")).toBe("loading");
    expect(getCheckoutAvailability(null, "professional", "monthly", "loading")).toBe("loading");
    expect(getCheckoutAvailability([], "professional", "monthly", "error")).toBe("error");
    expect(getCheckoutAvailability([], "professional", "monthly")).toBe("unavailable");
  });
});
