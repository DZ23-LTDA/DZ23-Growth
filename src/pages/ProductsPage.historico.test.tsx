import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { fakeAccess } from "@/test/access";

import { ProductsPage } from "./ProductsPage";

const access = vi.hoisted(() => ({ current: null as null | ReturnType<typeof import("@/test/access").fakeAccess> }));

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => access.current }));
vi.mock("@/services/hooks/useProducts", () => ({
  useProducts: () => ({
    data: [{ id: "p1", name: "Pão francês", sku: "PAO-1", category: "Padaria", price: 1, stock: 10, active: true, catalogType: "product" }],
    isLoading: false,
    isSuccess: true,
    isError: false,
    dataUpdatedAt: Date.now(),
    refetch: vi.fn(),
  }),
  useCreateProduct: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteProduct: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/services/hooks/useInventory", () => ({ useLowStock: () => ({ data: [] }) }));
vi.mock("@/components/forms/ProductFormDialog", () => ({ ProductFormDialog: () => null }));
vi.mock("@/components/ds/RecordHistory", () => ({
  RecordHistory: ({ resource, recordId }: { resource: string; recordId: string }) => (
    <p>{`histórico de ${resource}/${recordId}`}</p>
  ),
}));

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/dashboard/produtos"]}>
      <ProductsPage />
    </MemoryRouter>,
  );
}

describe("ProductsPage — painel de detalhe e cabeçalho (F1-B7, pendência da D4)", () => {
  it("Ver detalhes abre o painel do produto com a aba Histórico", async () => {
    access.current = fakeAccess();
    renderPage();
    const table = screen.getByTestId("products-desktop-table");
    await userEvent.click(within(table).getByRole("button", { name: "Ver detalhes de Pão francês" }));
    const painel = await screen.findByRole("dialog", { name: "Pão francês" });
    expect(painel).toHaveTextContent("PAO-1");
    await userEvent.click(within(painel).getByRole("tab", { name: "Histórico" }));
    expect(await screen.findByText("histórico de products/p1")).toBeInTheDocument();
  });

  it("sem permissão de criar, os botões de criar e importar somem do cabeçalho", () => {
    access.current = fakeAccess({ denyActions: [["products", "create"]] });
    renderPage();
    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /novo produto/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /importar csv/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /importar nota fiscal/i })).not.toBeInTheDocument();
  });
});
