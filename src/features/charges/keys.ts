import type { ChargeListParams } from "./api";

/**
 * Chaves do React Query das Cobranças, sempre com a empresa (trocar de empresa nunca mostra o cache da
 * anterior). Fora de `src/services/queryKeys.ts` por regra da F2/F3. As chaves do Financeiro (parcelas,
 * títulos) ficam em `src/features/finance/keys.ts`: ao pagar, a tela invalida `financeKeys.all`.
 */
export const chargeKeys = {
  all: (companyId: string) => ["charges", companyId] as const,
  list: (companyId: string, params: ChargeListParams) => ["charges", companyId, "list", params] as const,
  dunning: (companyId: string, installmentId: string) => ["charges", companyId, "dunning", installmentId] as const,
  unapplied: (companyId: string) => ["charges", companyId, "unapplied"] as const,
  stoppedNotices: (companyId: string) => ["charges", companyId, "stopped-notices"] as const,
  mandate: (companyId: string, contractId: string) => ["charges", companyId, "mandate", contractId] as const,
  availability: (companyId: string) => ["charges", companyId, "availability"] as const,
  pendingKinds: (companyId: string) => ["charges-pending-kinds", companyId] as const,
  chargeable: (companyId: string, q: string) => ["charges", companyId, "chargeable", q] as const,
};
