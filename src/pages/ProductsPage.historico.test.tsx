import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fakeAccess } from "@/test/access";

import { ProductsPage } from "./ProductsPage";

const mocks = vi.hoisted(() => ({
  access: { current: null as null | ReturnType<typeof import("@/test/access").fakeAccess> },
  list: vi.fn(),
  categories: vi.fn(),
}));

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("@/features/catalog/api", async (original) => ({
  ...(await original<typeof import("@/features/catalog/api")>()),
  listCatalogItems: mocks.list,
  listCatalogCategories: mocks.categories,
}));

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/dashboard/produtos"]}>
        <ProductsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.list.mockReset().mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50 });
  mocks.categories.mockReset().mockResolvedValue([]);
});

/*
 * F2-G2: a aba "Histórico" do item saiu desta tela. A rota da trilha
 * (`GET /api/audit/records/:resource/:recordId`) ainda só autoriza recursos de `workspace_records`;
 * o catálogo novo grava a trilha como `catalog_items`. Volta quando o backend autorizar o histórico
 * do catálogo (pendência registrada no relatório da G2).
 */
describe("ProductsPage — cabeçalho por perfil (F1-B7, migrado para o catálogo novo na F2-G2)", () => {
  it("sem permissão de criar, os botões de criar somem do cabeçalho e do vazio", async () => {
    mocks.access.current = fakeAccess({ denyActions: [["products", "create"]] });
    renderPage();
    expect(screen.getByRole("heading", { level: 1, name: "Catálogo" })).toBeInTheDocument();
    expect(await screen.findByText("Nenhum produto cadastrado")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /novo produto/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /cadastrar produto/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /importar/i })).not.toBeInTheDocument();
  });

  it("com permissão, o cabeçalho oferece novo produto e reajuste de preços", async () => {
    mocks.access.current = fakeAccess();
    renderPage();
    expect(await screen.findByRole("button", { name: "Novo produto" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reajustar preços" })).toBeInTheDocument();
  });
});
