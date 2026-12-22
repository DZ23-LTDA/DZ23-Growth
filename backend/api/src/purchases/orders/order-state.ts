import { PurchaseError } from '../purchases.errors.js';

import type { PurchaseOrderStatus } from '../purchases.types.js';

/**
 * F5-C1: máquina de estados do pedido de compra. A tabela de transições é a MESMA que o gatilho
 * `dz23_private.purchase_order_guard` aplica no banco (teste `purchase-order-state.test.ts` confere as duas listas):
 *
 *   rascunho ──submit──▶ aguardando_aprovacao ──approve──▶ aprovado ──receive_*──▶ parcialmente_recebido ──▶ recebido
 *      ▲                        │ reject                     │                          (C2)
 *      └────────────────────────┘                            └── cancel ──▶ cancelado (de rascunho, aguardando ou aprovado)
 *
 * Parcialmente recebido não cancela (409 PURCHASE_ORDER_PARTIALLY_RECEIVED): o que veio já entrou no estoque.
 */
export type PurchaseOrderAction = 'submit' | 'approve' | 'reject' | 'cancel' | 'receive_partial' | 'receive_total';

const TRANSITIONS: Readonly<Record<PurchaseOrderStatus, Partial<Record<PurchaseOrderAction, PurchaseOrderStatus>>>> = {
  rascunho: { submit: 'aguardando_aprovacao', cancel: 'cancelado' },
  aguardando_aprovacao: { approve: 'aprovado', reject: 'rascunho', cancel: 'cancelado' },
  aprovado: { cancel: 'cancelado', receive_partial: 'parcialmente_recebido', receive_total: 'recebido' },
  parcialmente_recebido: { receive_partial: 'parcialmente_recebido', receive_total: 'recebido' },
  recebido: {},
  cancelado: {},
};

export function nextPurchaseOrderStatus(from: PurchaseOrderStatus, action: PurchaseOrderAction): PurchaseOrderStatus {
  const next = TRANSITIONS[from]?.[action];
  if (next !== undefined) return next;
  if (from === 'parcialmente_recebido' && action === 'cancel') throw new PurchaseError('PURCHASE_ORDER_PARTIALLY_RECEIVED');
  throw new PurchaseError('PURCHASE_ORDER_STATUS_INVALID', undefined, { status: from, action });
}

/**
 * A situação `to` é alcançável a partir de `from` por alguma ação? Coerente com `nextPurchaseOrderStatus`: o recebimento
 * parcial repetido (parcialmente_recebido → parcialmente_recebido) vale; nenhum outro estado "passa" para si mesmo. O
 * gatilho do banco só confere MUDANÇA de situação (a mesma situação não é transição para ele).
 */
export function canPurchaseOrderTransition(from: PurchaseOrderStatus, to: PurchaseOrderStatus): boolean {
  return Object.values(TRANSITIONS[from] ?? {}).includes(to);
}

export function isPurchaseOrderEditable(status: PurchaseOrderStatus): boolean {
  return status === 'rascunho';
}
