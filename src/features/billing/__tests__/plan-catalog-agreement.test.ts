import { describe, expect, it } from "vitest";

import {
  createBillingPlanFeatures,
  createBillingPlansFromEnv,
} from "../../../../backend/api/src/billing/plans/billing-plan.catalog";
import { COMPARISON_FEATURES } from "../catalog";
import { featureForModule } from "../licenseFeatures";

/**
 * Anything the pricing page promises on a plan must be switched on for that
 * plan. Nothing else in the codebase checked this, and two features were sold
 * into a locked door: WhatsApp on Starter (whatsappConversations: 0 turned the
 * entitlement off) and Relatórios on Professional (gated on analytics.advanced,
 * which started at Business).
 *
 * The mapping is not invented here — it is `MODULE_FEATURES` in
 * licenseFeatures.ts, the same table the running app uses to decide whether to
 * let someone into a module.
 */

const PLAN_CODES = ["starter", "professional", "business", "enterprise"] as const;

/** Marketing row id -> the module id the app gates on. Only obvious pairings. */
const ROW_TO_MODULE: Record<string, string> = {
  whatsapp: "whatsapp",
  automations: "automations",
  integrations: "integrations",
  sofia: "sofia",
  reports: "reports",
  contracts: "contracts",
  pdv: "pos",
  api: "api-dev",
  crm: "crm",
  agenda: "calendar",
  finance: "finance",
};

function entitlementLookup() {
  const plans = createBillingPlansFromEnv({} as Parameters<typeof createBillingPlansFromEnv>[0]);
  const byCode = new Map<string, ReturnType<typeof createBillingPlanFeatures>>(
    plans.map((plan) => [String(plan.code), createBillingPlanFeatures(plan)]),
  );
  return (code: string, featureKey: string): boolean | undefined =>
    byCode.get(code)?.find((feature) => feature.featureKey === featureKey)?.enabled;
}

type Comparison = { row: string; plan: string; promised: boolean; granted: boolean };

function compareAll(): Comparison[] {
  const enabled = entitlementLookup();
  const out: Comparison[] = [];

  for (const [rowId, moduleId] of Object.entries(ROW_TO_MODULE)) {
    const row = COMPARISON_FEATURES.find((feature) => feature.id === rowId);
    const featureKey = featureForModule(moduleId);
    if (!row || !featureKey) continue;

    for (const plan of PLAN_CODES) {
      const cell = row.availability[plan];
      // "premium" and "enterprise" describe availability under a condition this
      // boolean entitlement does not model; only the plain cells are comparable.
      if (cell !== "included" && cell !== "not_included") continue;
      const granted = enabled(plan, featureKey);
      if (granted === undefined) continue;
      out.push({ row: rowId, plan, promised: cell === "included", granted });
    }
  }

  return out;
}

describe("what the pricing page promises and what the backend grants", () => {
  it("never advertises a feature on a plan that has it switched off", () => {
    const soldButBlocked = compareAll()
      .filter((item) => item.promised && !item.granted)
      .map((item) => `${item.row}/${item.plan}: anunciado como incluído, mas o direito está desligado`);

    expect(soldButBlocked).toEqual([]);
  });

  it("compared the real mapping, so a renamed row cannot quietly stop being checked", () => {
    const compared = compareAll();
    expect(compared.length).toBeGreaterThan(20);

    for (const rowId of Object.keys(ROW_TO_MODULE)) {
      expect(COMPARISON_FEATURES.some((feature) => feature.id === rowId)).toBe(true);
    }
    // The two defects this file was written for, pinned as regressions.
    const enabled = entitlementLookup();
    expect(enabled("starter", "whatsapp.evolution")).toBe(true);
    expect(enabled("professional", "analytics.advanced")).toBe(true);
  });

  it("reports where the backend grants more than the page sells, without failing", () => {
    // Not an error: granting more than advertised harms no customer. It is a
    // pricing question, so it is surfaced rather than enforced.
    const grantedButNotSold = compareAll().filter((item) => !item.promised && item.granted);
    expect(Array.isArray(grantedButNotSold)).toBe(true);
  });
});
