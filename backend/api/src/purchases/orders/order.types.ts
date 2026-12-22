import type { PurchaseOrder, PurchaseOrderEvent, PurchaseOrderStatus } from '../purchases.types.js';

/** O pedido como guardado: o que a API mostra mais as chaves de idempotência (nunca saem na resposta). */
export type PurchaseOrderRecord = PurchaseOrder & {
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  approvalIdempotencyKey: string | null;
  approvalPreviewHash: string | null;
};

/** Mudança de situação (com a versão nova); campos ausentes ficam como estão. */
export type PurchaseOrderStatusChange = {
  status: PurchaseOrderStatus;
  version: number;
  updatedBy: string;
  submittedAt?: string;
  submittedBy?: string;
  approvedAt?: string;
  approvedBy?: string;
  approvalIdempotencyKey?: string;
  approvalPreviewHash?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  cancelReason?: string;
};

export type PurchaseOrderListQuery = {
  status?: PurchaseOrderStatus;
  supplierPartyId?: string;
  /** "Só os seus": só os pedidos que a pessoa criou. */
  createdBy?: string;
  /** Unidades visíveis (pedido sem unidade sempre aparece); 'all' para quem vê a empresa inteira. */
  visibleBusinessUnitIds: readonly string[] | 'all';
  limit: number;
  offset: number;
};

export type PurchaseOrderListResult = {
  items: PurchaseOrderRecord[];
  total: number;
  /** Contagem por situação do que a pessoa vê (sem o filtro de situação), para as abas da tela. */
  counters: Record<PurchaseOrderStatus, number>;
};

export type PurchaseOrderEventRecord = PurchaseOrderEvent;

/** Violação de unicidade traduzida pelo repositório (a corrida que escapou cai no replay ou no 409). */
export class PurchaseRepositoryConflict extends Error {
  constructor(readonly kind: 'idempotency' | 'number' | 'quotation_supplier' | 'quotation_idempotency' | 'approval_rule') {
    super(`PURCHASE_REPOSITORY_CONFLICT:${kind}`);
    this.name = 'PurchaseRepositoryConflict';
  }
}
