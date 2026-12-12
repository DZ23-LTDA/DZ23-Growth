import type { SupplierTotalsParams } from "./api";

/** Chaves do React Query da aba Reforma, sempre com a empresa na 2ª posição (como `fiscalKeys`). */
export const reformaKeys = {
  operationRules: (companyId: string, on: string) => ["fiscal", companyId, "reforma", "operation-rules", on] as const,
  suppliers: (companyId: string, params: SupplierTotalsParams) => ["fiscal", companyId, "reforma", "suppliers", params] as const,
};