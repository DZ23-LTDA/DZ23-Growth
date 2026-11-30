// Histórico de consultas + configuração BYO — persistido por tenant.
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import type { ByoProviderConfig, ByoProviderType, PublicApiHistoryItem } from "@/types/publicApis";

interface State {
  history: PublicApiHistoryItem[];
  byo: Partial<Record<ByoProviderType, ByoProviderConfig>>;
  addHistory: (item: Omit<PublicApiHistoryItem, "id" | "timestamp">) => void;
  clearHistory: () => void;
  removeHistory: (id: string) => void;
  setByo: (cfg: ByoProviderConfig) => void;
  clearByo: (type: ByoProviderType) => void;
}

function maskKey(raw: string): string {
  const s = (raw ?? "").trim();
  if (s.length <= 6) return "•".repeat(s.length);
  return s.slice(0, 3) + "•".repeat(Math.max(4, s.length - 6)) + s.slice(-3);
}

export const usePublicApiHistoryStore = create<State>()(
  persist(
    (set) => ({
      history: [],
      byo: {},
      addHistory: (item) =>
        set((s) => ({
          history: [
            { id: crypto.randomUUID(), timestamp: new Date().toISOString(), ...item },
            ...s.history,
          ].slice(0, 100),
        })),
      clearHistory: () => set({ history: [] }),
      removeHistory: (id) => set((s) => ({ history: s.history.filter((h) => h.id !== id) })),
      setByo: (cfg) =>
        set((s) => ({
          byo: {
            ...s.byo,
            [cfg.type]: {
              ...cfg,
              apiKeyMasked: cfg.apiKeyMasked ? maskKey(cfg.apiKeyMasked) : undefined,
              updatedAt: new Date().toISOString(),
            },
          },
        })),
      clearByo: (type) =>
        set((s) => {
          const next = { ...s.byo };
          delete next[type];
          return { byo: next };
        }),
    }),
    { name: "sofia.public_api_history", storage: tenantStorage },
  ),
);

registerTenantStore(usePublicApiHistoryStore);

export { maskKey };
