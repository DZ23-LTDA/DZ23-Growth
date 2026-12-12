import { useQuery, type UseQueryResult } from "@tanstack/react-query";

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
/** Busca no servidor (Caixa com catálogo maior que a lista carregada). */
export const CATALOG_SEARCH_PAGE_SIZE = 50;

/**
 * F2-FIX14: a lista das telas para em 5 páginas de 200 (1.000 itens). Nada de corte silencioso:
 * `total` é o do servidor e `truncated` diz que ficou item de fora — o Caixa avisa e busca no servidor.
 */
export interface CatalogLookupResult {
  items: CatalogItem[];
  total: number;
  truncated: boolean;
}

export async function listCatalogItemsForLookup(type?: CatalogItemType[], maxPages = CATALOG_LOOKUP_MAX_PAGES): Promise<CatalogLookupResult> {
  const items: CatalogItem[] = [];
  let total = 0;
  let exhausted = false;
  for (let page = 1; page <= maxPages; page += 1) {
    const result = await listCatalogItems({ ...(type ? { type } : {}), page, pageSize: CATALOG_LOOKUP_PAGE_SIZE });
    const rows = Array.isArray(result?.items) ? result.items : [];
    items.push(...rows);
    total = Math.max(total, typeof result?.total === "number" ? result.total : 0, items.length);
    if (rows.length < CATALOG_LOOKUP_PAGE_SIZE || items.length >= total) {
      exhausted = true;
      break;
    }
  }
  return { items, total, truncated: !exhausted && total > items.length };
}

export async function listAllCatalogItems(type?: CatalogItemType[], maxPages = CATALOG_LOOKUP_MAX_PAGES): Promise<CatalogItem[]> {
  return (await listCatalogItemsForLookup(type, maxPages)).items;
}

/** Códigos que o leitor do Caixa aceita para uma linha (SKU e código de barras). */
export function productCodes(product: Product): string[] {
  return [product.sku, product.skillFields?.barcode, product.skillFields?.ean]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()));
}

/** A linha (item ou variação) cujo id, SKU (sem caixa) ou código de barras é exatamente `code`. */
export function matchProductByCode(products: readonly Product[], code: string): Product | null {
  const raw = code.trim();
  const wanted = raw.toLowerCase();
  if (!wanted) return null;
  return products.find((product) => product.id === raw || productCodes(product).some((candidate) => candidate.trim().toLowerCase() === wanted)) ?? null;
}

/**
 * F2-FIX14: código lido no Caixa que não está na lista local — busca exata no servidor
 * (`/api/catalog/items?code=`, só ativos) e devolve a linha certa (item ou VARIAÇÃO, F2-F1).
 */
export async function findCatalogProductByCode(code: string, type?: CatalogItemType[]): Promise<Product | null> {
  const wanted = code.trim();
  if (!wanted) return null;
  const result = await listCatalogItems({ ...(type ? { type } : {}), code: wanted, active: true, page: 1, pageSize: 20 });
  const rows = Array.isArray(result?.items) ? result.items : [];
  return matchProductByCode(catalogItemsToProducts(rows).filter((product) => product.active), wanted);
}

/** F2-FIX14: busca por nome/SKU/GTIN no servidor (catálogo maior que a lista carregada). */
export async function searchCatalogProducts(term: string, type?: CatalogItemType[]): Promise<Product[]> {
  const q = term.trim();
  if (!q) return [];
  const result = await listCatalogItems({ ...(type ? { type } : {}), q, active: true, page: 1, pageSize: CATALOG_SEARCH_PAGE_SIZE });
  return catalogItemsToProducts(Array.isArray(result?.items) ? result.items : []);
}

function variantLabel(attributes: Record<string, string>): string {
  return Object.entries(attributes)
    .filter(([, value]) => typeof value === "string" && value.trim() !== "")
    .map(([key, value]) => `${key}: ${value.trim()}`)
    .join(", ");
}

/**
 * Campos que o leitor de código de barras do Caixa lê. CFOP e CST/CSOSN não são do cadastro do item (vêm da regra
 * fiscal, no servidor): ficam de fora. A nota fiscal não lê estes campos: o servidor a monta a partir da operação e do
 * cálculo fiscal (F4-L1).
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

interface CatalogProductsLookup {
  products: Product[];
  /** Itens do catálogo no servidor (com o filtro de tipo). */
  totalItems: number;
  /** Itens do catálogo carregados aqui (no máximo 5 × 200). */
  loadedItems: number;
  truncated: boolean;
}

const EMPTY_LOOKUP: CatalogProductsLookup = { products: [], totalItems: 0, loadedItems: 0, truncated: false };

/** Resultado do React Query com `Product[]` em `data` (como antes) e o aviso de lista incompleta. */
export type CatalogProductsQuery = UseQueryResult<Product[]> & Omit<CatalogProductsLookup, "products">;

/**
 * Produtos e serviços do catálogo como `Product[]` (variações abertas). `type` limita o tipo
 * (ex.: `["produto", "kit"]` no Estoque). As categorias são só para o nome: sem acesso, "Sem categoria".
 *
 * F2-FIX14: `truncated` (com `totalItems` e `loadedItems`) diz que o catálogo tem mais itens que os
 * carregados — quem mostra a lista avisa e usa a busca no servidor para os demais.
 */
export function useCatalogProducts(options: { enabled?: boolean; type?: CatalogItemType[] } = {}): CatalogProductsQuery {
  const companyId = useCatalogCompanyId();
  const enabled = options.enabled ?? true;
  const type = options.type;
  const { data, ...query } = useQuery({
    queryKey: [...catalogKeys.all(companyId), "lookup", type ?? "all"] as const,
    queryFn: async (): Promise<CatalogProductsLookup> => {
      const [lookup, categories] = await Promise.all([
        listCatalogItemsForLookup(type),
        listCatalogCategories().catch(() => [] as CatalogCategory[]),
      ]);
      return {
        products: catalogItemsToProducts(lookup.items, Array.isArray(categories) ? categories : []),
        totalItems: lookup.total,
        loadedItems: lookup.items.length,
        truncated: lookup.truncated,
      };
    },
    enabled,
    staleTime: 60_000,
    select: (value: CatalogProductsLookup) => (enabled ? value : EMPTY_LOOKUP),
  });
  // Mesmo estado da consulta; só `data` vira a lista de produtos (o TS não acompanha a troca na união).
  return {
    ...query,
    data: data?.products,
    truncated: data?.truncated ?? false,
    totalItems: data?.totalItems ?? 0,
    loadedItems: data?.loadedItems ?? 0,
  } as unknown as CatalogProductsQuery;
}

/** F2-FIX14: busca no servidor para o catálogo maior que a lista carregada (Caixa). */
export function useCatalogProductSearch(term: string, options: { enabled?: boolean; type?: CatalogItemType[] } = {}) {
  const companyId = useCatalogCompanyId();
  const q = term.trim();
  const type = options.type;
  return useQuery({
    queryKey: [...catalogKeys.all(companyId), "lookup-search", type ?? "all", q] as const,
    queryFn: () => searchCatalogProducts(q, type),
    enabled: (options.enabled ?? true) && q.length > 0,
    staleTime: 30_000,
  });
}
