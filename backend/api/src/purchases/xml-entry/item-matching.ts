import type { XmlItem } from './xml-items.js';

/**
 * F5-C3: sugestão de vínculo de cada item do XML com um produto do catálogo (a pessoa confirma cada um na conferência).
 *
 * Ordem (plano C3): vínculo salvo (fornecedor × cProd × uCom) > GTIN (cEAN igual ao de UM produto ativo) > código do
 * fornecedor igual ao SKU (sem diferenciar maiúscula) > pedido (o GTIN aponta mais de um produto e só um deles está no
 * pedido; ou a nota tem um item só e o pedido uma linha só) > nenhum.
 * Fator de conversão: o do vínculo salvo; senão o da linha do pedido do mesmo produto e mesma unidade de compra; senão
 * 1,0000 (10000). A linha do pedido sugerida é a do mesmo produto com a MESMA unidade de compra e o MESMO fator (a C2
 * exige isso para somar o recebido no pedido); sem ela, o item entra como "não pedido" (divergência que pede aceite).
 */
export const DEFAULT_FACTOR4 = 10_000;

export type MatchReason = 'vinculo_salvo' | 'gtin' | 'codigo_fornecedor' | 'pedido' | 'nenhum';

export interface SavedLink {
  productId: string;
  conversionFactor4: number;
  version: number;
}

export interface MatchOrderLine {
  id: string;
  productId: string;
  purchaseUnit: string;
  conversionFactor4: number;
}

export interface MatchCandidates {
  /** Chave `linkKey(cProd, uCom)`. */
  links: ReadonlyMap<string, SavedLink>;
  /** GTIN → produtos ativos (id crescente). */
  byGtin: ReadonlyMap<string, readonly string[]>;
  /** SKU em minúsculas → produto ativo. */
  bySku: ReadonlyMap<string, string>;
  /** Linhas do pedido escolhido (vazio sem pedido). */
  orderLines: readonly MatchOrderLine[];
}

export interface MatchSuggestion {
  productId: string | null;
  orderLineId: string | null;
  conversionFactor4: number;
  reason: MatchReason;
}

export function linkKey(supplierCode: string, purchaseUnit: string): string {
  return `${supplierCode}\u0000${purchaseUnit}`;
}

export function skuKey(sku: string): string {
  return sku.trim().toLocaleLowerCase('pt-BR');
}

/** A linha do pedido do produto com a mesma unidade e o mesmo fator (a primeira por id); null se não houver. */
export function orderLineFor(orderLines: readonly MatchOrderLine[], productId: string, purchaseUnit: string, factor4: number): MatchOrderLine | null {
  return [...orderLines]
    .filter((line) => line.productId === productId && line.purchaseUnit === purchaseUnit && line.conversionFactor4 === factor4)
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))[0] ?? null;
}

function factorFromOrder(orderLines: readonly MatchOrderLine[], productId: string, purchaseUnit: string): number | null {
  const sameUnit = [...orderLines].filter((line) => line.productId === productId && line.purchaseUnit === purchaseUnit)
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return sameUnit[0]?.conversionFactor4 ?? null;
}

function withProduct(item: Pick<XmlItem, 'purchaseUnit'>, candidates: MatchCandidates, productId: string, reason: MatchReason, linkFactor: number | null): MatchSuggestion {
  const factor = linkFactor ?? factorFromOrder(candidates.orderLines, productId, item.purchaseUnit) ?? DEFAULT_FACTOR4;
  return { productId, orderLineId: orderLineFor(candidates.orderLines, productId, item.purchaseUnit, factor)?.id ?? null, conversionFactor4: factor, reason };
}

export function suggestMatch(item: Pick<XmlItem, 'supplierCode' | 'purchaseUnit' | 'gtin'>, candidates: MatchCandidates, context: { singleItem: boolean } = { singleItem: false }): MatchSuggestion {
  const link = candidates.links.get(linkKey(item.supplierCode, item.purchaseUnit));
  if (link) return withProduct(item, candidates, link.productId, 'vinculo_salvo', link.conversionFactor4);
  const gtinProducts = item.gtin ? [...(candidates.byGtin.get(item.gtin) ?? [])] : [];
  if (gtinProducts.length === 1) return withProduct(item, candidates, gtinProducts[0]!, 'gtin', null);
  const bySku = candidates.bySku.get(skuKey(item.supplierCode));
  if (bySku) return withProduct(item, candidates, bySku, 'codigo_fornecedor', null);
  if (gtinProducts.length > 1) {
    const ordered = [...new Set(candidates.orderLines.map((line) => line.productId))].filter((productId) => gtinProducts.includes(productId));
    if (ordered.length === 1) return withProduct(item, candidates, ordered[0]!, 'pedido', null);
  }
  if (context.singleItem && candidates.orderLines.length === 1) {
    return withProduct(item, candidates, candidates.orderLines[0]!.productId, 'pedido', null);
  }
  return { productId: null, orderLineId: null, conversionFactor4: DEFAULT_FACTOR4, reason: 'nenhum' };
}
