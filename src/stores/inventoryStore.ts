import { create } from "zustand";
import { persist } from "zustand/middleware";
import { runtime } from "@/config/runtime";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

export type MovementType = "entrada" | "saida" | "ajuste";

export interface InventoryMovement {
  id: string;
  productId: string;
  businessUnitId?: string;
  type: MovementType;
  quantity: number;
  reason?: string;
  reference?: string;
  /** Saldo do item depois da movimentação (o servidor grava; F2-I4 usa como saldo atual). */
  resultingStock?: number;
  createdAt: string;
}

export interface InventoryMeta {
  productId: string;
  minStock: number;
  cost: number;
  supplier?: string;
}

const uid = () => Math.random().toString(36).slice(2, 10);

interface State {
  movements: InventoryMovement[];
  meta: Record<string, InventoryMeta>;
  register: (m: Omit<InventoryMovement, "id" | "createdAt">) => InventoryMovement;
  setMeta: (productId: string, patch: Partial<Omit<InventoryMeta, "productId">>) => void;
  byProduct: (productId: string) => InventoryMovement[];
}

const inventoryMetaContractError = () =>
  new Error("Metadados de estoque requerem contrato REST oficial em modo API.");

export const useInventoryStore = create<State>()(
  persist(
    (set, get) => ({
      movements: [],
      meta: {},
      register: (m) => {
        const mv: InventoryMovement = { ...m, id: uid(), createdAt: new Date().toISOString() };
        set((s) => ({ movements: [mv, ...s.movements] }));
        return mv;
      },
      setMeta: (productId, patch) =>
        set((s) => {
          if (runtime.USE_REST_API) {
            throw inventoryMetaContractError();
          }
          const existing = s.meta[productId] ?? { productId, minStock: 0, cost: 0 };
          return { meta: { ...s.meta, [productId]: { ...existing, ...patch, productId } } };
        }),
      byProduct: (productId) => get().movements.filter((m) => m.productId === productId),
    }),
    {
      name: "sofia.inventory",
      storage: tenantStorage,
      version: 2,
      migrate: (state) => {
        const value = state as Partial<State> | undefined;
        if (!runtime.USE_REST_API) return value ?? {};
        return { movements: [], meta: {} };
      },
      partialize: (state) =>
        runtime.USE_REST_API
          ? { movements: [], meta: {} }
          : {
              movements: state.movements,
              meta: state.meta,
            },
    },
  ),
);

registerTenantStore(useInventoryStore);
