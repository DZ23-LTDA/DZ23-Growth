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
  pendingSaleOutputs: (companyId: string, after: string | null) => ["inventory", companyId, "pending-sale-outputs", after] as const,
  pendingSaleReturns: (companyId: string, after: string | null) => ["inventory", companyId, "pending-sale-returns", after] as const,
  // F5-F3
  counts: (companyId: string, params: object) => ["inventory", companyId, "counts", params] as const,
  count: (companyId: string, countId: string) => ["inventory", companyId, "count", countId] as const,
  countReview: (companyId: string, countId: string) => ["inventory", companyId, "count-review", countId] as const,
  boms: (companyId: string, params: object) => ["inventory", companyId, "boms", params] as const,
  productionOrders: (companyId: string, params: object) => ["inventory", companyId, "production-orders", params] as const,
  productionOrder: (companyId: string, orderId: string) => ["inventory", companyId, "production-order", orderId] as const,
  productionPreview: (companyId: string, orderId: string, extraCostCents: number) => ["inventory", companyId, "production-preview", orderId, extraCostCents] as const,
  // FIX-O8 P-F3-c
  productionReversePreview: (companyId: string, orderId: string) => ["inventory", companyId, "production-reverse-preview", orderId] as const,
  abc: (companyId: string, params: object) => ["inventory", companyId, "abc", params] as const,
  turnover: (companyId: string, params: object) => ["inventory", companyId, "turnover", params] as const,
  replenishment: (companyId: string, params: object) => ["inventory", companyId, "replenishment", params] as const,
};
