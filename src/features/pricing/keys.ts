/**
 * F2-G4 — chaves do TanStack Query de preços, vendedores, regras de comissão e configurações de
 * venda. Tudo leva o id da empresa: trocar de empresa não mostra dado da anterior.
 */
export const pricingKeys = {
  all: (companyId: string) => ["pricing", companyId] as const,
  priceLists: (companyId: string) => ["pricing", companyId, "price-lists"] as const,
  priceList: (companyId: string, id: string) => ["pricing", companyId, "price-list", id] as const,
  salespeople: (companyId: string) => ["pricing", companyId, "salespeople"] as const,
  commissionRules: (companyId: string) => ["pricing", companyId, "commission-rules"] as const,
  settings: (companyId: string) => ["pricing", companyId, "sales-settings"] as const,
  priceTaxGuide: (companyId: string) => ["pricing", companyId, "price-tax-guide"] as const,
  members: (companyId: string) => ["pricing", companyId, "members"] as const,
};
