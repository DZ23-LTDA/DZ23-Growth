import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** FIX-J2 (J2-D8): quem abre o Caixa sem acesso ao catálogo (perfil Financeiro) não pede `/api/catalog/*`: antes eram dois 403. */
const catalog = vi.hoisted(() => ({ items: vi.fn(), categories: vi.fn() }));
vi.mock("@/features/catalog/api", async (importOriginal) => ({
  ...(await importOriginal<object>()), listCatalogItems: catalog.items, listCatalogCategories: catalog.categories,
}));
let products = false;
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<object>()), useAccess: () => ({ access: null, status: "ready", can: (resource: string) => (resource === "products" ? products : resource === "pos") }),
}));
vi.mock("@/services/hooks/usePosAdvanced", () => ({
  useAuditLog: () => [], useSuspended: () => [], useQuotes: () => [], useReturns: () => [], useCommissions: () => [], useOperators: () => [],
  useCommissionRules: () => [{ id: "r-1", vendor: "Vendedora SINTETICO", percent: 5, scope: "produto", productId: "p-1", active: true }],
  usePosAdvancedActions: () => ({}),
}));
vi.mock("@/services/hooks/usePos", () => ({ usePosSales: () => ({ data: [] }) }));
vi.mock("@/features/pos/PosSalesReportPanel", () => ({ PosSalesReportPanel: () => null }));
vi.mock("./PosReportsShortcut", () => ({ PosReportsShortcut: () => null }));
vi.mock("./PosQuotesPanel", () => ({ PosQuotesPanel: () => null }));

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { Tenant } from "@/types/tenant";

import { PosAdvancedTab } from "./PosAdvancedTab";

const TENANT: TenantContextValue = { tenant: { company: { id: "empresa-1" }, workspace: { id: "ws-1" }, membership: { userId: "u-1" } } as Tenant, tenants: [], switchTenant: async () => undefined };

async function openCommissions() {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TenantContext.Provider value={TENANT}><MemoryRouter><PosAdvancedTab /></MemoryRouter></TenantContext.Provider></QueryClientProvider>);
  await userEvent.setup().click(screen.getByRole("tab", { name: "Comissões" }));
}

describe("J2-D8: catálogo no Caixa só para quem o vê", () => {
  beforeEach(() => {
    catalog.items.mockReset().mockResolvedValue({ items: [], total: 0 });
    catalog.categories.mockReset().mockResolvedValue([]);
  });

  it("sem acesso ao catálogo: nenhum pedido, e a regra por produto não é chamada de item removido", async () => {
    products = false;
    await openCommissions();
    expect(await screen.findByText("Restrito ao seu perfil")).toBeInTheDocument();
    expect(screen.queryByText("Item removido")).not.toBeInTheDocument();
    expect(catalog.items).not.toHaveBeenCalled();
    expect(catalog.categories).not.toHaveBeenCalled();
  });

  it("com acesso: pede o catálogo, e o item que não existe mais continua dito como removido", async () => {
    products = true;
    await openCommissions();
    await waitFor(() => expect(catalog.items).toHaveBeenCalled());
    expect(await screen.findByText("Item removido")).toBeInTheDocument();
  });
});