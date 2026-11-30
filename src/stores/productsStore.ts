import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Product } from "@/types/sofia";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import { runtime } from "@/config/runtime";

const uid = () => Math.random().toString(36).slice(2, 10);

interface State {
  products: Product[];
  create: (data: Omit<Product, "id">) => Product;
  update: (id: string, patch: Partial<Product>) => void;
  remove: (id: string) => void;
}

const devSeed: Product[] = [
  { id: uid(), name: "Consultoria mensal", category: "Serviço", price: 2500, stock: 0, sku: "SRV-001", active: true },
  { id: uid(), name: "Plano Starter", category: "Assinatura", price: 199, stock: 0, sku: "PRD-014", active: true },
  { id: uid(), name: "Plano Pro", category: "Assinatura", price: 499, stock: 0, sku: "PRD-015", active: true },
  { id: uid(), name: "Setup inicial", category: "Serviço", price: 1200, stock: 0, sku: "PRD-022", active: false },
];

export const useProductsStore = create<State>()(
  persist(
    (set) => ({
      products: runtime.LOAD_DEV_FIXTURES ? devSeed : [],
      create: (data) => {
        const product: Product = { ...data, id: uid() };
        set((s) => ({ products: [product, ...s.products] }));
        return product;
      },
      update: (id, patch) =>
        set((s) => ({ products: s.products.map((p) => (p.id === id ? { ...p, ...patch } : p)) })),
      remove: (id) => set((s) => ({ products: s.products.filter((p) => p.id !== id) })),
    }),
    { name: "sofia.products", storage: tenantStorage },
  ),
);

registerTenantStore(useProductsStore);
