import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CatalogItem } from "@/features/catalog/api";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", () => ({ api }));
vi.mock("@/features/catalog/hooks", () => ({ useCatalogCompanyId: () => "empresa-1" }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { PosProductPicker } from "./PosProductPicker";

/*
 * F2-FIX14 item 1: o Caixa lê o catálogo em 5 páginas de 200 (1.000 itens). Com catálogo maior:
 *   - aviso discreto "Mostrando os primeiros N itens — use a busca para achar os demais";
 *   - código de barras/SKU fora da lista local é achado no servidor (busca exata, item ou variação);
 *   - a busca por nome vai ao servidor quando a lista local está incompleta.
 */
function item(partial: Partial<CatalogItem> = {}): CatalogItem {
  return {
    id: "i-1", type: "produto", format: "simples", name: "Pão francês", sku: "PAO", unit: "UN",
    salePriceCents: 110, fiscal: {}, variants: [], kit: null, active: true,
    ownerId: "u-1", isDemo: false, createdAt: "", updatedAt: "", ...partial,
  };
}

const FAR_AWAY = item({
  id: "i-longe", name: "Camiseta Longe", sku: "LONGE", format: "com_variacao",
  variants: [{ id: "v-longe-p", attributes: { tamanho: "P" }, sku: "LONGE-P", gtin: "7891234567802", salePriceCents: 4990, active: true }],
});

type Query = { page?: number; pageSize?: number; code?: string; q?: string };

function catalogServer(total: number) {
  api.get.mockImplementation(async (path: string, options: { query: Query }) => {
    if (path === "/api/catalog/categories") return { data: [] };
    const query = options.query;
    if (query.code) {
      const found = query.code === "7891234567802" ? [FAR_AWAY] : [];
      return { data: { items: found, total: found.length, page: 1, pageSize: 20 } };
    }
    if (query.q) {
      const found = /camiseta/iu.test(query.q) ? [FAR_AWAY] : [];
      return { data: { items: found, total: found.length, page: 1, pageSize: 50 } };
    }
    const page = query.page ?? 1;
    const start = (page - 1) * 200;
    const count = Math.max(0, Math.min(200, total - start));
    return { data: { items: Array.from({ length: count }, (_, index) => item({ id: `i-${start + index}`, name: `Produto ${start + index}`, sku: `P-${start + index}` })), total, page, pageSize: 200 } };
  });
}

function renderPicker() {
  const onAdd = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><PosProductPicker enabled onAdd={onAdd} /></QueryClientProvider>);
  return { onAdd };
}

describe("PosProductPicker (F2-FIX14)", () => {
  beforeEach(() => {
    api.get.mockReset();
    toast.error.mockReset();
  });

  it("catálogo maior que a lista: avisa que mostra só os primeiros 1.000 itens; catálogo pequeno: sem aviso", async () => {
    catalogServer(1500);
    renderPicker();
    expect(await screen.findByText("Mostrando os primeiros 1.000 itens — use a busca para achar os demais.")).toBeInTheDocument();
  });

  it("catálogo pequeno: sem aviso", async () => {
    catalogServer(3);
    renderPicker();
    expect(await screen.findByRole("button", { name: /Produto 2/u })).toBeInTheDocument();
    expect(screen.queryByText(/Mostrando os primeiros/u)).toBeNull();
  });

  it("código de barras fora da lista local: acha a VARIAÇÃO no servidor (busca exata) e põe no carrinho", async () => {
    const user = userEvent.setup();
    catalogServer(1500);
    const { onAdd } = renderPicker();
    await screen.findByText(/Mostrando os primeiros/u);
    const reader = screen.getByPlaceholderText("Código de barras / SKU (Enter)");
    await user.type(reader, "7891234567802{Enter}");
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: "v-longe-p", name: "Camiseta Longe (tamanho: P)", price: 49.9 })));
    expect(api.get.mock.calls.some(([, options]) => (options as { query?: Query } | undefined)?.query?.code === "7891234567802")).toBe(true);
    expect(reader).toHaveValue("");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("código que não existe nem no servidor: \"Produto não encontrado\" e nada vai ao carrinho", async () => {
    const user = userEvent.setup();
    catalogServer(3);
    const { onAdd } = renderPicker();
    await screen.findByRole("button", { name: /Produto 2/u });
    await user.type(screen.getByPlaceholderText("Código de barras / SKU (Enter)"), "0000000{Enter}");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Produto não encontrado"));
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("código que está na lista local: entra sem ir ao servidor", async () => {
    const user = userEvent.setup();
    catalogServer(3);
    const { onAdd } = renderPicker();
    await screen.findByRole("button", { name: /Produto 2/u });
    await user.type(screen.getByPlaceholderText("Código de barras / SKU (Enter)"), "p-1{Enter}");
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: "i-1" })));
    expect(api.get.mock.calls.some(([, options]) => Boolean((options as { query?: Query } | undefined)?.query?.code))).toBe(false);
  });

  it("busca por nome com a lista incompleta: vai ao servidor e mostra o item que não estava carregado", async () => {
    const user = userEvent.setup();
    catalogServer(1500);
    const { onAdd } = renderPicker();
    await screen.findByText(/Mostrando os primeiros/u);
    await user.type(screen.getByPlaceholderText("Buscar por nome ou SKU..."), "camiseta");
    const list = await screen.findByRole("list", { name: "Produtos" });
    const found = await within(list).findByRole("button", { name: /Camiseta Longe \(tamanho: P\)/u });
    await user.click(found);
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: "v-longe-p" }));
    expect(api.get.mock.calls.some(([, options]) => (options as { query?: Query } | undefined)?.query?.q === "camiseta")).toBe(true);
  });
});
