import { describe, expect, it, vi, beforeEach } from "vitest";

const api = { get: vi.fn(), post: vi.fn() };

vi.mock("@/lib/api", () => ({ api }));
vi.mock("@/lib/tenantStorage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tenantStorage")>()),
  getActiveTenantId: () => "company-1",
}));

const inventoryProvider = {
  list: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  search: vi.fn(),
  paginate: vi.fn(),
  useAll: vi.fn(),
};

vi.mock("@/services/providers", () => ({
  DataProvider: {
    inventory: inventoryProvider,
  },
}));

// F2-I4: o produto vem do catálogo novo (`/api/catalog/items`); o recurso antigo `products` responde 410.
const catalog = vi.hoisted(() => ({ listAllCatalogItems: vi.fn() }));
vi.mock("@/features/catalog/lookups", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/catalog/lookups")>()),
  listAllCatalogItems: catalog.listAllCatalogItems,
}));

const catalogItem = (id: string, costPriceCents?: number) => ({
  id, type: "produto", format: "simples", name: id, sku: id, unit: "UN", salePriceCents: 1000, fiscal: {}, variants: [], kit: null,
  active: true, ownerId: "u", isDemo: false, createdAt: "", updatedAt: "", ...(costPriceCents === undefined ? {} : { costPriceCents }),
});

describe("inventoryService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("persists movements atomically through the inventory REST contract", async () => {
    const { inventoryService } = await import("./inventory.service");
    api.post.mockResolvedValueOnce({ data: { id: "mov-1", productId: "prd-1", type: "saida", quantity: 3 } });

    await inventoryService.output("prd-1", 3, { reason: "Venda PDV", reference: "sale-1" });

    expect(api.post).toHaveBeenCalledWith(
      "/api/inventory/movements?companyId=company-1",
      {
        productId: "prd-1",
        quantity: 3,
        type: "saida",
        reason: "Venda PDV",
      },
      expect.objectContaining({ retry: false, idempotencyKey: "inventory:sale-1" }),
    );
    expect(inventoryProvider.create).not.toHaveBeenCalled();
  });

  it("loads movements from the REST provider before filtering by product", async () => {
    const { inventoryService } = await import("./inventory.service");
    api.get.mockResolvedValueOnce({ data: [
      { id: "a", productId: "prd-1" },
      { id: "b", productId: "prd-2" },
    ] });

    await expect(inventoryService.getMovements("prd-1")).resolves.toEqual([
      { id: "a", productId: "prd-1" },
      { id: "b", productId: "prd-2" },
    ]);
    expect(api.get).toHaveBeenCalledWith(
      "/api/inventory/movements?companyId=company-1&productId=prd-1",
      { retry: false },
    );
  });

  it("F2-I4: custo vem do catálogo novo; estoque mínimo fica 0 até o estoque novo (F5)", async () => {
    const { inventoryService } = await import("./inventory.service");
    catalog.listAllCatalogItems.mockResolvedValueOnce([catalogItem("prd-1", 1250), catalogItem("prd-2")]);

    await expect(inventoryService.getMeta()).resolves.toEqual({
      "prd-1": { productId: "prd-1", minStock: 0, cost: 12.5 },
      "prd-2": { productId: "prd-2", minStock: 0, cost: 0 },
    });
    expect(catalog.listAllCatalogItems).toHaveBeenCalledWith(["produto", "kit"]);
  });

  it("F2-I4: configurar mínimo/fornecedor recusa com a próxima ação (o produto antigo não grava mais)", async () => {
    const { inventoryService, INVENTORY_META_MOVED_MESSAGE } = await import("./inventory.service");
    await expect(inventoryService.setProductMeta("prd-1", { minStock: 3 })).rejects.toThrow(INVENTORY_META_MOVED_MESSAGE);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("F2-I4: sem estoque mínimo no catálogo não há alerta de estoque baixo inventado", async () => {
    const { inventoryService } = await import("./inventory.service");
    await expect(inventoryService.getLowStock()).resolves.toEqual([]);
  });

  it("F2-I4: saldo de cada produto é o `resultingStock` da movimentação mais recente", async () => {
    const { stockBalancesFromMovements } = await import("./inventory.service");
    expect(stockBalancesFromMovements([
      { id: "a", productId: "p1", type: "entrada", quantity: 5, resultingStock: 5, createdAt: "2026-12-01T10:00:00.000Z" },
      { id: "b", productId: "p1", type: "saida", quantity: 2, resultingStock: 3, createdAt: "2026-12-02T10:00:00.000Z" },
      { id: "c", productId: "p2", type: "ajuste", quantity: 7, createdAt: "2026-12-02T10:00:00.000Z" },
    ])).toEqual({ p1: 3 });
  });
});
