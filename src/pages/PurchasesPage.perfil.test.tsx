import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

/**
 * F1-FIX9 — Compras para quem não vê produtos (Contador, Financeiro): a lista de produtos (usada só
 * no formulário) não é pedida. Um 403 dela abria o aviso global "Acesso restrito" por cima da tela.
 */
const calls = vi.hoisted(() => ({ products: [] as boolean[], contacts: [] as boolean[] }));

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
vi.mock("@/services/hooks/useContacts", () => ({
  useContacts: (options: { enabled?: boolean } = {}) => {
    calls.contacts.push(options.enabled !== false);
    return { data: [] };
  },
}));
vi.mock("@/services/hooks/useFinance", () => ({ useCreateFinanceItem: () => ({ mutateAsync: vi.fn() }) }));
vi.mock("@/services/hooks/useProducts", () => ({
  useProducts: (options: { enabled?: boolean } = {}) => {
    calls.products.push(options.enabled !== false);
    return { data: [] };
  },
  useUpdateProduct: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/services/hooks/useInventory", () => ({ useRegisterMovement: () => ({ mutate: vi.fn() }) }));

import { PurchasesPage } from "./PurchasesPage";

describe("Compras respeita o perfil (F1-FIX9)", () => {
  it("sem ver produtos: não pede a lista de produtos e mostra os pedidos", () => {
    render(<MemoryRouter initialEntries={["/dashboard/compras"]}><PurchasesPage /></MemoryRouter>);
    expect(calls.products.some(Boolean)).toBe(false);
    expect(calls.contacts.some(Boolean)).toBe(true);
    expect(screen.getAllByText("Moinho Sul").length).toBeGreaterThan(0);
  });
});
