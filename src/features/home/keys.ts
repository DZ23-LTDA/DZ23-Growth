/**
 * Chaves do React Query do Início financeiro, sempre com a empresa na 2ª posição (`[recurso, companyId, ...]`): trocar de
 * empresa nunca mostra cache da anterior (veja `keepWithinCompany`). Fora de `src/services/queryKeys.ts` por regra da F2/F3.
 */
import type { CashFlowParams } from "@/features/finance-reports/api";

export const homeKeys = {
  all: (companyId: string) => ["home-finance", companyId] as const,
  balances: (companyId: string) => ["home-finance", companyId, "balances"] as const,
  cashFlow: (companyId: string, params: CashFlowParams) => ["home-finance", companyId, "cash-flow", params] as const,
  overdue: (companyId: string) => ["home-finance", companyId, "overdue"] as const,
};

/**
 * F5-H3: leituras de estoque, compras, caixa e OS do Início e do sino. Mesma regra: a empresa na 2ª posição, para trocar de empresa
 * nunca mostrar o cache da anterior. O dia entra na chave das leituras que dependem dele.
 */
export const operationsKeys = {
  all: (companyId: string) => ["home-operations", companyId] as const,
  belowMinimum: (companyId: string) => ["home-operations", companyId, "below-minimum"] as const,
  expiry: (companyId: string) => ["home-operations", companyId, "expiry"] as const,
  purchaseCounters: (companyId: string) => ["home-operations", companyId, "purchase-counters"] as const,
  enterableNotes: (companyId: string) => ["home-operations", companyId, "enterable-notes"] as const,
  staleNotes: (companyId: string, to: string) => ["home-operations", companyId, "stale-notes", to] as const,
  numberChanges: (companyId: string) => ["home-operations", companyId, "number-changes"] as const,
  costAlerts: (companyId: string) => ["home-operations", companyId, "cost-alerts"] as const,
  pos: (companyId: string) => ["home-operations", companyId, "pos"] as const,
  serviceOrdersToday: (companyId: string, day: string) => ["home-operations", companyId, "os-today", day] as const,
  serviceOrderCounts: (companyId: string) => ["home-operations", companyId, "os-counts"] as const,
};
