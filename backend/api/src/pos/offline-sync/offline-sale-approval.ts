import { computeSaleTotals } from '../sales-v2/index.js';

import type { OfflineSaleApproval, OfflineSaleItemInput } from './offline-sync.types.js';

/**
 * SEG-13: a venda sem internet já aconteceu, então a alçada de desconto não a recusa: ela entra à espera da aprovação de quem pode.
 * O valor cheio é o do catálogo do servidor. Só o que saiu abaixo conta (item cobrado a mais não compensa), e item que o servidor não
 * conhece espera a conferência, porque não há preço para comparar. Sem limite configurado (10 000 pontos), nada espera.
 */
export function requiredApproval(
  lines: ReadonlyArray<{ item: OfflineSaleItemInput; product: { priceCents: number }; missing: boolean }>, maxDiscountBp: number,
): OfflineSaleApproval | null {
  let full = 0n;
  let below = 0n;
  for (const { item, product, missing } of lines) {
    if (missing) continue;
    const grossOf = (unitPriceCents: number) => BigInt(computeSaleTotals([{ productId: item.productId, qtyMilli: item.qtyMilli, unitPriceCents, discountCents: 0 }], 0).subtotalCents);
    const catalog = grossOf(product.priceCents);
    const charged = grossOf(item.unitPriceCents);
    full += catalog;
    if (catalog > charged) below += catalog - charged;
  }
  const unknown = maxDiscountBp < 10_000 && lines.some((line) => line.missing);
  if (!unknown && below * 10_000n <= BigInt(maxDiscountBp) * full) return null;
  return waiting(Number(below));
}

/** A conferir: a venda entrou e espera a decisão de outra pessoa com a permissão (`diffCents` zero: nada abaixo do catálogo). */
export const waiting = (diffCents: number): OfflineSaleApproval => ({ state: 'pendente', diffCents, decidedAt: null, decidedBy: null, reason: null });
