import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { TenantContext } from "@/contexts/tenant-context";
import { ContractsPage } from "./ContractsPage";
import type { Tenant } from "@/types/tenant";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn().mockResolvedValue({ data: [] }),
    post: vi.fn().mockResolvedValue({ data: { id: "created" } }),
    patch: vi.fn().mockResolvedValue({ data: { id: "updated" } }),
    delete: vi.fn().mockResolvedValue(undefined),
  },
}));

const tenant: Tenant = {
  company: {
    id: "company-test",
    name: "DZ23 Test",
    slug: "dz23-test",
    plan: "enterprise",
    branding: { brandName: "DZ23", accent: "#2563eb" },
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  workspace: {
    id: "workspace-test",
    companyId: "company-test",
    name: "DZ23 Test Workspace",
    slug: "dz23-test-workspace",
  },
  membership: {
    id: "membership-test",
    userId: "user-test",
    companyId: "company-test",
    workspaceId: "workspace-test",
    role: "owner",
  },
};

function renderContractsPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <TenantContext.Provider
        value={{ tenant, tenants: [tenant], switchTenant: vi.fn() }}
      >
        <MemoryRouter>
          <ContractsPage />
        </MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

describe("ContractsPage", () => {
  it("renders without entering a React update loop", async () => {
    renderContractsPage();

    expect(screen.getByRole("heading", { name: "Contratos" })).toBeInTheDocument();
    expect(await screen.findByText("Nenhum contrato cadastrado")).toBeInTheDocument();
  });
});
