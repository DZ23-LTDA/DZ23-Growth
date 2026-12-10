import type { BatchStatus, DdaStatus } from "./api";

/**
 * Chaves do React Query do pagamento em lote e do DDA, sempre com a empresa na 2ª posição (trocar de empresa nunca
 * mostra o cache da anterior; `keepWithinCompany` confere essa posição). Fora de `src/services/queryKeys.ts` por
 * regra da F2/F3. As chaves do Financeiro (títulos, contas) ficam em `src/features/finance/keys.ts`.
 */
export const batchKeys = {
  all: (companyId: string) => ["payment-batches", companyId] as const,
  lists: (companyId: string) => ["payment-batches", companyId, "list"] as const,
  list: (companyId: string, status: BatchStatus | "") => ["payment-batches", companyId, "list", status] as const,
  detail: (companyId: string, id: string) => ["payment-batches", companyId, "detail", id] as const,
  policies: (companyId: string) => ["payment-batches", companyId, "policies"] as const,
  payables: (companyId: string, q: string) => ["payment-batches", companyId, "payables", q] as const,
  dda: (companyId: string, status: DdaStatus | "") => ["payment-batches", companyId, "dda", status] as const,
  ddaAll: (companyId: string) => ["payment-batches", companyId, "dda"] as const,
};
