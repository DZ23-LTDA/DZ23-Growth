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
    ownerId: "u-1", isDemo: false, createdAt: "", updatedAt: "", version: "v1", ...partial,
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

  /*
   * F5-D7 (PEND-86): etiqueta de balança EAN-13 começando com "2": "2" + código do produto (5 dígitos) + 1 dígito livre + preço
   * ou peso (5 dígitos) + dígito verificador. O formato padrão é "preço"; a empresa pode usar "peso".
   */
  it("etiqueta de balança 2 00123 01500 X põe o produto 00123 com R$ 15,00", async () => {
    const user = userEvent.setup();
    const balanca = item({ id: "i-queijo", name: "Queijo a granel", sku: "00123", unit: "KG", salePriceCents: 5000 });
    api.get.mockImplementation(async (path: string) => {
      if (path === "/api/catalog/categories") return { data: [] };
      return { data: { items: [item(), balanca], total: 2, page: 1, pageSize: 200 } };
    });
    const onAdd = vi.fn();
    const onScaleLabel = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><PosProductPicker enabled onAdd={onAdd} onScaleLabel={onScaleLabel} /></QueryClientProvider>);
    await screen.findByRole("button", { name: /Queijo a granel/u });
    // 2 00123 0 01500 + dígito verificador (8).
    await user.type(screen.getByPlaceholderText("Código de barras / SKU (Enter)"), "2001230015008{Enter}");
    await waitFor(() => expect(onScaleLabel).toHaveBeenCalledTimes(1));
    const [hit] = onScaleLabel.mock.calls[0]!;
    expect(hit.product).toMatchObject({ id: "i-queijo", name: "Queijo a granel" });
    expect(hit.label).toMatchObject({ productCode: "00123", kind: "preco", valueCents: 1500 });
    expect(onAdd).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("etiqueta de balança com dígito verificador errado não vira etiqueta (segue como código comum)", async () => {
    const user = userEvent.setup();
    catalogServer(3);
    const onScaleLabel = vi.fn();
    const onAdd = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><PosProductPicker enabled onAdd={onAdd} onScaleLabel={onScaleLabel} /></QueryClientProvider>);
    await screen.findByRole("button", { name: /Produto 2/u });
    await user.type(screen.getByPlaceholderText("Código de barras / SKU (Enter)"), "2001230015001{Enter}");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Produto não encontrado"));
    expect(onScaleLabel).not.toHaveBeenCalled();
  });

  /*
   * G-06: a faixa 20–29 do EAN-13 é de uso interno da loja: muita gente cadastra o próprio código "2…". O código inteiro vale
   * primeiro (lista local e servidor); só sem produto com esse código ele é lido como etiqueta de balança.
   */
  function renderWithScale(items: CatalogItem[], byCode: Record<string, CatalogItem> = {}) {
    api.get.mockImplementation(async (path: string, options: { query: Query }) => {
      if (path === "/api/catalog/categories") return { data: [] };
      const code = options.query.code;
      if (code) {
        const found = byCode[code] ? [byCode[code]] : [];
        return { data: { items: found, total: found.length, page: 1, pageSize: 20 } };
      }
      return { data: { items, total: items.length, page: 1, pageSize: 200 } };
    });
    const onAdd = vi.fn();
    const onScaleLabel = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><PosProductPicker enabled onAdd={onAdd} onScaleLabel={onScaleLabel} /></QueryClientProvider>);
    return { onAdd, onScaleLabel };
  }

  it("G-06: produto com código interno começando com 2 (na lista local) entra como unitário, não como etiqueta", async () => {
    const user = userEvent.setup();
    const bolo = item({ id: "i-bolo", name: "Bolo da casa", sku: "BOLO", gtin: "2001230015008" });
    const queijo = item({ id: "i-queijo", name: "Queijo a granel", sku: "00123", unit: "KG", salePriceCents: 5000 });
    const { onAdd, onScaleLabel } = renderWithScale([bolo, queijo]);
    await screen.findByRole("button", { name: /Bolo da casa/u });
    await user.type(screen.getByPlaceholderText("Código de barras / SKU (Enter)"), "2001230015008{Enter}");
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: "i-bolo" })));
    expect(onScaleLabel).not.toHaveBeenCalled();
  });

  it("G-06: código interno 2… fora da lista local é achado no servidor pelo código inteiro antes de virar etiqueta", async () => {
    const user = userEvent.setup();
    const bolo = item({ id: "i-bolo", name: "Bolo da casa", sku: "BOLO", gtin: "2001230015008" });
    const queijo = item({ id: "i-queijo", name: "Queijo a granel", sku: "00123", unit: "KG", salePriceCents: 5000 });
    const { onAdd, onScaleLabel } = renderWithScale([queijo], { "2001230015008": bolo });
    await screen.findByRole("button", { name: /Queijo a granel/u });
    await user.type(screen.getByPlaceholderText("Código de barras / SKU (Enter)"), "2001230015008{Enter}");
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: "i-bolo" })));
    expect(onScaleLabel).not.toHaveBeenCalled();
  });

  it("G-06: etiqueta sem produto em nenhuma das duas buscas: o aviso cita o código inteiro e o código da balança", async () => {
    const user = userEvent.setup();
    const { onAdd, onScaleLabel } = renderWithScale([item()]);
    await screen.findByRole("button", { name: /Pão francês/u });
    await user.type(screen.getByPlaceholderText("Código de barras / SKU (Enter)"), "2001230015008{Enter}");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Nenhum produto com o código 2001230015008 nem com o código de balança 00123."));
    expect(onAdd).not.toHaveBeenCalled();
    expect(onScaleLabel).not.toHaveBeenCalled();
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
