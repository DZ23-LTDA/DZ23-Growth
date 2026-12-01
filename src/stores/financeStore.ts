import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import { runtime } from "@/config/runtime";

export type InvoiceStatus = "rascunho" | "aberta" | "paga" | "vencida" | "cancelada";
export type InvoiceDirection = "receber" | "pagar";
export type InvoiceOrigin = "manual" | "contrato" | "pdv" | "ordem" | "recorrencia" | "compra";

export interface InvoiceEvent {
  at: string;
  kind: "created" | "updated" | "status" | "paid" | "charge" | "task" | "note" | "link";
  message: string;
}

export interface Invoice {
  id: string;
  customer: string;
  description: string;
  amount: number;
  status: InvoiceStatus;
  dueAt: string;
  createdAt: string;
  // Extensões Core-integradas (opcionais para retrocompat)
  direction?: InvoiceDirection;
  clientId?: string;
  contractId?: string;
  dealId?: string;
  category?: string;
  costCenter?: string;
  /** F1-C3: id do centro de custo no catálogo; o servidor aplica o escopo do perfil por ele. */
  costCenterId?: string;
  paidAt?: string;
  origin?: InvoiceOrigin;
  notes?: string;
  events?: InvoiceEvent[];
}

const uid = () => Math.random().toString(36).slice(2, 10);
const now = () => new Date().toISOString();
const evt = (kind: InvoiceEvent["kind"], message: string): InvoiceEvent => ({ at: now(), kind, message });

const DEFAULT_CATEGORIES = [
  "Assinatura",
  "Serviços",
  "Produtos",
  "Consultoria",
  "Impostos",
  "Fornecedores",
  "Folha de pagamento",
  "Infraestrutura",
];

const DEFAULT_COST_CENTERS = ["Comercial", "Operações", "Marketing", "Financeiro", "TI"];

const devSeed: Invoice[] = [
  {
    id: uid(),
    customer: "Aurora Clinics",
    description: "Mensalidade Plano Pro · Junho",
    amount: 499,
    status: "paga",
    dueAt: new Date(Date.now() - 86400000 * 10).toISOString(),
    createdAt: new Date(Date.now() - 86400000 * 25).toISOString(),
    direction: "receber",
    category: "Assinatura",
    costCenter: "Comercial",
    origin: "manual",
    paidAt: new Date(Date.now() - 86400000 * 8).toISOString(),
  },
  {
    id: uid(),
    customer: "Nexo Solar",
    description: "Setup inicial + onboarding",
    amount: 1700,
    status: "aberta",
    dueAt: new Date(Date.now() + 86400000 * 5).toISOString(),
    createdAt: new Date(Date.now() - 86400000 * 3).toISOString(),
    direction: "receber",
    category: "Serviços",
    costCenter: "Operações",
    origin: "manual",
  },
  {
    id: uid(),
    customer: "Vértice Educação",
    description: "Plano Starter · Maio",
    amount: 199,
    status: "vencida",
    dueAt: new Date(Date.now() - 86400000 * 4).toISOString(),
    createdAt: new Date(Date.now() - 86400000 * 30).toISOString(),
    direction: "receber",
    category: "Assinatura",
    costCenter: "Comercial",
    origin: "manual",
  },
  {
    id: uid(),
    customer: "AWS",
    description: "Infraestrutura Cloud · Junho",
    amount: 820,
    status: "aberta",
    dueAt: new Date(Date.now() + 86400000 * 8).toISOString(),
    createdAt: new Date(Date.now() - 86400000 * 2).toISOString(),
    direction: "pagar",
    category: "Infraestrutura",
    costCenter: "TI",
    origin: "manual",
  },
  {
    id: uid(),
    customer: "Google Ads",
    description: "Campanhas Meta/Google · Maio",
    amount: 1250,
    status: "paga",
    dueAt: new Date(Date.now() - 86400000 * 15).toISOString(),
    createdAt: new Date(Date.now() - 86400000 * 20).toISOString(),
    direction: "pagar",
    category: "Marketing",
    costCenter: "Marketing",
    origin: "manual",
    paidAt: new Date(Date.now() - 86400000 * 14).toISOString(),
  },
];

