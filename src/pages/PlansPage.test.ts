import { describe, expect, it } from "vitest";
import { hasUsableCurrentLicense } from "@/features/billing/licenseUiState";

describe("PlansPage Starter activation state", () => {
  it("does not treat missing or ended licenses as a current Starter plan", () => {
    expect(hasUsableCurrentLicense("no_license")).toBe(false);
    expect(hasUsableCurrentLicense("canceled")).toBe(false);
    expect(hasUsableCurrentLicense("expired")).toBe(false);
  });

  it("keeps active runtime license states eligible to show the current plan", () => {
    expect(hasUsableCurrentLicense("active")).toBe(true);
    expect(hasUsableCurrentLicense("trialing")).toBe(true);
    expect(hasUsableCurrentLicense("grace_period")).toBe(true);
    expect(hasUsableCurrentLicense("past_due")).toBe(true);
    expect(hasUsableCurrentLicense("suspended")).toBe(true);
  });
});
