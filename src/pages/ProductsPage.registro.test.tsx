import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ProductsPage } from "./ProductsPage";

// F1-FIX9: `?novo=1` só abre para quem pode criar; aqui, perfil com acesso total.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/services/hooks/useProducts", () => ({
  useProducts: () => ({
    data: [
      { id: "p1", name: "Pão francês", sku: "PAO-1", category: "Padaria", price: 1, stock: 10, active: true, catalogType: "product" },
      { id: "s1", name: "Entrega", sku: "SERV-1", category: "Serviços", price: 5, stock: 0, active: true, catalogType: "service" },
    ],
    isLoading: false,
    isSuccess: true,
    refetch: vi.fn(),
  }),
  useCreateProduct: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteProduct: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/services/hooks/useInventory", () => ({ useLowStock: () => ({ data: [] }) }));
vi.mock("@/components/forms/ProductFormDialog", () => ({
  ProductFormDialog: (props: { open: boolean; product: { name: string } | null; initialCatalogType: string }) =>
    props.open ? (
      <div role="dialog" aria-label={props.product ? `Editar ${props.product.name}` : `Novo ${props.initialCatalogType}`} />
    ) : null,
}));

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ProductsPage />
    </MemoryRouter>,
  );
}

describe("ProductsPage abre o que a paleta pede (F1-G2)", () => {
  it("?registro=<id> abre o cadastro do produto", () => {
    renderAt("/dashboard/produtos?registro=p1");
    expect(screen.getByRole("dialog", { name: "Editar Pão francês" })).toBeInTheDocument();
  });

  it("?registro=<id> de um serviço abre na aba de serviços", () => {
    renderAt("/dashboard/produtos?registro=s1");
    expect(screen.getByRole("dialog", { name: "Editar Entrega" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Serviços/u })).toHaveAttribute("aria-selected", "true");
  });

  it("F1-G3: ?novo=1&tipo=servico abre o formulário de novo serviço na aba de serviços", () => {
    renderAt("/dashboard/produtos?novo=1&tipo=servico");
    expect(screen.getByRole("dialog", { name: "Novo service" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Serviços/u })).toHaveAttribute("aria-selected", "true");
  });

  it("?novo=1 abre o formulário de novo item", () => {
    renderAt("/dashboard/produtos?novo=1");
    expect(screen.getByRole("dialog", { name: "Novo product" })).toBeInTheDocument();
  });
});
