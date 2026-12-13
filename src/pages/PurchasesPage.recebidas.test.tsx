import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { FakeAccessOptions } from "@/test/access";

import { PurchasesPage } from "./PurchasesPage";

/**
 * F4-I4 — atalho em Compras para as notas fiscais recebidas (a nota do fornecedor vira manifestação e conta a pagar).
 * Sem item novo de menu (DEC-63): é só um link na tela que o ramo de comércio e indústria já tem; quem não vê as
 * notas recebidas não vê o atalho.
 */
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/services/hooks", () => ({
  usePurchasesHooks: {
    useList: () => ({ data: [], isLoading: false }),
    useCreate: () => ({ mutate: vi.fn() }),
    useUpdate: () => ({ mutate: vi.fn() }),
    useRemove: () => ({ mutate: vi.fn() }),
  },
}));
vi.mock("@/features/parties/lookups", () => ({ usePartyClients: () => ({ data: [] }) }));
vi.mock("@/features/finance/purchase-payable", () => ({ useCreatePurchasePayable: () => ({ mutateAsync: vi.fn() }), isoDateFromToday: () => "2026-12-09" }));
vi.mock("@/features/catalog/lookups", () => ({ useCatalogProducts: () => ({ data: [] }) }));
vi.mock("@/services/hooks/useInventory", () => ({ useRegisterMovement: () => ({ mutate: vi.fn() }) }));

const renderPage = (access: FakeAccessOptions = {}) => {
  mocks.access.options = access;
  return render(<MemoryRouter initialEntries={["/dashboard/compras"]}><PurchasesPage /></MemoryRouter>);
};

describe("Compras — atalho para as notas fiscais recebidas (F4-I4)", () => {
  it("quem vê as notas recebidas tem o atalho, que abre a aba Recebidas", () => {
    renderPage();
    expect(screen.getByRole("link", { name: "Notas fiscais recebidas" })).toHaveAttribute("href", "/dashboard/fiscal?aba=recebidas");
  });

  it("quem não vê as notas recebidas não vê o atalho", () => {
    renderPage({ deny: ["fiscal_received"] });
    expect(screen.queryByRole("link", { name: "Notas fiscais recebidas" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Compras" })).toBeInTheDocument();
  });
});
