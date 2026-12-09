/**
 * Chaves do React Query dos relatórios do financeiro, sempre com a empresa (trocar de empresa nunca mostra cache da
 * anterior). Fora de `src/services/queryKeys.ts` por regra da F2/F3.
 */
import type { CashFlowParams, DreParams } from "./api";

export const reportsKeys = {
  all: (companyId: string) => ["finance-reports", companyId] as const,
  today: (companyId: string) => ["finance-reports", companyId, "today"] as const,
  cashFlow: (companyId: string, params: CashFlowParams) => ["finance-reports", companyId, "cash-flow", params] as const,
  dre: (companyId: string, params: DreParams) => ["finance-reports", companyId, "dre", params] as const,
  layouts: (companyId: string) => ["finance-reports", companyId, "dre-layouts"] as const,
};
