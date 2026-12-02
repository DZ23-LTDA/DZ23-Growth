import type { PartyListParams } from "./api";

/**
 * Chaves do React Query do domínio de pessoas, sempre com a empresa (trocar de empresa nunca
 * mostra cache da anterior). Fora de `src/services/queryKeys.ts` por regra da F2.
 */
export const partiesKeys = {
  all: (companyId: string) => ["parties", companyId] as const,
  lists: (companyId: string) => ["parties", companyId, "list"] as const,
  /** F2-FIX14: listas de escolha por papel (`usePartyClients`: Caixa, Vendas, Agenda…). */
  lookups: (companyId: string) => ["parties", companyId, "lookup"] as const,
  list: (companyId: string, params: PartyListParams) => ["parties", companyId, "list", params] as const,
  detail: (companyId: string, id: string) => ["parties", companyId, "detail", id] as const,
  summary: (companyId: string, id: string) => ["parties", companyId, "summary", id] as const,
  creditChecks: (companyId: string, id: string) => ["parties", companyId, "credit-checks", id] as const,
  sales: (companyId: string, id: string) => ["parties", companyId, "sales", id] as const,
  priceLists: (companyId: string) => ["parties", companyId, "price-lists"] as const,
  salespeople: (companyId: string) => ["parties", companyId, "salespeople"] as const,
};
