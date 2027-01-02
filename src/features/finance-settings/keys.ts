/**
 * F3-I7 — chaves do React Query das Configurações do financeiro, sempre com a empresa na 2ª posição (trocar de
 * empresa nunca mostra o cache da anterior). Fora de `src/services/queryKeys.ts`, como as outras features da F3.
 */
export const financeSettingsKeys = {
  all: (companyId: string) => ["finance-settings", companyId] as const,
  categories: (companyId: string) => ["finance-settings", companyId, "categories"] as const,
  costCenters: (companyId: string) => ["finance-settings", companyId, "cost-centers"] as const,
  settings: (companyId: string) => ["finance-settings", companyId, "settings"] as const,
  accounts: (companyId: string) => ["finance-settings", companyId, "accounts"] as const,
  dunning: (companyId: string) => ["finance-settings", companyId, "dunning-policy"] as const,
  approvals: (companyId: string) => ["finance-settings", companyId, "approval-policies"] as const,
  /** R27 DIN-1: situação, prévia e pendências do fechamento (invalidar a raiz refaz as três). */
  period: (companyId: string) => ["finance-settings", companyId, "period-lock"] as const,
  legacy: (companyId: string) => ["finance-settings", companyId, "legacy-report"] as const,
  /** FECHO-W7: o fuso vem das configurações da empresa, a mesma leitura do menu e do ramo: um cache e um pedido só. */
  timezone: (companyId: string) => ["company-settings", companyId] as const,
};
