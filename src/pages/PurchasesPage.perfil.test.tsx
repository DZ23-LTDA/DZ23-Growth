import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

/**
 * F1-FIX9 — Compras para quem não vê produtos (Contador, Financeiro): a lista de produtos (usada só
 * no formulário) não é pedida. Um 403 dela abria o aviso global "Acesso restrito" por cima da tela.
 */
const calls = vi.hoisted(() => ({ products: [] as boolean[], contacts: [] as boolean[], roles: [] as string[] }));

vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ deny: ["products"] }) };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/services/hooks", () => ({
  usePurchasesHooks: {
    useList: () => ({
      data: [{ id: "c1", number: "PC-7", supplier: "Moinho Sul", productName: "Farinha", quantity: 2, unitCost: 10, status: "Rascunho", createdAt: "" }],
      isLoading: false,
    }),
    useCreate: () => ({ mutate: vi.fn() }),
    useUpdate: () => ({ mutate: vi.fn() }),
    useRemove: () => ({ mutate: vi.fn() }),
  },
}));
// F2-I4: o fornecedor vinculado vem do cadastro de fornecedores (`/api/parties?role=supplier`) e o
// produto do catálogo novo.
vi.mock("@/features/parties/lookups", () => ({
  usePartyClients: (role: string, options: { enabled?: boolean } = {}) => {
    calls.roles.push(role);
    calls.contacts.push(options.enabled !== false);
    return { data: [] };
  },
}));
vi.mock("@/features/finance/purchase-payable", () => ({ useCreatePurchasePayable: () => ({ mutateAsync: vi.fn() }), isoDateFromToday: () => "2026-12-09" }));
vi.mock("@/features/catalog/lookups", () => ({
  useCatalogProducts: (options: { enabled?: boolean } = {}) => {
    calls.products.push(options.enabled !== false);
    return { data: [] };
  },
}));
vi.mock("@/services/hooks/useInventory", () => ({ useRegisterMovement: () => ({ mutate: vi.fn() }) }));

import { PurchasesPage } from "./PurchasesPage";

describe("Compras respeita o perfil (F1-FIX9)", () => {
  it("sem ver produtos: não pede a lista de produtos e mostra os pedidos", () => {
    render(<MemoryRouter initialEntries={["/dashboard/compras"]}><PurchasesPage /></MemoryRouter>);
    expect(calls.products.some(Boolean)).toBe(false);
    expect(calls.contacts.some(Boolean)).toBe(true);
    expect(new Set(calls.roles)).toEqual(new Set(["supplier"]));
    expect(screen.getAllByText("Moinho Sul").length).toBeGreaterThan(0);
  });
});
