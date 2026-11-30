import { describe, expect, it } from "vitest";

import { resolveIntegrationDetailStatus } from "./integration-status";

describe("resolveIntegrationDetailStatus", () => {
  it.each([
    ["connected", "connected"],
    ["pending_verification", "connecting"],
    ["error", "error"],
    [undefined, "not_connected"],
  ] as const)("maps self-service backend state %s to %s", (managedStatus, expected) => {
    expect(resolveIntegrationDetailStatus({
      selfService: true,
      oauthSelfService: false,
      managedStatus,
      legacyStatus: "not_connected",
    })).toBe(expected);
  });

  it.each([
    ["connected", "connected"],
    ["expired", "expired"],
    ["error", "error"],
    [undefined, "not_connected"],
  ] as const)("uses OAuth backend state %s instead of the legacy store", (oauthStatus, expected) => {
    expect(resolveIntegrationDetailStatus({
      selfService: false,
      oauthSelfService: true,
      oauthStatus,
      legacyStatus: "connected",
    })).toBe(expected);
  });

  it("preserves the legacy source only for catalog flows without a backend lifecycle", () => {
    expect(resolveIntegrationDetailStatus({
      selfService: false,
      oauthSelfService: false,
      legacyStatus: "advanced_mode",
    })).toBe("advanced_mode");
  });
});
