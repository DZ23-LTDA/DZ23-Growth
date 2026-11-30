/**
 * Inventory service: stock movements + product meta. Pages MUST NOT import
 * useInventoryStore directly.
 */
import { useInventoryStore, type InventoryMovement, type InventoryMeta, type MovementType } from "@/stores/inventoryStore";
import { runtime } from "@/config/runtime";
import { DataProvider } from "@/services/providers";
import { api } from "@/lib/api";
import { getActiveTenantId } from "@/lib/tenantStorage";
import type { Product } from "@/types/sofia";

const inv = () => useInventoryStore.getState();
const movements = DataProvider.inventory;
const products = DataProvider.products;
type Envelope<T> = { data: T };

function inventoryPath(productId?: string) {
  const params = new URLSearchParams({ companyId: getActiveTenantId() });
  if (productId) params.set("productId", productId);
  return `/api/inventory/movements?${params.toString()}`;
}

function productMeta(product: Product): InventoryMeta {
  return {
    productId: product.id,
    minStock: product.minStock ?? 0,
    cost: product.cost ?? 0,
    supplier: product.supplier,
  };
}

async function applyStock(productId: string, type: "entrada" | "saida" | "ajuste", quantity: number) {
  const p = await products.getById(productId) as Product | undefined;
  if (!p) return;
  let next = p.stock ?? 0;
  if (type === "entrada") next += quantity;
  else if (type === "saida") next = Math.max(0, next - quantity);
  else next = quantity;
  await products.update(p.id, { stock: next });
}

export const inventoryService = {
  ...movements,

  async registerMovement(m: Omit<InventoryMovement, "id" | "createdAt">) {
    if (runtime.USE_REST_API) {
      return (await api.post<Envelope<InventoryMovement>>(
        inventoryPath(),
        {
          productId: m.productId,
          ...(m.businessUnitId ? { businessUnitId: m.businessUnitId } : {}),
          type: m.type,
          quantity: m.quantity,
          ...(m.reason ? { reason: m.reason } : {}),
        },
        { retry: false, idempotencyKey: m.reference ? `inventory:${m.reference}` : `inventory:${crypto.randomUUID()}` },
      )).data;
    }
    await applyStock(m.productId, m.type, m.quantity);
    return movements.create(m);
  },
  async entry(productId: string, quantity: number, meta?: Partial<InventoryMovement>) {
    return inventoryService.registerMovement({ productId, quantity, type: "entrada", ...meta });
  },
  async output(productId: string, quantity: number, meta?: Partial<InventoryMovement>) {
    return inventoryService.registerMovement({ productId, quantity, type: "saida", ...meta });
  },
  async adjust(productId: string, quantity: number, meta?: Partial<InventoryMovement>) {
    return inventoryService.registerMovement({ productId, quantity, type: "ajuste", ...meta });
  },
  async getMeta(): Promise<Record<string, InventoryMeta>> {
    if (runtime.USE_REST_API) {
      const list = await products.list() as Product[];
      return Object.fromEntries(list.map((product) => [product.id, productMeta(product)]));
    }
    return inv().meta;
  },
  async setProductMeta(productId: string, patch: Partial<Omit<InventoryMeta, "productId">>) {
    if (runtime.USE_REST_API) {
      const normalized = {
        ...(patch.minStock !== undefined ? { minStock: Math.max(0, patch.minStock) } : {}),
        ...(patch.cost !== undefined ? { cost: Math.max(0, patch.cost) } : {}),
        ...(patch.supplier !== undefined ? { supplier: patch.supplier.trim() } : {}),
      };
      await products.update(productId, normalized);
      return;
    }
    inv().setMeta(productId, patch);
  },
  async getMovements(productId?: string): Promise<InventoryMovement[]> {
    if (runtime.USE_REST_API) {
      return (await api.get<Envelope<InventoryMovement[]>>(inventoryPath(productId), { retry: false })).data;
    }
    const rows = await movements.list() as InventoryMovement[];
    return productId ? rows.filter((m) => m.productId === productId) : rows;
  },
  async getLowStock() {
    const list = await products.list() as Product[];
    const meta = runtime.USE_REST_API
      ? Object.fromEntries(list.map((product) => [product.id, productMeta(product)]))
      : inv().meta;
    return list
      .map((p) => {
        const min = meta[p.id]?.minStock ?? 0;
        return { product: p, balance: p.stock ?? 0, minStock: min };
      })
      .filter((r) => r.minStock > 0 && r.balance <= r.minStock);
  },
};

export type { InventoryMovement, InventoryMeta, MovementType };
