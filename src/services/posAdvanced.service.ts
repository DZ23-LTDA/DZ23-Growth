import { api } from "@/lib/api";
import type { Sale, SaleItem } from "@/stores/posStore";
import type { AuditEntry, CommissionEntry, CommissionRule, PosOperator, Quote, ReturnRecord, SuspendedSale } from "@/types/posAdvanced";

type Envelope<T> = { data: T };
export type PosAdvancedSnapshot = { audit: AuditEntry[]; suspended: SuspendedSale[]; quotes: Quote[]; returns: ReturnRecord[]; commissionRules: CommissionRule[]; commissions: CommissionEntry[]; operators: PosOperator[] };
const data = <T>(value: T | Envelope<T>): T => value && typeof value === "object" && "data" in value ? (value as Envelope<T>).data : value as T;
export const posAdvancedIdempotencyKey = () => typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `posadv_${Date.now()}_${Math.random().toString(36).slice(2)}`;

export const posAdvancedService = {
  get: async () => data<PosAdvancedSnapshot>(await api.get("/api/pos/advanced")),
  log: async (entry: Omit<AuditEntry, "id" | "createdAt">) => data<AuditEntry>(await api.post("/api/pos/advanced/audit", entry)),
  suspend: async (entry: Omit<SuspendedSale, "id" | "createdAt">) => data<SuspendedSale>(await api.post("/api/pos/advanced/suspended", { ...entry, idempotencyKey: posAdvancedIdempotencyKey() })),
  resume: async (id: string) => data<SuspendedSale>(await api.post(`/api/pos/advanced/suspended/${encodeURIComponent(id)}/resume`)),
  removeSuspended: async (id: string) => api.delete(`/api/pos/advanced/suspended/${encodeURIComponent(id)}`),
  addQuote: async (entry: Omit<Quote, "id" | "number" | "createdAt" | "status">) => data<Quote>(await api.post("/api/pos/advanced/quotes", { ...entry, idempotencyKey: posAdvancedIdempotencyKey() })),
  updateQuote: async (id: string, patch: Partial<Pick<Quote, "status" | "convertedSaleId">>) => data<Quote>(await api.patch(`/api/pos/advanced/quotes/${encodeURIComponent(id)}`, patch)),
  removeQuote: async (id: string) => api.delete(`/api/pos/advanced/quotes/${encodeURIComponent(id)}`),
  addReturn: async (entry: Omit<ReturnRecord, "id" | "createdAt">) => data<ReturnRecord>(await api.post("/api/pos/advanced/returns", { saleId: entry.saleId, operator: entry.operator, refundMethod: entry.refundMethod, reason: entry.reason, ...(entry.notes ? { notes: entry.notes } : {}), ...(entry.exchangeSaleId ? { exchangeSaleId: entry.exchangeSaleId } : {}), idempotencyKey: posAdvancedIdempotencyKey() })),
  addCommissionRule: async (entry: Omit<CommissionRule, "id">) => data<CommissionRule>(await api.post("/api/pos/advanced/commission-rules", entry)),
  removeCommissionRule: async (id: string) => api.delete(`/api/pos/advanced/commission-rules/${encodeURIComponent(id)}`),
  addCommission: async (entry: Omit<CommissionEntry, "id" | "createdAt" | "paid">) => data<CommissionEntry>(await api.post("/api/pos/advanced/commissions", { saleId: entry.saleId, idempotencyKey: `sale:${entry.saleId}` })),
  payCommission: async (id: string) => data<CommissionEntry>(await api.post(`/api/pos/advanced/commissions/${encodeURIComponent(id)}/pay`)),
  addOperator: async (entry: { name: string; pin: string; role: PosOperator["role"] }) => data<PosOperator>(await api.post("/api/pos/advanced/operators", entry)),
  removeOperator: async (id: string) => api.delete(`/api/pos/advanced/operators/${encodeURIComponent(id)}`),
  verifyOperator: async (pin: string) => data<{ valid: boolean; operator?: PosOperator }>(await api.post("/api/pos/advanced/operators/verify", { pin })),
  computeCommission(sale: Sale, rules: CommissionRule[]) { if (!sale.vendor) return null; const rule = rules.find((item) => item.vendor === sale.vendor && item.scope === "geral") ?? rules.find((item) => item.scope === "geral"); if (!rule) return null; return { vendor: sale.vendor, percent: rule.percent, amount: (sale.total * rule.percent) / 100 }; },
  totalReturned(items: SaleItem[]) { return items.reduce((total, item) => total + item.unitPrice * item.quantity - (item.discount ?? 0), 0); },
};
