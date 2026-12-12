import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Tenant } from "@/types/tenant";
import type { User } from "@/types/auth";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/hooks/useTenant";
import { useAuthStore } from "@/stores/authStore";
import { useMe } from "./useMe";

const apiGet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  return { ...original, api: { ...original.api, get: apiGet } };
});

vi.mock("@/hooks/useAuth", () => ({ useAuth: vi.fn() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: vi.fn() }));

const user = {
  id: "user-dashboard-loop",
  name: "Usuário de teste",
  email: "dashboard-loop@example.test",
  role: "admin" as const,
  permissions: [] as User["permissions"],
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

describe("useMe — acesso efetivo junto da sessão (F1-C5)", () => {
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
      user: null,
      tenant: null,
      selectedCompanyId: null,
      ready: true,
    });
  });

  afterEach(() => {
    cleanup();
    useAuthStore.getState().clear();
    vi.clearAllMocks();
  });

  it("grava no authStore o acesso que veio no /api/auth/me, preso à empresa da sessão", async () => {
    apiGet.mockResolvedValue({
      data: {
        user: { userId: user.id, name: "Vendedora", status: "active" },
        tenant: { tenantId: "tenant-1" },
        companies: [{ id: tenant.company.id, companyId: tenant.company.id, name: "Empresa de teste", businessBranch: null, role: "sales", profileName: "Vendedor" }],
        activeCompanyId: tenant.company.id,
        access: {
          profileId: "p-vendedor",
          profileName: "Vendedor",
          isOwner: false,
          grants: [{ resource: "customers", actions: ["view"], ownOnly: false }],
          scopes: { bankAccountIds: "all", costCenterIds: "all" },
        },
        memberships: { tenantRole: "member", companyRole: "sales", status: "active", roles: ["sales"] },
        permissions: [],
        effectiveRole: "sales",
        onboardingRequired: false,
        nextRoute: null,
      },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().access?.profileName).toBe("Vendedor"));
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().accessCompanyId).toBe(tenant.company.id);
  });

  // F4-M9 (achado no navegador): o /me valida a sessão com o UserSchema; sem `backendRole` no esquema o zod tirava o papel do
  // servidor do usuário gravado no authStore, e a dona do inquilino deixava de ver "Adicionar empresa" no seletor (canAddCompany).
  it("mantém no authStore o papel do servidor (effectiveRole) que o /api/auth/me devolve", async () => {
    apiGet.mockResolvedValue({
      data: {
        user: { userId: user.id, name: "Dona", status: "active" },
        tenant: { tenantId: "tenant-1" },
        companies: [{ id: tenant.company.id, companyId: tenant.company.id, name: "Empresa de teste", businessBranch: null, role: "tenant_owner", profileName: "Dono" }],
        activeCompanyId: tenant.company.id,
        access: { profileId: "p-dono", profileName: "Dono", isOwner: true, grants: [], scopes: { bankAccountIds: "all", costCenterIds: "all" } },
        memberships: { tenantRole: "tenant_owner", companyRole: "company_owner", status: "active", roles: ["company_owner", "tenant_owner"] },
        permissions: [],
        effectiveRole: "tenant_owner",
        onboardingRequired: false,
        nextRoute: null,
      },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().access?.profileName).toBe("Dono"));
    expect(useAuthStore.getState().user?.backendRole).toBe("tenant_owner");
  });
});
