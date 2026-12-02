import { useQuery } from "@tanstack/react-query";

import type { Product } from "@/types/sofia";

import { listCatalogCategories, listCatalogItems, type CatalogCategory, type CatalogItem, type CatalogItemType } from "./api";
import { useCatalogCompanyId } from "./hooks";
import { catalogKeys } from "./keys";

/**
 * F2-I4 — itens do catálogo novo (`/api/catalog/items`, B2) para as telas que antes liam o recurso
 * antigo `products`: Caixa (lista e código de barras), PDV avançado, Notas fiscais, Compras, Agenda,
 * Sofia e Estoque.
 *
 * O PDV vende pelo id do item OU da variação (F2-F1, `pos-catalog.port.ts`); por isso cada variação
 * ativa vira uma linha própria, com o nome "Item (cor: azul)" e o preço da variação (ou o do item).
 *
 * O saldo de estoque NÃO está no catálogo (o estoque novo é da F5): `stock` sai 0 e a tela de
 * Estoque usa o saldo das movimentações (`resultingStock`).
 */
export const CATALOG_LOOKUP_PAGE_SIZE = 200;
export const CATALOG_LOOKUP_MAX_PAGES = 5;

export async function listAllCatalogItems(type?: CatalogItemType[], maxPages = CATALOG_LOOKUP_MAX_PAGES): Promise<CatalogItem[]> {
  const items: CatalogItem[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const result = await listCatalogItems({ ...(type ? { type } : {}), page, pageSize: CATALOG_LOOKUP_PAGE_SIZE });
    const rows = Array.isArray(result?.items) ? result.items : [];
    items.push(...rows);
    if (rows.length < CATALOG_LOOKUP_PAGE_SIZE || items.length >= (result?.total ?? 0)) break;
  }
  return items;
}

function variantLabel(attributes: Record<string, string>): string {
  return Object.entries(attributes)
    .filter(([, value]) => typeof value === "string" && value.trim() !== "")
    .map(([key, value]) => `${key}: ${value.trim()}`)
    .join(", ");
}

/**
 * Campos que a emissão fiscal (`buildFocusSalePayload`) e o leitor de código de barras do Caixa já
 * leem. CFOP e CST/CSOSN não são do cadastro do item (vêm da regra fiscal, F4): ficam de fora e a
 * emissão aponta a falta, sem inventar valor.
 */
function fiscalFields(item: CatalogItem, gtin: string | undefined): Record<string, string> {
  const fields: Record<string, string | undefined> = {
    ean: gtin,
    ncm: item.fiscal?.ncm,
    cest: item.fiscal?.cest,
    origem: item.fiscal?.origin === undefined ? undefined : String(item.fiscal.origin),
    unidade: item.unit,
  };
  return Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""));
}

const reais = (cents: number | undefined) => (typeof cents === "number" ? cents / 100 : undefined);

/** Item do catálogo (e suas variações) no formato `Product` que as telas antigas já mostram. */
export function catalogItemToProducts(item: CatalogItem, categories: ReadonlyMap<string, string> = new Map()): Product[] {
  const base: Product = {
    id: item.id,
    name: item.name,
    category: (item.categoryId && categories.get(item.categoryId)) || "Sem categoria",
    price: item.salePriceCents / 100,
    stock: 0,
    sku: item.sku,
    active: item.active,
    catalogType: item.type === "servico" ? "service" : "product",
    retailKind: item.type === "kit" ? "kit" : item.format === "com_variacao" ? "variant" : "simple",
    ...(item.costPriceCents !== undefined ? { cost: item.costPriceCents / 100 } : {}),
    ...(item.description ? { description: item.description } : {}),
    skillFields: fiscalFields(item, item.gtin),
  };
  const variants = item.variants.filter((variant) => variant.active);
  if (item.format !== "com_variacao" || variants.length === 0) return [base];
  return variants.map((variant) => {
    const label = variantLabel(variant.attributes);
    const cost = reais(variant.costPriceCents) ?? base.cost;
    return {
      ...base,
      id: variant.id,
      name: label ? `${item.name} (${label})` : item.name,
      price: reais(variant.salePriceCents) ?? base.price,
      sku: variant.sku || item.sku,
      parentProductId: item.id,
      variantLabel: label || null,
      retailKind: "variant",
      ...(cost !== undefined ? { cost } : {}),
      skillFields: fiscalFields(item, variant.gtin ?? item.gtin),
    } satisfies Product;
  });
}

export function catalogItemsToProducts(items: readonly CatalogItem[], categories: readonly CatalogCategory[] = []): Product[] {
  const names = new Map(categories.map((category) => [category.id, category.name]));
  return items.flatMap((item) => catalogItemToProducts(item, names));
}

/**
 * Produtos e serviços do catálogo como `Product[]` (variações abertas). `type` limita o tipo
 * (ex.: `["produto", "kit"]` no Estoque). As categorias são só para o nome: sem acesso, "Sem categoria".
 */
export function useCatalogProducts(options: { enabled?: boolean; type?: CatalogItemType[] } = {}) {
  const companyId = useCatalogCompanyId();
  const enabled = options.enabled ?? true;
  const type = options.type;
  return useQuery({
    queryKey: [...catalogKeys.all(companyId), "lookup", type ?? "all"] as const,
    queryFn: async () => {
      const [items, categories] = await Promise.all([
        listAllCatalogItems(type),
        listCatalogCategories().catch(() => [] as CatalogCategory[]),
      ]);
      return catalogItemsToProducts(items, Array.isArray(categories) ? categories : []);
    },
    enabled,
    staleTime: 60_000,
    select: (data: Product[]) => (enabled ? data : []),
  });
}
