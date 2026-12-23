/**
 * F5-B4: conferências comuns da reserva e do bloqueio (antes de qualquer trava — "preparar fora"): produto do catálogo
 * da empresa e com estoque próprio, depósito da empresa, lote do produto (obrigatório em produto com lote; proibido em
 * produto sem lote). E a mensagem de "disponível insuficiente" com a próxima ação (ADR-0007 §2.11).
 */
import { assertQtyMilli, formatQuantityBR, InventoryMathError } from '../../../../shared/src/quantity.js';
import { InventoryLedgerError, isExpired } from '../ledger/index.js';

import type { LedgerLocationRow, LedgerLotRow, LedgerProductRow } from '../ledger/index.js';
import type { InventoryHoldRepository } from './reservation.repository.js';
import type { InventoryScope } from './reservation.types.js';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface HoldTarget {
  productId: string;
  locationId: string;
  lotId: string | null;
}

export interface ResolvedHoldTarget {
  product: LedgerProductRow;
  location: LedgerLocationRow;
  lot: LedgerLotRow | null;
}

/** Quantidade em milésimos, inteira e > 0 (o erro sai com o código do razão). */
export function positiveQtyMilli(value: unknown): number {
  let qtyMilli: number;
  try {
    qtyMilli = assertQtyMilli(value as number, 'qtyMilli');
  } catch (error) {
    if (error instanceof InventoryMathError) throw new InventoryLedgerError(error.code === 'INVENTORY_QUANTITY_PRECISION' ? 'INVENTORY_QUANTITY_PRECISION' : 'INVENTORY_QUANTITY_INVALID', error.message);
    throw error;
  }
  if (qtyMilli === 0) throw new InventoryLedgerError('INVENTORY_QUANTITY_INVALID', 'Quantidade precisa ser maior que zero.');
  return qtyMilli;
}

/** Lê catálogo, depósitos e lotes (sem trava) e confere cada alvo. Ids já em minúsculas. */
export async function resolveHoldTargets<Tx>(
  repository: InventoryHoldRepository<Tx>,
  tx: Tx,
  scope: InventoryScope,
  targets: readonly HoldTarget[],
  /** Dia de negócio da empresa: lote vencido nele é recusado. Sem ele (bloqueio): lote vencido também se bloqueia. */
  options: { refuseExpiredOn?: string } = {},
): Promise<ResolvedHoldTarget[]> {
  const products = await repository.loadProducts(tx, scope, targets.map((target) => target.productId));
  const locations = await repository.loadLocations(tx, scope, targets.map((target) => target.locationId));
  const lots = await repository.loadLots(tx, scope, targets.flatMap((target) => (target.lotId ? [target.lotId] : [])));
  return targets.map((target) => {
    const product = products.get(target.productId);
    if (!product) throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_FOUND', undefined, { productId: target.productId });
    if (product.type !== 'produto') throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_STOCKABLE', undefined, { productId: target.productId });
    const location = locations.get(target.locationId);
    if (!location) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND', undefined, { locationId: target.locationId });
    let lot: LedgerLotRow | null = null;
    if (target.lotId) {
      lot = lots.get(target.lotId) ?? null;
      if (!lot || lot.productId !== target.productId) throw new InventoryLedgerError('INVENTORY_LOT_NOT_FOUND', undefined, { lotId: target.lotId });
      if (!product.tracksLots) throw new InventoryLedgerError('INVENTORY_LOT_NOT_TRACKED', undefined, { productId: target.productId });
      if (options.refuseExpiredOn !== undefined && isExpired(lot.expiresOn, options.refuseExpiredOn)) {
        throw new InventoryLedgerError('INVENTORY_LOT_EXPIRED', 'O lote está vencido e não pode ser reservado para venda nem ordem de serviço. Escolha outro lote.',
          { productId: target.productId, locationId: target.locationId, lotId: target.lotId });
      }
    } else if (product.tracksLots) {
      throw new InventoryLedgerError('INVENTORY_LOT_REQUIRED', 'Este produto controla lote: informe o lote (a reserva e o bloqueio são por depósito e lote).', { productId: target.productId });
    }
    return { product, location, lot };
  });
}

/** 409 INVENTORY_INSUFFICIENT_STOCK com o disponível, o pedido e a próxima ação. */
export function insufficientHold(action: 'reservar' | 'bloquear', target: ResolvedHoldTarget, availableQtyMilli: number, requestedQtyMilli: number): InventoryLedgerError {
  const lotText = target.lot ? ` (lote ${target.lot.code})` : '';
  return new InventoryLedgerError(
    'INVENTORY_INSUFFICIENT_STOCK',
    `Disponível insuficiente para ${action} ${target.product.name}${lotText} no depósito ${target.location.code}: disponível ${formatQuantityBR(availableQtyMilli)}, `
      + `pedido ${formatQuantityBR(requestedQtyMilli)}. Reduza a quantidade, escolha outro depósito ou lance uma entrada.`,
    { productId: target.product.productId, locationId: target.location.id, lotId: target.lot?.id ?? null, availableQtyMilli, requestedQtyMilli },
  );
}

export const balanceKeyOf = (target: HoldTarget) => `${target.locationId}|${target.productId}|${target.lotId ?? ''}`;
