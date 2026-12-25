import { quantityToDecimalString } from '../../../../shared/src/quantity.js';

import type { PosSale } from '../pos.types.js';
import type { PosSaleV2 } from './sale-v2.types.js';

/**
 * F5-D3: venda v2 (centavos e milésimos) → formato da rota antiga e da ponte com Vendas (reais em número). `cents / 100` divide
 * dois inteiros exatos e dá o mesmo número que o texto decimal do banco daria (`Number('25.50')`); só para a resposta e para a
 * ponte, que volta a centavos por `posMoneyCents` (sem perda).
 */
export function legacyPosSaleOf(sale: PosSaleV2): PosSale {
  const reais = (cents: number): number => cents / 100;
  return {
    id: sale.id,
    registerId: sale.shiftId,
    ...(sale.businessUnitId ? { businessUnitId: sale.businessUnitId } : {}),
    ...(sale.clientId ? { clientId: sale.clientId } : {}),
    ...(sale.vendor ? { vendor: sale.vendor } : {}),
    ...(sale.observations ? { observations: sale.observations } : {}),
    items: sale.items.map((item) => ({
      productId: item.productId, name: item.name, unitPrice: reais(item.unitPriceCents), quantity: Number(quantityToDecimalString(item.qtyMilli)),
      ...(item.discountCents > 0 ? { discount: reais(item.discountCents) } : {}),
    })),
    discount: reais(sale.discountCents),
    subtotal: reais(sale.subtotalCents),
    total: reais(sale.totalCents),
    payments: sale.payments.map((payment) => ({
      method: payment.method, amount: reais(payment.amountCents), ...(payment.installments !== null ? { installments: payment.installments } : {}),
    })),
    createdAt: sale.createdAt,
    ...(sale.businessDate ? { businessDate: sale.businessDate } : {}),
    status: sale.status,
    ...(sale.cancelReason ? { cancelReason: sale.cancelReason } : {}),
    ...(sale.canceledAt ? { canceledAt: sale.canceledAt } : {}),
    ...(sale.canceledBy ? { canceledBy: sale.canceledBy } : {}),
    synced: true,
  };
}
