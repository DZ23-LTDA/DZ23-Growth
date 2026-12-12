import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { TenantContext } from "@/contexts/tenant-context";
import { detailRoutes, makeDetail, newDetailFake } from "@/features/fiscal/detail/detail-test-support";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";
import type { Tenant } from "@/types/tenant";

import { FiscalDocumentPage } from "./FiscalDocumentPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const title = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: title }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);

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
            <Route path="/dashboard/fiscal/:id" element={<FiscalDocumentPage />} />
          </Routes>
        </MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

describe("FiscalDocumentPage — rota /dashboard/fiscal/:id (F4-I2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.access.options = {};
    setViewport(1280);
  });

  it("abre a nota do endereço e põe o título da aba", async () => {
    const fake = newDetailFake(makeDetail());
    routeApi(mockedApi, detailRoutes(fake));
    renderPage(`/dashboard/fiscal/${fake.detail.id}`);
    expect(await screen.findByRole("heading", { level: 1, name: /NF-e/u })).toHaveTextContent("NF-e nº 123 · série 1");
    expect(title).toHaveBeenCalledWith("Nota fiscal");
    expect(mockedApi.get.mock.calls.some((call) => call[0] === `/api/fiscal/v2/documents/${fake.detail.id}`)).toBe(true);
  });

  it("id que não existe na empresa cai no estado de nota não encontrada", async () => {
    const fake = newDetailFake(makeDetail());
    routeApi(mockedApi, detailRoutes(fake));
    renderPage("/dashboard/fiscal/00000000-0000-4000-8000-000000000000");
    expect(await screen.findByRole("heading", { name: "Nota fiscal não encontrada" })).toBeInTheDocument();
  });

  it("a rota está no router, atrás da permissão de ver notas fiscais", () => {
    const router = readFileSync("src/app/router.tsx", "utf8");
    expect(router).toMatch(/protectedRoute\("dashboard\/fiscal\/:id", <FiscalDocumentPage \/>, \{ access: \{ resource: "fiscal", action: "view" \} \}\)/u);
    expect(router).toMatch(/lazyNamed\(\(\) => import\("@\/pages\/FiscalDocumentPage"\), "FiscalDocumentPage"\)/u);
  });
});
