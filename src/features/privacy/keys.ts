import type { SubjectRequestListParams } from "./api";

/**
 * Chaves do React Query da LGPD do titular, sempre com a empresa (trocar de empresa nunca mostra
 * cache da anterior). Fora de `src/services/queryKeys.ts` por regra da F2.
 */
export const privacyKeys = {
  all: (companyId: string) => ["privacy-subjects", companyId] as const,
  lists: (companyId: string) => ["privacy-subjects", companyId, "list"] as const,
  doubts: (companyId: string, requestId: string) => ["privacy-subjects", companyId, "doubts", requestId] as const,
  holds: (companyId: string, partyId: string) => ["privacy-subjects", companyId, "holds", partyId] as const,
  list: (companyId: string, params: SubjectRequestListParams) => ["privacy-subjects", companyId, "list", params] as const,
};
