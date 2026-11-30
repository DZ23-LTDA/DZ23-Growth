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

const productsProvider = {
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
    products: productsProvider,
  },
}));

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
    expect(productsProvider.update).not.toHaveBeenCalled();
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

  it("reads product metadata from the canonical REST product in API mode", async () => {
    const { inventoryService } = await import("./inventory.service");
    productsProvider.list.mockResolvedValueOnce([
      { id: "prd-1", stock: 4, minStock: 5, cost: 12.5, supplier: "Fornecedor" },
    ]);

    await expect(inventoryService.getMeta()).resolves.toEqual({
      "prd-1": { productId: "prd-1", minStock: 5, cost: 12.5, supplier: "Fornecedor" },
    });
  });

  it("persists product metadata through the canonical REST product", async () => {
    const { inventoryService } = await import("./inventory.service");
    productsProvider.update.mockResolvedValueOnce({ id: "prd-1" });

    await inventoryService.setProductMeta("prd-1", { minStock: 3, cost: 8, supplier: "  ACME  " });

    expect(productsProvider.update).toHaveBeenCalledWith("prd-1", {
      minStock: 3,
      cost: 8,
      supplier: "ACME",
    });
  });

  it("uses the current product stock for low-stock detection", async () => {
    const { inventoryService } = await import("./inventory.service");
    productsProvider.list.mockResolvedValueOnce([
      { id: "low", stock: 2, minStock: 3 },
      { id: "ok", stock: 8, minStock: 3 },
    ]);

    await expect(inventoryService.getLowStock()).resolves.toEqual([
      { product: { id: "low", stock: 2, minStock: 3 }, balance: 2, minStock: 3 },
    ]);
  });
});
