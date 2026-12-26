import type { FiscalCodeType } from "../../../backend/shared/src/fiscal-codes";

import type { CatalogListParams } from "./api";

/**
 * F2-G2 — chaves do TanStack Query do catálogo. Tudo que é da empresa leva o id da empresa (troca de
 * empresa não mostra dado da anterior); a consulta fiscal é tabela pública, sem empresa.
 */
export const catalogKeys = {
  all: (companyId: string) => ["catalog", companyId] as const,
  items: (companyId: string, params: CatalogListParams) => ["catalog", companyId, "items", params] as const,
  item: (companyId: string, id: string) => ["catalog", companyId, "item", id] as const,
  priceTaxMode: (companyId: string) => ["catalog", companyId, "price-tax-mode"] as const,
  categories: (companyId: string) => ["catalog", companyId, "categories"] as const,
  fiscalSearch: (type: FiscalCodeType, q: string) => ["fiscal-codes", type, q] as const,
};
