import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CatalogItem } from "@/features/catalog/api";

import { ProductsPage } from "./ProductsPage";

// F1-FIX9: `?novo=1` só abre para quem pode criar; aqui, perfil com acesso total.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const mocks = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), categories: vi.fn() }));
vi.mock("@/features/catalog/api", async (original) => ({
  ...(await original<typeof import("@/features/catalog/api")>()),
  listCatalogItems: mocks.list,
  getCatalogItem: mocks.get,
  listCatalogCategories: mocks.categories,
}));

function item(over: Partial<CatalogItem>): CatalogItem {
  return {
    id: "p1", type: "produto", format: "simples", name: "Pão francês", sku: "PAO-1", unit: "UN", salePriceCents: 100,
    fiscal: {}, variants: [], kit: null, active: true, ownerId: "u", isDemo: false, createdAt: "", updatedAt: "", version: "v1", ...over,
  };
}

function renderAt(url: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <ProductsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.list.mockReset().mockResolvedValue({ items: [item({})], total: 1, page: 1, pageSize: 50 });
  mocks.get.mockReset();
  mocks.categories.mockReset().mockResolvedValue([]);
});

describe("ProductsPage abre o que a paleta pede (F1-G2, migrado para o catálogo novo na F2-G2)", () => {
  it("?registro=<id> abre o cadastro do produto (buscado pelo id no catálogo)", async () => {
    mocks.get.mockResolvedValue({ item: item({}), warnings: [] });
    renderAt("/dashboard/produtos?registro=p1");
    expect(await screen.findByRole("dialog", { name: "Editar Pão francês" })).toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledWith("p1");
  });

  it("?registro=<id> de um serviço abre na aba de serviços", async () => {
    mocks.get.mockResolvedValue({ item: item({ id: "s1", type: "servico", name: "Entrega", sku: "SERV-1" }), warnings: [] });
    renderAt("/dashboard/produtos?registro=s1");
    expect(await screen.findByRole("dialog", { name: "Editar Entrega" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Serviços/u, hidden: true })).toHaveAttribute("aria-selected", "true");
  });

  it("F1-G3: ?novo=1&tipo=servico abre o formulário de novo serviço na aba de serviços", async () => {
    renderAt("/dashboard/produtos?novo=1&tipo=servico");
    expect(await screen.findByRole("dialog", { name: "Novo serviço" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Serviços/u, hidden: true })).toHaveAttribute("aria-selected", "true");
  });

  it("?novo=1 abre o formulário de novo item", async () => {
    renderAt("/dashboard/produtos?novo=1");
    expect(await screen.findByRole("dialog", { name: "Novo produto" })).toBeInTheDocument();
  });
});

describe("ProductsPage devolve a importação da nota fiscal recebida (F2-I2)", () => {
  it("mostra 'Importar nota fiscal' no cabeçalho do catálogo", async () => {
    renderAt("/dashboard/produtos");
    expect(await screen.findByRole("button", { name: "Importar nota fiscal" })).toBeInTheDocument();
  });
});
