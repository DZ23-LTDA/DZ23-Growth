import type { TitleListParams } from "./api";

/**
 * Chaves do React Query do Financeiro, sempre com a empresa (trocar de empresa nunca mostra o cache da
 * anterior). Fora de `src/services/queryKeys.ts` por regra da F2/F3.
 */
export const financeKeys = {
  all: (companyId: string) => ["finance", companyId] as const,
  titles: (companyId: string) => ["finance", companyId, "titles"] as const,
  titlesList: (companyId: string, params: TitleListParams) => ["finance", companyId, "titles", params] as const,
  document: (companyId: string, id: string) => ["finance", companyId, "document", id] as const,
  amountDue: (companyId: string, installmentId: string, payDate: string) => ["finance", companyId, "amount-due", installmentId, payDate] as const,
  suggestion: (companyId: string, direction: string, partyId: string) => ["finance", companyId, "suggestion", direction, partyId] as const,
  categories: (companyId: string) => ["finance", companyId, "categories"] as const,
  costCenters: (companyId: string) => ["finance", companyId, "cost-centers"] as const,
  bankAccounts: (companyId: string) => ["finance", companyId, "bank-accounts"] as const,
  settings: (companyId: string) => ["finance", companyId, "settings"] as const,
  parties: (companyId: string, direction: string, term: string) => ["finance", companyId, "parties", direction, term] as const,
  recurrences: (companyId: string) => ["finance", companyId, "recurrences"] as const,
  charges: (companyId: string, installmentId: string) => ["finance", companyId, "charges", installmentId] as const,
  dunning: (companyId: string, installmentId: string) => ["finance", companyId, "dunning", installmentId] as const,
};