interface State {
  invoices: Invoice[];
  categories: string[];
  costCenters: string[];
  create: (data: Omit<Invoice, "id" | "createdAt">) => Invoice;
  update: (id: string, patch: Partial<Invoice>) => void;
  remove: (id: string) => void;
  setStatus: (id: string, status: InvoiceStatus) => void;
  addEvent: (id: string, event: InvoiceEvent) => void;
  addCategory: (name: string) => void;
  removeCategory: (name: string) => void;
  addCostCenter: (name: string) => void;
  removeCostCenter: (name: string) => void;
}

export const useFinanceStore = create<State>()(
  persist(
    (set) => ({
      invoices: runtime.LOAD_DEV_FIXTURES ? devSeed : [],
      categories: runtime.LOAD_DEV_FIXTURES ? DEFAULT_CATEGORIES : [],
      costCenters: runtime.LOAD_DEV_FIXTURES ? DEFAULT_COST_CENTERS : [],
      create: (data) => {
        const inv: Invoice = {
          direction: "receber",
          origin: "manual",
          ...data,
          id: uid(),
          createdAt: now(),
          events: [...(data.events ?? []), evt("created", "Lançamento criado")],
        };
        set((s) => ({ invoices: [inv, ...s.invoices] }));
        return inv;
      },
      update: (id, patch) =>
        set((s) => ({
          invoices: s.invoices.map((i) =>
            i.id === id
              ? {
                  ...i,
                  ...patch,
                  events: [...(i.events ?? []), evt("updated", "Lançamento atualizado")],
                }
              : i,
          ),
        })),
      remove: (id) => set((s) => ({ invoices: s.invoices.filter((i) => i.id !== id) })),
      setStatus: (id, status) =>
        set((s) => ({
          invoices: s.invoices.map((i) =>
            i.id === id
              ? {
                  ...i,
                  status,
                  paidAt: status === "paga" ? now() : i.paidAt,
                  events: [
                    ...(i.events ?? []),
                    evt(status === "paga" ? "paid" : "status", `Status alterado para ${status}`),
                  ],
                }
              : i,
          ),
        })),
      addEvent: (id, event) =>
        set((s) => ({
          invoices: s.invoices.map((i) =>
            i.id === id ? { ...i, events: [...(i.events ?? []), event] } : i,
          ),
        })),
      addCategory: (name) =>
        set((s) => {
          if (runtime.USE_REST_API) {
            throw new Error("Catálogo financeiro requer contrato REST oficial em modo API.");
          }
          return s.categories.includes(name) ? s : { categories: [...s.categories, name] };
        }),
      removeCategory: (name) =>
        set((s) => {
          if (runtime.USE_REST_API) {
            throw new Error("Catálogo financeiro requer contrato REST oficial em modo API.");
          }
          return { categories: s.categories.filter((c) => c !== name) };
        }),
      addCostCenter: (name) =>
        set((s) => {
          if (runtime.USE_REST_API) {
            throw new Error("Catálogo financeiro requer contrato REST oficial em modo API.");
          }
          return s.costCenters.includes(name) ? s : { costCenters: [...s.costCenters, name] };
        }),
      removeCostCenter: (name) =>
        set((s) => {
          if (runtime.USE_REST_API) {
            throw new Error("Catálogo financeiro requer contrato REST oficial em modo API.");
          }
          return { costCenters: s.costCenters.filter((c) => c !== name) };
        }),
    }),
    {
      name: "sofia_os_finance",
      storage: tenantStorage,
      version: 3,
      migrate: (state) => {
        const value = state as Partial<State> | undefined;
        if (!runtime.USE_REST_API) return value ?? {};
        return { invoices: [], categories: [], costCenters: [] };
      },
      partialize: (state) =>
        runtime.USE_REST_API
          ? { invoices: [], categories: [], costCenters: [] }
          : {
              invoices: state.invoices,
              categories: state.categories,
              costCenters: state.costCenters,
            },
    },
  ),
);

registerTenantStore(useFinanceStore);
