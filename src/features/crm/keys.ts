import type { OpportunityFilters } from "./api";

/**
 * F2-G10 — chaves do TanStack Query do funil, sempre com a empresa (trocar de empresa nunca mostra
 * o funil da anterior). Fora de `src/services/queryKeys.ts` por regra da F2.
 */
export const crmKeys = {
  all: (companyId: string) => ["crm", companyId] as const,
  pipelines: (companyId: string) => ["crm", companyId, "pipelines"] as const,
  opportunityLists: (companyId: string) => ["crm", companyId, "opportunities"] as const,
  opportunities: (companyId: string, filters: OpportunityFilters) => ["crm", companyId, "opportunities", filters] as const,
  opportunity: (companyId: string, id: string) => ["crm", companyId, "opportunity", id] as const,
  partyName: (companyId: string, id: string) => ["crm", companyId, "party-name", id] as const,
  customers: (companyId: string, q: string) => ["crm", companyId, "customers", q] as const,
  salespeople: (companyId: string) => ["crm", companyId, "salespeople"] as const,
};
