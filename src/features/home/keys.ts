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
