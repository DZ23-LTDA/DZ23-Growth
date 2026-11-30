import { create } from "zustand";
import { persist } from "zustand/middleware";
import { runtime } from "@/config/runtime";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

export const uid = () => Math.random().toString(36).slice(2, 10);

export interface CrudEntity {
  id: string;
  createdAt: string;
}

export interface CrudState<T extends CrudEntity> {
  items: T[];
  create: (data: Omit<T, "id" | "createdAt">) => T;
  update: (id: string, patch: Partial<T>) => void;
  remove: (id: string) => void;
  get: (id: string) => T | undefined;
}

export function createCrudStore<T extends CrudEntity>(name: string, seed: T[] = []) {
  const initialItems = runtime.LOAD_DEV_FIXTURES ? seed : [];
  const store = create<CrudState<T>>()(
    persist(
      (set, getState) => ({
        items: initialItems,
        create: (data) => {
          const item = { ...(data as object), id: uid(), createdAt: new Date().toISOString() } as T;
          set((s) => ({ items: [item, ...s.items] }));
          return item;
        },
        update: (id, patch) =>
          set((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) })),
        remove: (id) => set((s) => ({ items: s.items.filter((i) => i.id !== id) })),
        get: (id) => getState().items.find((i) => i.id === id),
      }),
      {
        name: `sofia.${name}`,
        storage: tenantStorage,
        version: 2,
        migrate: (persisted) => {
          if (!runtime.USE_REST_API) return persisted as CrudState<T>;
          return {
            ...((persisted as Partial<CrudState<T>>) ?? {}),
            items: [],
          } as CrudState<T>;
        },
      },
    ),
  );
  registerTenantStore(store);
  return store;
}
