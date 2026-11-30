import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

export type PaymentMethod =
  | "dinheiro"
  | "pix"
  | "debito"
  | "credito"
  | "vale"
  | "voucher"
  | "fiado"
  | "crediario"
  | "link";

export interface SaleItem {
  productId: string;
  name: string;
  unitPrice: number;
  quantity: number;
  discount?: number;
}

export interface SalePayment {
  method: PaymentMethod;
  amount: number;
  installments?: number;
}

export type SaleStatus = "concluida" | "cancelada";

export interface Sale {
  id: string;
  registerId: string;
  clientId?: string;
  vendor?: string;
  observations?: string;
  items: SaleItem[];
  discount: number;
  subtotal: number;
  total: number;
  payments: SalePayment[];
  createdAt: string;
  status: SaleStatus;
  cancelReason?: string;
  canceledAt?: string;
  canceledBy?: string;
  synced: boolean;
}

export type CashMovementType = "sangria" | "suprimento";

export interface CashMovement {
  id: string;
  registerId: string;
  type: CashMovementType;
  amount: number;
  reason?: string;
  operator: string;
  createdAt: string;
}

export type RegisterStatus = "aberto" | "fechado" | "divergente";

export interface CashRegister {
  id: string;
  operator: string;
  openedAt: string;
  closedAt?: string;
  initialAmount: number;
  expectedAmount?: number;
  informedAmount?: number;
  difference?: number;
  notes?: string;
  status: RegisterStatus;
}

const uid = () => typeof crypto !== "undefined" && "randomUUID" in crypto
  ? crypto.randomUUID()
  : `pos_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;

interface State {
  register: CashRegister | null;
  sales: Sale[];
  movements: CashMovement[];
  offlineMode: boolean;
  setOfflineMode: (v: boolean) => void;
  open: (operator: string, initial: number) => void;
  close: (payload: { informedAmount: number; notes?: string }) => CashRegister | null;
  reopen: () => void;
  registerMovement: (m: Omit<CashMovement, "id" | "createdAt" | "registerId">) => CashMovement | null;
  recordSale: (
    sale: Omit<Sale, "id" | "registerId" | "createdAt" | "status" | "synced">,
  ) => Sale | null;
  cancelSale: (id: string, reason: string, operator: string) => Sale | null;
  markSynced: (id: string) => void;
}

function computeExpected(initial: number, sales: Sale[], movements: CashMovement[], regId: string) {
  let total = initial;
  for (const s of sales) {
    if (s.registerId !== regId || s.status !== "concluida") continue;
    for (const p of s.payments) {
      if (p.method === "dinheiro") total += p.amount;
    }
  }
  for (const m of movements) {
    if (m.registerId !== regId) continue;
    if (m.type === "suprimento") total += m.amount;
    else if (m.type === "sangria") total -= m.amount;
  }
  return total;
}

export const usePosStore = create<State>()(
  persist(
    (set, get) => ({
      register: null,
      sales: [],
      movements: [],
      offlineMode: false,
      setOfflineMode: (v) => set({ offlineMode: v }),
      open: (operator, initial) =>
        set({
          register: {
            id: uid(),
            operator,
            openedAt: new Date().toISOString(),
            initialAmount: initial,
            status: "aberto",
          },
        }),
      close: ({ informedAmount, notes }) => {
        const s = get();
        if (!s.register) return null;
        const expected = computeExpected(s.register.initialAmount, s.sales, s.movements, s.register.id);
        const difference = Number((informedAmount - expected).toFixed(2));
        const status: RegisterStatus = Math.abs(difference) < 0.01 ? "fechado" : "divergente";
        const next: CashRegister = {
          ...s.register,
          closedAt: new Date().toISOString(),
          expectedAmount: expected,
          informedAmount,
          difference,
          notes,
          status,
        };
        set({ register: next });
        return next;
      },
      reopen: () =>
        set((s) =>
          s.register
            ? {
                register: {
                  ...s.register,
                  closedAt: undefined,
                  status: "aberto",
                  expectedAmount: undefined,
                  informedAmount: undefined,
                  difference: undefined,
                },
              }
            : s,
        ),
      registerMovement: (m) => {
        const reg = get().register;
        if (!reg || reg.closedAt) return null;
        const full: CashMovement = {
          ...m,
          id: uid(),
          registerId: reg.id,
          createdAt: new Date().toISOString(),
        };
        set((s) => ({ movements: [full, ...s.movements] }));
        return full;
      },
      recordSale: (sale) => {
        const s = get();
        const reg = s.register;
        if (!reg || reg.closedAt) return null;
        const full: Sale = {
          ...sale,
          id: uid(),
          registerId: reg.id,
          createdAt: new Date().toISOString(),
          status: "concluida",
          synced: !s.offlineMode,
        };
        set((st) => ({ sales: [full, ...st.sales] }));
        return full;
      },
      cancelSale: (id, reason, operator) => {
        let updated: Sale | null = null;
        set((s) => ({
          sales: s.sales.map((sale) => {
            if (sale.id !== id || sale.status === "cancelada") return sale;
            updated = {
              ...sale,
              status: "cancelada",
              cancelReason: reason,
              canceledAt: new Date().toISOString(),
              canceledBy: operator,
            };
            return updated;
          }),
        }));
        return updated;
      },
      markSynced: (id) =>
        set((s) => ({
          sales: s.sales.map((sale) => (sale.id === id ? { ...sale, synced: true } : sale)),
        })),
    }),
    { name: "sofia.pos", storage: tenantStorage, version: 2 },
  ),
);

registerTenantStore(usePosStore);

export function expectedCashFor(register: CashRegister, sales: Sale[], movements: CashMovement[]) {
  return computeExpected(register.initialAmount, sales, movements, register.id);
}
