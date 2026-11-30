import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import type {
  ApiKey,
  ApiLog,
  WebhookDelivery,
  WebhookEndpoint,
} from "@/types/developer";

interface State {
  apiKeys: ApiKey[];
  webhooks: WebhookEndpoint[];
  deliveries: WebhookDelivery[];
  logs: ApiLog[];
  // mutators
  upsertApiKey: (k: ApiKey) => void;
  removeApiKey: (id: string) => void;
  upsertWebhook: (w: WebhookEndpoint) => void;
  removeWebhook: (id: string) => void;
  addDelivery: (d: WebhookDelivery) => void;
  addLog: (l: ApiLog) => void;
  clearLogs: () => void;
}

const initial: Pick<State, "apiKeys" | "webhooks" | "deliveries" | "logs"> = {
  apiKeys: [],
  webhooks: [],
  deliveries: [],
  logs: [],
};

export const useDeveloperStore = create<State>()(
  persist(
    (set) => ({
      ...initial,
      upsertApiKey: (k) =>
        set((s) => {
          const exists = s.apiKeys.some((x) => x.id === k.id);
          return { apiKeys: exists ? s.apiKeys.map((x) => (x.id === k.id ? k : x)) : [k, ...s.apiKeys] };
        }),
      removeApiKey: (id) => set((s) => ({ apiKeys: s.apiKeys.filter((x) => x.id !== id) })),
      upsertWebhook: (w) =>
        set((s) => {
          const exists = s.webhooks.some((x) => x.id === w.id);
          return { webhooks: exists ? s.webhooks.map((x) => (x.id === w.id ? w : x)) : [w, ...s.webhooks] };
        }),
      removeWebhook: (id) => set((s) => ({ webhooks: s.webhooks.filter((x) => x.id !== id) })),
      addDelivery: (d) => set((s) => ({ deliveries: [d, ...s.deliveries].slice(0, 500) })),
      addLog: (l) => set((s) => ({ logs: [l, ...s.logs].slice(0, 500) })),
      clearLogs: () => set({ logs: [], deliveries: [] }),
    }),
    {
      name: "sofia.developer",
      storage: tenantStorage,
    },
  ),
);

registerTenantStore(useDeveloperStore);
