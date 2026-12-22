import { describe, expect, it } from 'vitest';

import { canPurchaseOrderTransition, isPurchaseOrderEditable, nextPurchaseOrderStatus } from '../api/src/purchases/orders/order-state.js';
import { PurchaseError } from '../api/src/purchases/purchases.errors.js';
import { PURCHASE_ORDER_STATUSES } from '../api/src/purchases/purchases.types.js';

import type { PurchaseOrderAction } from '../api/src/purchases/orders/order-state.js';
import type { PurchaseOrderStatus } from '../api/src/purchases/purchases.types.js';

/*
 * F5-C1: máquina de estados do pedido de compra (a mesma lista que o gatilho dz23_private.purchase_order_guard recusa no
 * banco; a integração prova o lado do Postgres).
 */
function codeOf(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return error instanceof PurchaseError ? error.code : `inesperado:${String(error)}`;
  }
}

const ALLOWED: Array<[PurchaseOrderStatus, PurchaseOrderStatus]> = [
  ['rascunho', 'aguardando_aprovacao'], ['rascunho', 'cancelado'],
  ['aguardando_aprovacao', 'aprovado'], ['aguardando_aprovacao', 'rascunho'], ['aguardando_aprovacao', 'cancelado'],
  ['aprovado', 'parcialmente_recebido'], ['aprovado', 'recebido'], ['aprovado', 'cancelado'],
  ['parcialmente_recebido', 'recebido'],
];

describe('F5-C1: estados do pedido de compra', () => {
  it('ações válidas levam ao estado seguinte', () => {
    expect(nextPurchaseOrderStatus('rascunho', 'submit')).toBe('aguardando_aprovacao');
    expect(nextPurchaseOrderStatus('aguardando_aprovacao', 'approve')).toBe('aprovado');
    expect(nextPurchaseOrderStatus('aguardando_aprovacao', 'reject')).toBe('rascunho');
    expect(nextPurchaseOrderStatus('rascunho', 'cancel')).toBe('cancelado');
    expect(nextPurchaseOrderStatus('aguardando_aprovacao', 'cancel')).toBe('cancelado');
    expect(nextPurchaseOrderStatus('aprovado', 'cancel')).toBe('cancelado');
    expect(nextPurchaseOrderStatus('aprovado', 'receive_partial')).toBe('parcialmente_recebido');
    expect(nextPurchaseOrderStatus('aprovado', 'receive_total')).toBe('recebido');
    expect(nextPurchaseOrderStatus('parcialmente_recebido', 'receive_partial')).toBe('parcialmente_recebido');
    expect(nextPurchaseOrderStatus('parcialmente_recebido', 'receive_total')).toBe('recebido');
  });

  it('transições proibidas: 409 PURCHASE_ORDER_STATUS_INVALID; parcialmente recebido não cancela (409 próprio)', () => {
    const refused: Array<[PurchaseOrderStatus, PurchaseOrderAction]> = [
      ['rascunho', 'approve'], ['rascunho', 'reject'], ['aprovado', 'approve'], ['aprovado', 'submit'], ['recebido', 'cancel'],
      ['cancelado', 'submit'], ['cancelado', 'approve'], ['recebido', 'receive_partial'], ['aguardando_aprovacao', 'submit'],
      ['rascunho', 'receive_total'],
    ];
    for (const [from, action] of refused) expect(codeOf(() => nextPurchaseOrderStatus(from, action)), `${from} ${action}`).toBe('PURCHASE_ORDER_STATUS_INVALID');
    expect(codeOf(() => nextPurchaseOrderStatus('parcialmente_recebido', 'cancel'))).toBe('PURCHASE_ORDER_PARTIALLY_RECEIVED');
  });

  it('a tabela de transições é exatamente a do gatilho do banco', () => {
    for (const from of PURCHASE_ORDER_STATUSES) {
      for (const to of PURCHASE_ORDER_STATUSES) {
        if (from === to) continue;
        const allowed = ALLOWED.some(([left, right]) => left === from && right === to);
        expect(canPurchaseOrderTransition(from, to), `${from} → ${to}`).toBe(allowed);
      }
    }
  });

  it('FIX-F5-O1: recebimento parcial repetido fica em parcialmente_recebido (coerente com nextPurchaseOrderStatus); nenhum outro estado "passa" para si mesmo', () => {
    expect(canPurchaseOrderTransition('parcialmente_recebido', 'parcialmente_recebido')).toBe(true);
    expect(nextPurchaseOrderStatus('parcialmente_recebido', 'receive_partial')).toBe('parcialmente_recebido');
    for (const status of PURCHASE_ORDER_STATUSES.filter((item) => item !== 'parcialmente_recebido')) {
      expect(canPurchaseOrderTransition(status, status), status).toBe(false);
    }
  });

  it('só o rascunho é editável', () => {
    expect(PURCHASE_ORDER_STATUSES.filter(isPurchaseOrderEditable)).toEqual(['rascunho']);
  });
});
