/**
 * Chaves do React Query das contas bancárias, sempre com a empresa (trocar de empresa nunca
 * mostra cache da anterior). Fora de `src/services/queryKeys.ts` por regra da F2/F3.
 */
export const bankingKeys = {
  all: (companyId: string) => ["banking", companyId] as const,
  accounts: (companyId: string) => ["banking", companyId, "accounts"] as const,
  balances: (companyId: string) => ["banking", companyId, "balances"] as const,
  connections: (companyId: string) => ["banking", companyId, "connections"] as const,
  ledger: (companyId: string, accountId: string, params: object) => ["banking", companyId, "ledger", accountId, params] as const,
  transfers: (companyId: string) => ["banking", companyId, "transfers"] as const,
};
