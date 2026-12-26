import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", () => ({ api }));

import type { CatalogItem } from "./api";
import { catalogItemsToProducts, findCatalogProductByCode, listAllCatalogItems, listCatalogItemsForLookup, searchCatalogProducts } from "./lookups";

/** F2-I4: itens do catálogo novo no lugar do recurso antigo `products` (Caixa, Notas, Compras, Estoque…). */
function item(partial: Partial<CatalogItem> = {}): CatalogItem {
  return {
    id: "i-1", type: "produto", format: "simples", name: "Pão francês", sku: "PAO", gtin: "7890000000001", unit: "UN",
    salePriceCents: 110, costPriceCents: 40, categoryId: "c-1", fiscal: { ncm: "19052090", cest: "1700100", origin: 0 }, variants: [], kit: null, active: true,
    ownerId: "u-1", isDemo: false, createdAt: "", updatedAt: "", version: "v1", ...partial,
  };
}

describe("catalogItemsToProducts (F2-I4)", () => {
  it("item simples vira um produto com preço e custo em reais, categoria pelo nome e código de barras", () => {
    expect(catalogItemsToProducts([item()], [{ id: "c-1", name: "Padaria" }])).toEqual([
      expect.objectContaining({ id: "i-1", name: "Pão francês", category: "Padaria", price: 1.1, cost: 0.4, sku: "PAO", active: true, catalogType: "product", retailKind: "simple", skillFields: { ean: "7890000000001", ncm: "19052090", cest: "1700100", origem: "0", unidade: "UN" } }),
    ]);
  });

  it("dados fiscais do catálogo seguem para a emissão (NCM, CEST, origem, unidade); CFOP e CST ficam para a regra fiscal", () => {
    const [product] = catalogItemsToProducts([item()]);
    expect(product.skillFields).not.toHaveProperty("cfop");
    expect(product.skillFields).not.toHaveProperty("csosn");
  });

  it("serviço sai como serviço e sem categoria vira \"Sem categoria\"", () => {
    const [product] = catalogItemsToProducts([item({ type: "servico", categoryId: undefined })]);
    expect(product).toMatchObject({ catalogType: "service", category: "Sem categoria" });
  });

  it("item com variação vira uma linha por variação ativa, com o id da variação (o PDV vende pelo id da variação)", () => {
    const products = catalogItemsToProducts([item({
      format: "com_variacao",
      variants: [
        { id: "v-1", attributes: { cor: "azul" }, sku: "PAO-AZ", salePriceCents: 150, active: true },
        { id: "v-2", attributes: { cor: "verde" }, sku: "PAO-VD", active: true },
        { id: "v-3", attributes: { cor: "roxo" }, sku: "PAO-RX", active: false },
      ],
    })]);
    expect(products.map((p) => [p.id, p.name, p.price, p.sku, p.parentProductId])).toEqual([
      ["v-1", "Pão francês (cor: azul)", 1.5, "PAO-AZ", "i-1"],
      ["v-2", "Pão francês (cor: verde)", 1.1, "PAO-VD", "i-1"],
    ]);
  });
});

describe("listAllCatalogItems (F2-I4)", () => {
  beforeEach(() => {
    api.get.mockReset();
  });

  it("lê /api/catalog/items em páginas de 200 e para na última", async () => {
    api.get.mockResolvedValue({ data: { items: [item()], total: 1, page: 1, pageSize: 200 } });
    await expect(listAllCatalogItems(["produto", "kit"])).resolves.toHaveLength(1);
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.get.mock.calls[0][0]).toBe("/api/catalog/items");
    expect(api.get.mock.calls[0][1].query).toMatchObject({ type: "produto,kit", page: 1, pageSize: 200 });
  });
});

describe("F2-FIX14: lista truncada e busca no servidor", () => {
  beforeEach(() => {
    api.get.mockReset();
  });

  it("mais itens que as 5 páginas: devolve os 1.000 carregados, o total do servidor e truncated", async () => {
    api.get.mockImplementation(async (_path: string, options: { query: { page: number } }) => ({
      data: { items: Array.from({ length: 200 }, (_, index) => item({ id: `i-${options.query.page}-${index}` })), total: 1500, page: options.query.page, pageSize: 200 },
    }));
    const result = await listCatalogItemsForLookup();
    expect(api.get).toHaveBeenCalledTimes(5);
    expect(result).toMatchObject({ total: 1500, truncated: true });
    expect(result.items).toHaveLength(1000);
  });

  it("tudo carregado: truncated falso", async () => {
    api.get.mockResolvedValue({ data: { items: [item()], total: 1, page: 1, pageSize: 200 } });
    await expect(listCatalogItemsForLookup()).resolves.toMatchObject({ total: 1, truncated: false });
  });

  it("código exato no servidor (code=, só ativos): acha a VARIAÇÃO pelo GTIN dela e o item pelo SKU sem caixa", async () => {
    const shirt = item({
      id: "i-9", name: "Camiseta", sku: "CAM", gtin: undefined, format: "com_variacao",
      variants: [
        { id: "v-p", attributes: { tamanho: "P" }, sku: "CAM-P", gtin: "7891234567802", active: true },
        { id: "v-m", attributes: { tamanho: "M" }, sku: "CAM-M", active: true },
      ],
    });
    api.get.mockResolvedValue({ data: { items: [shirt], total: 1, page: 1, pageSize: 20 } });
    await expect(findCatalogProductByCode(" 7891234567802 ")).resolves.toMatchObject({ id: "v-p", name: "Camiseta (tamanho: P)" });
    expect(api.get.mock.calls[0][0]).toBe("/api/catalog/items");
    expect(api.get.mock.calls[0][1].query).toMatchObject({ code: "7891234567802", active: "true" });
    await expect(findCatalogProductByCode("cam-m")).resolves.toMatchObject({ id: "v-m" });
    api.get.mockResolvedValue({ data: { items: [], total: 0, page: 1, pageSize: 20 } });
    await expect(findCatalogProductByCode("000")).resolves.toBeNull();
  });

  it("busca por nome no servidor (q=) devolve produtos prontos para o Caixa", async () => {
    api.get.mockResolvedValue({ data: { items: [item({ id: "i-77", name: "Parafuso 3mm" })], total: 1, page: 1, pageSize: 50 } });
    await expect(searchCatalogProducts("parafuso")).resolves.toEqual([expect.objectContaining({ id: "i-77", name: "Parafuso 3mm" })]);
    expect(api.get.mock.calls[0][1].query).toMatchObject({ q: "parafuso", active: "true" });
  });
});
