import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { ORDER_ID, installFake, newFake, type OsApiMock } from "@/features/service-orders/test-utils";
import { setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";
import type { Tenant } from "@/types/tenant";

import { ServiceOrderPage } from "./ServiceOrderPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const title = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: title }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as OsApiMock;

const TENANT = {
  company: { id: "empresa-a", name: "Empresa A", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;

function renderPage(url: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={{ tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined }}>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/dashboard/ordens-de-servico/:id" element={<ServiceOrderPage />} />
          </Routes>
        </MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

describe("ServiceOrderPage — /dashboard/ordens-de-servico/:id (F5-E5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setViewport(1280);
    mocks.access.options = {};
    installFake(mockedApi, newFake());
  });

  it("abre a OS do endereço e põe o título da aba", async () => {
    renderPage(`/dashboard/ordens-de-servico/${ORDER_ID}`);
    expect(await screen.findByRole("heading", { level: 1, name: "OS-000001" })).toBeInTheDocument();
    expect(title).toHaveBeenCalledWith("Ordem de serviço");
  });
});
