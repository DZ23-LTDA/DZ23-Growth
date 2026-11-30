import { create } from "zustand";
import { persist } from "zustand/middleware";
import { runtime } from "@/config/runtime";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import type {
  WhatsAppConnection,
  WhatsAppProvider,
  WhatsAppTemplate,
  WhatsAppTemplateStatus,
} from "@/types/whatsapp-provider";

const uid = () => Math.random().toString(36).slice(2, 10);

interface State {
  activeConnectionId: string | null;
  connections: WhatsAppConnection[];
  templates: WhatsAppTemplate[];

  setActive: (id: string | null) => void;
  upsertConnection: (conn: Omit<WhatsAppConnection, "id" | "createdAt"> & { id?: string }) => string;
  removeConnection: (id: string) => void;

  addTemplate: (
    tpl: Omit<WhatsAppTemplate, "id" | "updatedAt" | "status"> & { status?: WhatsAppTemplateStatus },
  ) => string;
  setTemplateStatus: (id: string, status: WhatsAppTemplateStatus) => void;
  removeTemplate: (id: string) => void;

  templatesByProvider: (provider: WhatsAppProvider) => WhatsAppTemplate[];
}

const seedTemplates = (): WhatsAppTemplate[] => [
  {
    id: uid(),
    provider: "meta_cloud",
    name: "boas_vindas_pt_br",
    language: "pt_BR",
    category: "UTILITY",
    status: "approved",
    body: "Ola {{1}}! Bem-vindo(a) a {{2}}. Como podemos ajudar?",
    variables: ["nome", "empresa"],
    updatedAt: new Date().toISOString(),
  },
  {
    id: uid(),
    provider: "meta_cloud",
    name: "carrinho_abandonado",
    language: "pt_BR",
    category: "MARKETING",
    status: "pending",
    body: "Oi {{1}}, notamos que voce deixou itens no carrinho. Podemos ajudar?",
    variables: ["nome"],
    updatedAt: new Date().toISOString(),
  },
];

export const useWhatsAppProvidersStore = create<State>()(
  persist(
    (set, get) => ({
      activeConnectionId: null,
      connections: [],
      templates: runtime.USE_REST_API ? [] : seedTemplates(),

      setActive: (id) => {
        if (runtime.USE_REST_API) return;
        set({ activeConnectionId: id });
      },

      upsertConnection: (conn) => {
        if (runtime.USE_REST_API) return conn.id ?? "";
        const id = conn.id ?? uid();
        set((state) => {
          const existing = state.connections.find((connection) => connection.id === id);
          const next: WhatsAppConnection = existing
            ? { ...existing, ...conn, id }
            : { ...conn, id, createdAt: new Date().toISOString() };
          const connections = existing
            ? state.connections.map((connection) => (connection.id === id ? next : connection))
            : [next, ...state.connections];

          return {
            connections,
            activeConnectionId: state.activeConnectionId ?? id,
          };
        });
        return id;
      },

      removeConnection: (id) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({
          connections: state.connections.filter((connection) => connection.id !== id),
          activeConnectionId: state.activeConnectionId === id ? null : state.activeConnectionId,
        }));
      },

      addTemplate: (template) => {
        if (runtime.USE_REST_API) return "";
        const id = uid();
        set((state) => ({
          templates: [
            {
              ...template,
              id,
              status: template.status ?? "pending",
              updatedAt: new Date().toISOString(),
            },
            ...state.templates,
          ],
        }));
        return id;
      },

      setTemplateStatus: (id, status) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({
          templates: state.templates.map((template) =>
            template.id === id ? { ...template, status, updatedAt: new Date().toISOString() } : template,
          ),
        }));
      },

      removeTemplate: (id) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({ templates: state.templates.filter((template) => template.id !== id) }));
      },

      templatesByProvider: (provider) =>
        get().templates.filter((template) => template.provider === provider),
    }),
    {
      name: "dz23.whatsapp.providers",
      storage: tenantStorage,
      version: 2,
      migrate: (state) => {
        const value = state as Partial<State> | undefined;
        if (!runtime.USE_REST_API) return value ?? {};
        return { activeConnectionId: null, connections: [], templates: [] };
      },
      partialize: (state) => runtime.USE_REST_API
        ? {
            activeConnectionId: null,
            connections: [],
            templates: [],
          }
        : {
            activeConnectionId: state.activeConnectionId,
            connections: state.connections.map((connection) => ({
              ...connection,
              metaCloud: connection.metaCloud
                ? {
                    ...connection.metaCloud,
                    verifyToken: undefined,
                  }
                : undefined,
            })),
            templates: state.templates,
          },
    },
  ),
);

registerTenantStore(useWhatsAppProvidersStore);
