/**
 * Chaves do React Query do estoque, sempre com a empresa (trocar de empresa nunca mostra cache da anterior).
 * Fora de `src/services/queryKeys.ts` por regra da F2/F3.
 */
export const inventoryKeys = {
  all: (companyId: string) => ["inventory", companyId] as const,
  locations: (companyId: string) => ["inventory", companyId, "locations"] as const,
  balances: (companyId: string, params: object) => ["inventory", companyId, "balances", params] as const,
  movements: (companyId: string, params: object) => ["inventory", companyId, "movements", params] as const,
  reversePreview: (companyId: string, movementId: string) => ["inventory", companyId, "reverse-preview", movementId] as const,
  lots: (companyId: string, params: object) => ["inventory", companyId, "lots", params] as const,
  reservations: (companyId: string, params: object) => ["inventory", companyId, "reservations", params] as const,
  blocks: (companyId: string, params: object) => ["inventory", companyId, "blocks", params] as const,
  transfers: (companyId: string, params: object) => ["inventory", companyId, "transfers", params] as const,
  transferPreview: (companyId: string, transferId: string) => ["inventory", companyId, "transfer-preview", transferId] as const,
  transfer: (companyId: string, transferId: string) => ["inventory", companyId, "transfer", transferId] as const,
  settings: (companyId: string) => ["inventory", companyId, "settings"] as const,
  businessUnits: (companyId: string) => ["inventory", companyId, "business-units"] as const,
};
