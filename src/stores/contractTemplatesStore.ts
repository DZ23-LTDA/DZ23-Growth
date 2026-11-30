import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

interface State {
  favorites: string[];
  recents: string[];
  toggleFavorite: (id: string) => void;
  pushRecent: (id: string) => void;
  clearRecents: () => void;
}

/** Favoritos e recentes da biblioteca de modelos de contrato. */
export const useContractTemplatesStore = create<State>()(
  persist(
    (set) => ({
      favorites: [],
      recents: [],
      toggleFavorite: (id) =>
        set((s) => ({
          favorites: s.favorites.includes(id)
            ? s.favorites.filter((x) => x !== id)
            : [id, ...s.favorites],
        })),
      pushRecent: (id) =>
        set((s) => ({
          recents: [id, ...s.recents.filter((x) => x !== id)].slice(0, 12),
        })),
      clearRecents: () => set({ recents: [] }),
    }),
    { name: "dz23.contract-templates", storage: tenantStorage, version: 1 },
  ),
);

registerTenantStore(useContractTemplatesStore);
