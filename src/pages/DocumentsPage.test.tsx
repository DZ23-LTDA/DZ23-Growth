import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { TenantContext } from "@/contexts/tenant-context";
import { DocumentsPage } from "./DocumentsPage";
import type { Tenant } from "@/types/tenant";

// F1-B7: enviar documento só aparece para quem pode criar documentos.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn().mockResolvedValue({
      data: [{
          id: "doc-1",
          createdAt: "2026-07-14T00:00:00.000Z",
          filename: "Contrato Aurora.pdf",
          mimeType: "application/pdf",
          status: "ready",
          sizeBytes: 524_288,
          sha256: "7f83b1657ff1fc53b92dc18148a1d65dfa13514c31f2e3f7d532b2c5a0e1fabc",
        }],
    }),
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

function renderDocumentsPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <TenantContext.Provider value={{ tenant, tenants: [tenant], switchTenant: vi.fn() }}>
        <MemoryRouter>
          <DocumentsPage />
        </MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

describe("DocumentsPage", () => {
  it("exposes secure document upload and download controls in plain language", async () => {
    renderDocumentsPage();

    expect(screen.getByText("Seus documentos estão protegidos")).toBeInTheDocument();
    expect(screen.getByText(/somente pessoas autorizadas desta empresa/i)).toBeInTheDocument();

    expect((await screen.findAllByText("Contrato Aurora.pdf")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("application/pdf").length).toBeGreaterThan(0);
    expect(screen.getAllByText("512 KB").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Abrir" })).toBeEnabled();
    expect(screen.getByLabelText("Escolher documento PDF")).toBeEnabled();
  });

  it("uses an accessible in-app confirmation before deleting a stored document", async () => {
    const user = userEvent.setup();
    renderDocumentsPage();

    await screen.findAllByText("Contrato Aurora.pdf");
    await user.click(screen.getAllByRole("button", { name: "Excluir" })[0]);

    expect(screen.getByRole("heading", { name: "Excluir documento?" })).toBeVisible();
    expect(screen.getByText(/Contrato Aurora\.pdf será removido/i)).toBeVisible();
    expect(api.delete).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Excluir documento" }));
    expect(api.delete).toHaveBeenCalledWith(
      "/api/documents/doc-1/file?companyId=company-test",
      { retry: false, skipGlobalErrorHandler: true },
    );
  });
});
