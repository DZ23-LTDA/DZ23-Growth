import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import { runtime } from "@/config/runtime";
import type {
  AuditEntry,
  CommissionEntry,
  CommissionRule,
  PosOperator,
  Quote,
  ReturnRecord,
  SuspendedSale,
} from "@/types/posAdvanced";

const uid = () => Math.random().toString(36).slice(2, 10);

interface State {
  audit: AuditEntry[];
  suspended: SuspendedSale[];
  quotes: Quote[];
  returns: ReturnRecord[];
  commissionRules: CommissionRule[];
  commissions: CommissionEntry[];
  operators: PosOperator[];
  currentOperator?: string;

  log: (entry: Omit<AuditEntry, "id" | "createdAt">) => void;

  suspend: (s: Omit<SuspendedSale, "id" | "createdAt">) => SuspendedSale;
  resume: (id: string) => SuspendedSale | undefined;
  removeSuspended: (id: string) => void;

  addQuote: (q: Omit<Quote, "id" | "number" | "createdAt" | "status">) => Quote;
  updateQuote: (id: string, patch: Partial<Quote>) => void;
  removeQuote: (id: string) => void;

  addReturn: (r: Omit<ReturnRecord, "id" | "createdAt">) => ReturnRecord;

  addCommissionRule: (r: Omit<CommissionRule, "id">) => void;
  removeCommissionRule: (id: string) => void;
  addCommission: (c: Omit<CommissionEntry, "id" | "createdAt" | "paid">) => void;
  payCommission: (id: string) => void;

  addOperator: (o: Omit<PosOperator, "id">) => void;
  removeOperator: (id: string) => void;
  setCurrentOperator: (name?: string) => void;
}

const getInitialOperators = (): PosOperator[] => {
  if (!import.meta.env.DEV) return [];
  return [{ id: "op_admin", name: "Administrador", pin: "1234", role: "gerente" }];
};

export const usePosAdvancedStore = create<State>()(
  persist(
    (set, get) => ({
      audit: [],
      suspended: [],
      quotes: [],
      returns: [],
      commissionRules: [],
      commissions: [],
      operators: runtime.LOAD_DEV_FIXTURES ? getInitialOperators() : [],
      currentOperator: undefined,

      log: (entry) =>
        set((s) => ({
          audit: [
            { id: uid(), createdAt: new Date().toISOString(), ...entry },
            ...s.audit,
          ].slice(0, 1000),
        })),

      suspend: (s) => {
        const item: SuspendedSale = {
          id: uid(),
          createdAt: new Date().toISOString(),
          ...s,
        };
        set((st) => ({ suspended: [item, ...st.suspended] }));
        return item;
      },
      resume: (id) => {
        const item = get().suspended.find((x) => x.id === id);
        if (item) set((st) => ({ suspended: st.suspended.filter((x) => x.id !== id) }));
        return item;
      },
      removeSuspended: (id) =>
        set((st) => ({ suspended: st.suspended.filter((x) => x.id !== id) })),

      addQuote: (q) => {
        const num = String(get().quotes.length + 1).padStart(4, "0");
        const quote: Quote = {
          id: uid(),
          number: num,
          createdAt: new Date().toISOString(),
          status: "aberto",
          ...q,
        };
        set((st) => ({ quotes: [quote, ...st.quotes] }));
        return quote;
      },
      updateQuote: (id, patch) =>
        set((st) => ({
          quotes: st.quotes.map((q) => (q.id === id ? { ...q, ...patch } : q)),
        })),
      removeQuote: (id) =>
        set((st) => ({ quotes: st.quotes.filter((q) => q.id !== id) })),

      addReturn: (r) => {
        const rec: ReturnRecord = { id: uid(), createdAt: new Date().toISOString(), ...r };
        set((st) => ({ returns: [rec, ...st.returns] }));
        return rec;
      },

      addCommissionRule: (r) =>
        set((st) => ({ commissionRules: [{ id: uid(), ...r }, ...st.commissionRules] })),
      removeCommissionRule: (id) =>
        set((st) => ({ commissionRules: st.commissionRules.filter((r) => r.id !== id) })),
      addCommission: (c) =>
        set((st) => ({
          commissions: [
            { id: uid(), createdAt: new Date().toISOString(), paid: false, ...c },
            ...st.commissions,
          ],
        })),
      payCommission: (id) =>
        set((st) => ({
          commissions: st.commissions.map((c) =>
            c.id === id ? { ...c, paid: true, paidAt: new Date().toISOString() } : c,
          ),
        })),

      addOperator: (o) =>
        set((st) => ({ operators: [...st.operators, { id: uid(), ...o }] })),
      removeOperator: (id) =>
        set((st) => ({ operators: st.operators.filter((o) => o.id !== id) })),
      setCurrentOperator: (name) => set({ currentOperator: name }),
    }),
    { name: "sofia.pos.advanced", storage: tenantStorage, version: 1 },
  ),
);

registerTenantStore(usePosAdvancedStore);
