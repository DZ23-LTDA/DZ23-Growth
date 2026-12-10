import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { PurchasesPage } from "./PurchasesPage";

// F1-FIX9: `?novo=1` só abre para quem pode criar; aqui, perfil com acesso total.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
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
vi.mock("@/features/parties/lookups", () => ({ usePartyClients: () => ({ data: [] }) }));
vi.mock("@/features/finance/purchase-payable", () => ({ useCreatePurchasePayable: () => ({ mutateAsync: vi.fn() }), isoDateFromToday: () => "2026-12-09" }));
vi.mock("@/features/catalog/lookups", () => ({ useCatalogProducts: () => ({ data: [] }) }));
vi.mock("@/services/hooks/useInventory", () => ({ useRegisterMovement: () => ({ mutate: vi.fn() }) }));
vi.mock("@/components/common/EntityFormDialog", () => ({
  EntityFormDialog: (props: { open: boolean; title: string }) => (props.open ? <div role="dialog" aria-label={props.title} /> : null),
}));

const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><PurchasesPage /></MemoryRouter>);

describe("Compras abre o que a paleta e o menu Novo pedem (F1-G3)", () => {
  it("?novo=1 abre o formulário de novo pedido", () => {
    renderAt("/dashboard/compras?novo=1");
    expect(screen.getByRole("dialog", { name: "Novo pedido" })).toBeInTheDocument();
  });

  it("?registro=<id> abre o pedido achado na busca", () => {
    renderAt("/dashboard/compras?registro=c1");
    expect(screen.getByRole("dialog", { name: "Editar pedido" })).toBeInTheDocument();
  });
});
