/**
 * F2-G3 — chaves do TanStack Query de vendas. Tudo leva o id da empresa: troca de empresa não mostra
 * dado da anterior.
 */
export const salesKeys = {
  all: (companyId: string) => ["sales", companyId] as const,
  documents: (companyId: string) => ["sales", companyId, "documents"] as const,
  contracts: (companyId: string) => ["sales", companyId, "contracts"] as const,
  settings: (companyId: string) => ["sales", companyId, "settings"] as const,
  salespeople: (companyId: string) => ["sales", companyId, "salespeople"] as const,
  priceLists: (companyId: string) => ["sales", companyId, "price-lists"] as const,
  financeCategories: (companyId: string) => ["sales", companyId, "finance-categories"] as const,
  costCenters: (companyId: string) => ["sales", companyId, "cost-centers"] as const,
  customers: (companyId: string, q: string) => ["sales", companyId, "customers", q] as const,
  sellableItems: (companyId: string, q: string) => ["sales", companyId, "sellable-items", q] as const,
  // F2-G5 — página Vendas.
  documentList: (companyId: string, params: unknown) => ["sales", companyId, "documents", "list", params] as const,
  document: (companyId: string, id: string) => ["sales", companyId, "documents", "detail", id] as const,
  contractList: (companyId: string, params: unknown) => ["sales", companyId, "contracts", "list", params] as const,
  contract: (companyId: string, id: string) => ["sales", companyId, "contracts", "detail", id] as const,
  contractPreview: (companyId: string, id: string) => ["sales", companyId, "contracts", "preview", id] as const,
  contractAdjustments: (companyId: string, id: string) => ["sales", companyId, "contracts", "adjustments", id] as const,
  /** Fora de `all`: salvar uma venda não busca de novo o nome de todos os clientes. */
  partyName: (companyId: string, id: string) => ["sales-party-name", companyId, id] as const,
};
