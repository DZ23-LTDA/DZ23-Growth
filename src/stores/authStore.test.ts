import { afterEach, describe, expect, it } from "vitest";
import { useAuthStore } from "./authStore";

const baseUser = {
  id: "user-1",
  name: "User One",
  email: "user@example.com",
  role: "admin" as const,
  permissions: ["platform.read" as const],
};

function resetAuthStore() {
  useAuthStore.getState().clear();
}

describe("authStore", () => {
  afterEach(() => {
    resetAuthStore();
  });

  it("does not authenticate a persisted user without an access token", () => {
    useAuthStore.getState().setSession({
      accessToken: null,
      user: baseUser,
      tenant: null,
      companies: [],
      permissions: baseUser.permissions,
      effectiveRole: baseUser.role,
    });

    expect(useAuthStore.getState().isAuthenticated()).toBe(false);
  });

  it("does not authenticate an expired access token", () => {
    useAuthStore.getState().setSession({
      accessToken: "expired-access-token",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      user: baseUser,
      tenant: null,
      companies: [],
      permissions: baseUser.permissions,
      effectiveRole: baseUser.role,
    });

    expect(useAuthStore.getState().isAuthenticated()).toBe(false);
  });

  it("authenticates only when a non-expired access token exists", () => {
    useAuthStore.getState().setSession({
      accessToken: "valid-access-token",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      user: baseUser,
      tenant: null,
      companies: [],
      permissions: baseUser.permissions,
      effectiveRole: baseUser.role,
    });

    expect(useAuthStore.getState().isAuthenticated()).toBe(true);
  });

  it("preserves an explicitly selected company when the session payload is refreshed", () => {
    const companyA = { id: "company-a", name: "A", slug: "a", plan: "free" as const, branding: { brandName: "A", accent: "#000000" }, createdAt: "" };
    const companyB = { id: "company-b", name: "B", slug: "b", plan: "free" as const, branding: { brandName: "B", accent: "#000000" }, createdAt: "" };
    const tenantA = { company: companyA, workspace: { id: "workspace-a", companyId: "company-a", name: "A", slug: "a" }, membership: { id: "membership-a", userId: "user-1", companyId: "company-a", workspaceId: "workspace-a", role: "admin" as const } };
    useAuthStore.getState().setSession({ user: baseUser, tenant: tenantA, companies: [companyA, companyB], memberships: [tenantA.membership, { id: "membership-b", userId: "user-1", companyId: "company-b", workspaceId: "workspace-b", role: "admin" as const }], accessToken: "token", permissions: baseUser.permissions, effectiveRole: baseUser.role });
    useAuthStore.getState().setSelectedCompany("company-b");
    useAuthStore.getState().setSession({ tenant: tenantA, companies: [companyA, companyB] });

    expect(useAuthStore.getState().selectedCompanyId).toBe("company-b");
    expect(useAuthStore.getState().selectedTenantId).toBe("workspace-b");
  });

  it("never persists access or refresh credentials in browser storage", () => {
    useAuthStore.getState().setSession({
      accessToken: "memory-only-access-token",
      sessionId: "session-1",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      user: baseUser,
      tenant: null,
      companies: [],
      permissions: baseUser.permissions,
      effectiveRole: baseUser.role,
    });

    const serialized = localStorage.getItem("dz23.auth") ?? "";
    expect(serialized).not.toContain("memory-only-access-token");
    expect(serialized).not.toContain("refreshToken");
    expect(serialized).toContain("session-1");
  });

  it("updates and clears the mandatory onboarding decision", () => {
    useAuthStore.getState().setOnboardingState({
      onboardingRequired: true,
      nextRoute: "/onboarding",
    });
    expect(useAuthStore.getState()).toMatchObject({
      onboardingRequired: true,
      nextRoute: "/onboarding",
    });

    useAuthStore.getState().setOnboardingState({
      onboardingRequired: false,
      nextRoute: null,
    });
    expect(useAuthStore.getState()).toMatchObject({
      onboardingRequired: false,
      nextRoute: null,
    });
  });

});
