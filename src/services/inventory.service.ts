/**
 * Inventory service: stock movements + product meta. Pages MUST NOT import
 * useInventoryStore directly.
 *
 * F2-I4: o produto vem do catálogo novo (`/api/catalog/items`, B2); o recurso antigo `products`
 * responde 410 depois da I3. O saldo de cada item é o da movimentação mais recente
 * (`resultingStock`, gravado pelo servidor). Estoque mínimo e fornecedor não estão no catálogo:
 * voltam com o estoque novo (F5); até lá a tela não inventa alerta de estoque baixo.
 */
import { useInventoryStore, type InventoryMovement, type InventoryMeta, type MovementType, type NewInventoryMovement } from "@/stores/inventoryStore";
import { runtime } from "@/config/runtime";
import { DataProvider } from "@/services/providers";
import { api } from "@/lib/api";
import { getActiveTenantId } from "@/lib/tenantStorage";
import { catalogItemsToProducts, listAllCatalogItems } from "@/features/catalog/lookups";
import type { Product } from "@/types/sofia";

const inv = () => useInventoryStore.getState();
const movements = DataProvider.inventory;
type Envelope<T> = { data: T };

/** Itens que têm estoque: produtos e kits (serviço não tem saldo). */
export const STOCKED_CATALOG_TYPES = ["produto", "kit"] as const;

export const INVENTORY_META_MOVED_MESSAGE =
  "Estoque mínimo e fornecedor voltam com o novo módulo de estoque. O custo do item é editado no cadastro do produto.";

function inventoryPath(productId?: string) {
  const params = new URLSearchParams({ companyId: getActiveTenantId() });
  if (productId) params.set("productId", productId);
  return `/api/inventory/movements?${params.toString()}`;
}

function productMeta(product: Product): InventoryMeta {
  return {
    productId: product.id,
    minStock: 0,
    cost: product.cost ?? 0,
  };
}

/** Saldo por item: o `resultingStock` da movimentação mais recente de cada um (quem não tem, fica de fora). */
export function stockBalancesFromMovements(rows: readonly InventoryMovement[]): Record<string, number> {
  const latest = new Map<string, InventoryMovement>();
  for (const row of rows) {
    if (typeof row.resultingStock !== "number") continue;
    const current = latest.get(row.productId);
    if (!current || new Date(row.createdAt).getTime() >= new Date(current.createdAt).getTime()) latest.set(row.productId, row);
  }
  return Object.fromEntries([...latest].map(([productId, row]) => [productId, row.resultingStock as number]));
}

async function stockedProducts(): Promise<Product[]> {
  return catalogItemsToProducts(await listAllCatalogItems([...STOCKED_CATALOG_TYPES]));
}

/** FIX-O13B (T-O12-01): o que entrada, saída e ajuste aceitam além do produto, da quantidade e do tipo. */
type MovementMeta = Partial<Omit<NewInventoryMovement, "productId" | "quantity" | "type">>;

export const inventoryService = {
  ...movements,

  /** FIX-O13B (T-O12-01): o cadastro usa o tipo de escrita (quantidade obrigatória), não o de leitura. */
  async registerMovement(m: NewInventoryMovement) {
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
    return movements.create(m);
  },
  async entry(productId: string, quantity: number, meta?: MovementMeta) {
    return inventoryService.registerMovement({ ...meta, productId, quantity, type: "entrada" });
  },
  async output(productId: string, quantity: number, meta?: MovementMeta) {
    return inventoryService.registerMovement({ ...meta, productId, quantity, type: "saida" });
  },
  async adjust(productId: string, quantity: number, meta?: MovementMeta) {
    return inventoryService.registerMovement({ ...meta, productId, quantity, type: "ajuste" });
  },
  async getMeta(): Promise<Record<string, InventoryMeta>> {
    if (runtime.USE_REST_API) {
      const list = await stockedProducts();
      return Object.fromEntries(list.map((product) => [product.id, productMeta(product)]));
    }
    return inv().meta;
  },
  async setProductMeta(productId: string, patch: Partial<Omit<InventoryMeta, "productId">>) {
    if (runtime.USE_REST_API) {
      throw new Error(INVENTORY_META_MOVED_MESSAGE);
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
  async getLowStock(): Promise<Array<{ product: Product; balance: number; minStock: number }>> {
    // Sem estoque mínimo no catálogo (F5), não há alerta a dar: lista vazia em vez de alerta falso.
    return [];
  },
};

export type { InventoryMovement, InventoryMeta, MovementType, NewInventoryMovement };
