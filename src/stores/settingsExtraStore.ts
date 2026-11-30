import { create } from "zustand";
import { persist } from "zustand/middleware";
import { runtime } from "@/config/runtime";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import type {
  ApiKey,
  ApiKeyScope,
  UserSession,
  WebhookEndpoint,
  WebhookEvent,
  WebhookStatus,
} from "@/types/settings-extra";

const seedSessions: UserSession[] = [
  {
    id: "sess_current",
    device: "desktop",
    userAgent: "Chrome 128 - macOS",
    ipAddress: "191.32.11.42",
    location: "Brasilia, BR",
    createdAt: new Date(Date.now() - 1000 * 60 * 60 * 3).toISOString(),
    lastActiveAt: new Date().toISOString(),
    current: true,
  },
  {
    id: "sess_mobile",
    device: "mobile",
    userAgent: "Safari - iPhone",
    ipAddress: "177.10.44.201",
    location: "Aguas Lindas, BR",
    createdAt: new Date(Date.now() - 1000 * 60 * 60 * 26).toISOString(),
    lastActiveAt: new Date(Date.now() - 1000 * 60 * 47).toISOString(),
    current: false,
  },
];

const seedApiKeys: ApiKey[] = [
  {
    id: "key_1",
    name: "Integracao ERP",
    prefix: "dz23_live_9f2b",
    scopes: ["read", "write"],
    createdAt: new Date(Date.now() - 1000 * 60 * 60 * 24 * 42).toISOString(),
    lastUsedAt: new Date(Date.now() - 1000 * 60 * 60 * 2).toISOString(),
    revoked: false,
  },
];

const seedWebhooks: WebhookEndpoint[] = [
  {
    id: "wh_1",
    url: "https://hooks.exemplo.com/dz23",
    description: "ERP financeiro",
    events: ["invoice.paid", "invoice.overdue"],
    status: "active",
    secretPrefix: "whsec_a1b2",
    createdAt: new Date(Date.now() - 1000 * 60 * 60 * 24 * 12).toISOString(),
    lastDeliveryAt: new Date(Date.now() - 1000 * 60 * 15).toISOString(),
    failureCount: 0,
  },
];

interface State {
  sessions: UserSession[];
  apiKeys: ApiKey[];
  webhooks: WebhookEndpoint[];
  revokeSession: (id: string) => void;
  revokeAllOtherSessions: () => void;
  createApiKey: (input: { name: string; scopes: ApiKeyScope[] }) => ApiKey;
  revokeApiKey: (id: string) => void;
  createWebhook: (input: { url: string; description?: string; events: WebhookEvent[] }) => WebhookEndpoint;
  updateWebhook: (id: string, patch: Partial<Pick<WebhookEndpoint, "url" | "description" | "events" | "status">>) => void;
  setWebhookStatus: (id: string, status: WebhookStatus) => void;
  removeWebhook: (id: string) => void;
}

function randomId(prefix: string) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function randomPrefix(): string {
  const values = new Uint8Array(4);
  crypto.getRandomValues(values);
  return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");
}

function emptyApiKey(): ApiKey {
  return {
    id: "",
    name: "",
    prefix: "",
    scopes: [],
    createdAt: new Date().toISOString(),
    revoked: true,
  };
}

function emptyWebhook(): WebhookEndpoint {
  return {
    id: "",
    url: "",
    events: [],
    status: "paused",
    secretPrefix: "",
    createdAt: new Date().toISOString(),
    failureCount: 0,
  };
}

export const useSettingsExtraStore = create<State>()(
  persist(
    (set) => ({
      sessions: runtime.USE_REST_API ? [] : seedSessions,
      apiKeys: runtime.USE_REST_API ? [] : seedApiKeys,
      webhooks: runtime.USE_REST_API ? [] : seedWebhooks,

      revokeSession: (id) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({ sessions: state.sessions.filter((session) => session.id !== id || session.current) }));
      },
      revokeAllOtherSessions: () => {
        if (runtime.USE_REST_API) return;
        set((state) => ({ sessions: state.sessions.filter((session) => session.current) }));
      },

      createApiKey: ({ name, scopes }) => {
        if (runtime.USE_REST_API) return emptyApiKey();
        const key: ApiKey = {
          id: randomId("key"),
          name,
          prefix: `dz23_live_${randomPrefix()}`,
          scopes,
          createdAt: new Date().toISOString(),
          revoked: false,
        };
        set((state) => ({ apiKeys: [key, ...state.apiKeys] }));
        return key;
      },
      revokeApiKey: (id) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({
          apiKeys: state.apiKeys.map((key) => (key.id === id ? { ...key, revoked: true } : key)),
        }));
      },

      createWebhook: ({ url, description, events }) => {
        if (runtime.USE_REST_API) return emptyWebhook();
        const webhook: WebhookEndpoint = {
          id: randomId("wh"),
          url,
          description,
          events,
          status: "active",
          secretPrefix: `whsec_${randomPrefix()}`,
          createdAt: new Date().toISOString(),
          failureCount: 0,
        };
        set((state) => ({ webhooks: [webhook, ...state.webhooks] }));
        return webhook;
      },
      updateWebhook: (id, patch) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({
          webhooks: state.webhooks.map((webhook) => (webhook.id === id ? { ...webhook, ...patch } : webhook)),
        }));
      },
      setWebhookStatus: (id, status) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({
          webhooks: state.webhooks.map((webhook) => (webhook.id === id ? { ...webhook, status } : webhook)),
        }));
      },
      removeWebhook: (id) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({ webhooks: state.webhooks.filter((webhook) => webhook.id !== id) }));
      },
    }),
    {
      name: "dz23.settings-extra",
      storage: tenantStorage,
      version: 2,
      migrate: (state) => {
        const value = state as Partial<State> | undefined;
        if (!runtime.USE_REST_API) return value ?? {};
        return { sessions: [], apiKeys: [], webhooks: [] };
      },
      partialize: (state) => runtime.USE_REST_API
        ? { sessions: [], apiKeys: [], webhooks: [] }
        : {
            sessions: state.sessions,
            apiKeys: state.apiKeys,
            webhooks: state.webhooks,
          },
    },
  ),
);

registerTenantStore(useSettingsExtraStore);
