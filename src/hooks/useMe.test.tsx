import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Permission } from "@/types/auth";
import type { Tenant } from "@/types/tenant";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/hooks/useTenant";
import { useAuthStore } from "@/stores/authStore";
import { useMe } from "./useMe";

vi.mock("@/hooks/useAuth", () => ({ useAuth: vi.fn() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: vi.fn() }));

const user = {
  id: "user-dashboard-loop",
  name: "Usuário de teste",
  email: "dashboard-loop@example.test",
  role: "admin" as const,
  permissions: ["dashboard.view"] as Permission[],
  isPlatformAdmin: false,
};

const tenant: Tenant = {
  company: {
    id: "company-dashboard-loop",
    name: "Empresa de teste",
    slug: "empresa-de-teste",
    plan: "free",
    branding: { brandName: "DZ23", accent: "#2563eb" },
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  workspace: {
    id: "workspace-dashboard-loop",
    companyId: "company-dashboard-loop",
    name: "Workspace de teste",
    slug: "workspace-de-teste",
  },
  membership: {
    id: "membership-dashboard-loop",
    userId: user.id,
    companyId: "company-dashboard-loop",
    workspaceId: "workspace-dashboard-loop",
    role: "owner",
  },
};

function Probe() {
  const query = useMe();
  return <output data-testid="me-probe">{query.data?.user.id ?? "loading"}</output>;
}

describe("useMe cached session", () => {
  beforeEach(() => {
    vi.mocked(useAuth).mockReturnValue({ user } as ReturnType<typeof useAuth>);
    vi.mocked(useTenant).mockReturnValue({
      tenant,
      tenants: [tenant],
      switchTenant: async () => undefined,
    } as ReturnType<typeof useTenant>);
    useAuthStore.setState({
      accessToken: "test-access-token",
      expiresAt: "2099-01-01T00:00:00.000Z",
      user,
      tenant,
      companies: [tenant.company],
      memberships: [tenant.membership],
      permissions: user.permissions,
      effectiveRole: "admin",
      onboardingRequired: false,
      nextRoute: null,
      selectedCompanyId: tenant.company.id,
      ready: true,
    });
  });

  afterEach(() => {
    // F0-D9 (A26): desmonta antes de limpar a sessão; limpar com o Probe montado atualiza o
    // componente fora de act (o cleanup do setup.ts só roda depois deste afterEach).
    cleanup();
    useAuthStore.getState().clear();
    vi.clearAllMocks();
  });

  it("does not produce a new external-store snapshot on every render", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("me-probe")).toHaveTextContent(user.id));
  });
});
