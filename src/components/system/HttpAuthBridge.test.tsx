import { render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpAuthBridge } from "./HttpAuthBridge";
import { AuthContext, type AuthContextValue } from "@/contexts/auth-context";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { getAccessToken, setAccessTokenProvider, setRefreshHandler, setTenantIdProvider } from "@/lib/http/authBridge";
import { useAuthStore } from "@/stores/authStore";
import type { Tenant } from "@/types/tenant";
import type { User } from "@/types/auth";

const user: User = {
  id: "user-1",
  name: "Admin",
  email: "admin@example.com",
  role: "platform_owner",
  permissions: ["platform.admin", "platform.read"],
};

const tenant: Tenant = {
  company: {
    id: "company-1",
    name: "DZ23",
    slug: "dz23",
    plan: "enterprise",
    branding: { brandName: "DZ23", accent: "#0f766e" },
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  workspace: {
    id: "workspace-1",
    companyId: "company-1",
    name: "DZ23",
    slug: "dz23",
  },
  membership: {
    id: "membership-1",
    userId: "user-1",
    companyId: "company-1",
    workspaceId: "workspace-1",
    role: "owner",
  },
};

function renderBridge(authPatch: Partial<AuthContextValue> = {}) {
  const auth: AuthContextValue = {
    user,
    session: null,
    isAuthenticated: true,
    loading: false,
    signIn: vi.fn(),
    signInWithPasskey: vi.fn(),
    signInWithGoogleCredential: vi.fn(),
    signInWithTotp: vi.fn(),
    signUp: vi.fn(),
    signOut: vi.fn(),
    refreshSession: vi.fn(async () => null),
    listSessions: vi.fn(async () => []),
    renameSession: vi.fn(),
    revokeSession: vi.fn(),
    revokeOtherSessions: vi.fn(),
    setRole: vi.fn(),
    ...authPatch,
  };
  const tenantContext: TenantContextValue = {
    tenant,
    tenants: [tenant],
    switchTenant: vi.fn(),
  };

  return render(
    <AuthContext.Provider value={auth}>
      <TenantContext.Provider value={tenantContext}>
        <HttpAuthBridge />
      </TenantContext.Provider>
    </AuthContext.Provider>,
  );
}

describe("HttpAuthBridge", () => {
  afterEach(() => {
    useAuthStore.getState().clear();
    localStorage.clear();
    setAccessTokenProvider(() => null);
    setTenantIdProvider(() => null);
    setRefreshHandler(null);
  });

  it("does not fabricate mock bearer tokens in API mode", async () => {
    renderBridge();

    await waitFor(async () => {
      await expect(getAccessToken()).resolves.toBeNull();
    });

    expect(useAuthStore.getState().accessToken).toBeNull();
  });

  it("uses a real session token from context when the auth store is empty", async () => {
    renderBridge({
      session: {
        user,
        issuedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-01T01:00:00.000Z",
        accessToken: "real-access-token",
      },
    });

    await waitFor(async () => {
      await expect(getAccessToken()).resolves.toBe("real-access-token");
    });
  });
});
