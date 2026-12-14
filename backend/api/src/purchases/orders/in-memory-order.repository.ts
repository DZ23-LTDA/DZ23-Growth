import { PurchaseError } from '../purchases.errors.js';
import { PurchaseReceiptError } from '../receipts/receipt.errors.js';
import { emptyCounters } from './order.repository.js';
import { PurchaseRepositoryConflict } from './order.types.js';

import type { PurchaseOrderEvent, PurchaseOrderStatus, PurchaseScope } from '../purchases.types.js';
import type { PurchaseOrderRepository } from './order.repository.js';
import type { PurchaseOrderListQuery, PurchaseOrderListResult, PurchaseOrderRecord, PurchaseOrderStatusChange } from './order.types.js';

type Snapshot = { orders: Map<string, PurchaseOrderRecord>; events: PurchaseOrderEvent[]; sequences: Map<string, number> };

const scopeKey = (scope: PurchaseScope) => `${scope.tenantId}\u0000${scope.companyId}`;
const clone = <T>(value: T): T => structuredClone(value);
/** Ordem por código de caractere, como o Postgres compara uuid e texto ISO (sem regra de idioma). */
const cmp = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * F5-C1: pedidos em memória para os testes sem banco (mesmas regras de unicidade e de versão do Postgres; o histórico
 * é só inserção). A prova de RLS, gatilhos e travas está em `f5-compras.integration.test.ts`.
 */
export class InMemoryPurchaseOrderRepository implements PurchaseOrderRepository<unknown> {
  private orders = new Map<string, PurchaseOrderRecord & { scope: string }>();
  private events: Array<PurchaseOrderEvent & { scope: string }> = [];
  private sequences = new Map<string, number>();

  snapshot(): Snapshot {
    return { orders: clone(this.orders), events: clone(this.events), sequences: new Map(this.sequences) };
  }

  restore(snapshot: Snapshot): void {
    this.orders = clone(snapshot.orders) as Map<string, PurchaseOrderRecord & { scope: string }>;
    this.events = clone(snapshot.events) as Array<PurchaseOrderEvent & { scope: string }>;
    this.sequences = new Map(snapshot.sequences);
  }

  /** Para os testes: quantos eventos de um tipo o pedido tem. */
  eventsOf(orderId: string): PurchaseOrderEvent[] {
    return this.events.filter((event) => event.orderId === orderId).map(({ scope: _scope, ...event }) => clone(event));
  }

  async claimNumber(_tx: unknown, scope: PurchaseScope): Promise<number> {
    const key = `${scopeKey(scope)}\u0000pedido_compra`;
    const next = (this.sequences.get(key) ?? 1);
    this.sequences.set(key, next + 1);
    return next;
  }

  async find(_tx: unknown, scope: PurchaseScope, id: string): Promise<PurchaseOrderRecord | null> {
    const found = this.orders.get(id);
    return found && found.scope === scopeKey(scope) ? strip(found) : null;
  }

  async findByIdempotencyKey(_tx: unknown, scope: PurchaseScope, key: string, createdBy: string): Promise<PurchaseOrderRecord | null> {
    const found = [...this.orders.values()].find((order) => order.scope === scopeKey(scope) && order.createdBy === createdBy && order.idempotencyKey === key);
    return found ? strip(found) : null;
  }

  async listByQuotation(_tx: unknown, scope: PurchaseScope, quotationId: string): Promise<PurchaseOrderRecord[]> {
    return [...this.orders.values()]
      .filter((order) => order.scope === scopeKey(scope) && order.quotationId === quotationId)
      .sort((left, right) => cmp(left.number, right.number) || cmp(left.id, right.id))
      .map(strip);
  }

  async insert(_tx: unknown, scope: PurchaseScope, order: PurchaseOrderRecord): Promise<void> {
    const key = scopeKey(scope);
    const siblings = [...this.orders.values()].filter((item) => item.scope === key);
    if (order.idempotencyKey !== null && siblings.some((item) => item.createdBy === order.createdBy && item.idempotencyKey === order.idempotencyKey)) {
      throw new PurchaseRepositoryConflict('idempotency');
    }
    if (siblings.some((item) => item.number === order.number)) throw new PurchaseRepositoryConflict('number');
    if (order.quotationId !== null && siblings.some((item) => item.quotationId === order.quotationId && item.supplierPartyId === order.supplierPartyId)) {
      throw new PurchaseRepositoryConflict('quotation_supplier');
    }
    this.orders.set(order.id, { ...clone(order), scope: key });
  }

  async replaceDraft(_tx: unknown, scope: PurchaseScope, order: PurchaseOrderRecord, previousVersion: number): Promise<boolean> {
    const current = this.orders.get(order.id);
    if (!current || current.scope !== scopeKey(scope) || current.version !== previousVersion || current.status !== 'rascunho') return false;
    this.orders.set(order.id, { ...clone(order), scope: current.scope });
    return true;
  }

  async updateStatus(_tx: unknown, scope: PurchaseScope, id: string, change: PurchaseOrderStatusChange, previousVersion: number): Promise<boolean> {
    const current = this.orders.get(id);
    if (!current || current.scope !== scopeKey(scope) || current.version !== previousVersion) return false;
    this.orders.set(id, {
      ...current,
      status: change.status,
      version: change.version,
      updatedBy: change.updatedBy,
      ...(change.submittedAt !== undefined ? { submittedAt: change.submittedAt } : {}),
      ...(change.submittedBy !== undefined ? { submittedBy: change.submittedBy } : {}),
      ...(change.approvedAt !== undefined ? { approvedAt: change.approvedAt } : {}),
      ...(change.approvedBy !== undefined ? { approvedBy: change.approvedBy } : {}),
      ...(change.approvalIdempotencyKey !== undefined ? { approvalIdempotencyKey: change.approvalIdempotencyKey } : {}),
      ...(change.approvalPreviewHash !== undefined ? { approvalPreviewHash: change.approvalPreviewHash } : {}),
      ...(change.cancelledAt !== undefined ? { cancelledAt: change.cancelledAt } : {}),
      ...(change.cancelledBy !== undefined ? { cancelledBy: change.cancelledBy } : {}),
      ...(change.cancelReason !== undefined ? { cancelReason: change.cancelReason } : {}),
    });
    return true;
  }

  async list(_tx: unknown, scope: PurchaseScope, query: PurchaseOrderListQuery): Promise<PurchaseOrderListResult> {
    const visible = [...this.orders.values()].filter((order) => order.scope === scopeKey(scope)
      && (query.createdBy === undefined || order.createdBy === query.createdBy)
      && (query.visibleBusinessUnitIds === 'all' || order.businessUnitId === null || query.visibleBusinessUnitIds.includes(order.businessUnitId))
      && (query.supplierPartyId === undefined || order.supplierPartyId === query.supplierPartyId));
    const counters = emptyCounters();
    for (const order of visible) counters[order.status as PurchaseOrderStatus] += 1;
    const filtered = visible
      .filter((order) => query.status === undefined || order.status === query.status)
      .sort((left, right) => cmp(right.createdAt, left.createdAt) || cmp(right.id, left.id));
    return { items: filtered.slice(query.offset, query.offset + query.limit).map(strip), total: filtered.length, counters };
  }

  async insertEvent(_tx: unknown, scope: PurchaseScope, event: PurchaseOrderEvent): Promise<void> {
    this.events.push({ ...clone(event), scope: scopeKey(scope) });
  }

  /** F5-C2: em memória não há trava real (uma transação por vez na fila do backend); devolve o estado atual. */
  async lockForReceiving(_tx: unknown, scope: PurchaseScope, id: string): Promise<PurchaseOrderRecord | null> {
    return this.find(_tx, scope, id);
  }

  async addReceivedQty(_tx: unknown, scope: PurchaseScope, orderId: string, increments: ReadonlyArray<{ lineId: string; qtyMilli: number }>, _updatedBy: string): Promise<void> {
    const current = this.orders.get(orderId);
    // FIX-F5-O3b (B8): pedido inexistente (ou de outra empresa) → 404 igual ao inexistente, nunca "corrida".
    if (!current || current.scope !== scopeKey(scope)) throw new PurchaseError('PURCHASE_ORDER_NOT_FOUND');
    // Mesma regra do gatilho do banco (PURCHASE_ORDER_NOT_RECEIVABLE): só o pedido aprovado ou parcialmente recebido recebe
    // itens — com o código que o serviço de recebimento usa para a mesma condição.
    if (current.status !== 'aprovado' && current.status !== 'parcialmente_recebido') {
      throw new PurchaseReceiptError('PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', undefined, { status: current.status });
    }
    const lines = current.lines.map((line) => ({ ...line }));
    for (const item of increments) {
      const line = lines.find((candidate) => candidate.id === item.lineId);
      if (!line) throw new PurchaseError('PURCHASE_ORDER_CONCURRENT_UPDATE', undefined, { orderLineId: item.lineId });
      line.receivedQtyMilli += item.qtyMilli;
    }
    this.orders.set(orderId, { ...current, lines });
  }

  async listEvents(_tx: unknown, scope: PurchaseScope, orderId: string): Promise<PurchaseOrderEvent[]> {
    return this.events
      .filter((event) => event.scope === scopeKey(scope) && event.orderId === orderId)
      .sort((left, right) => cmp(left.occurredAt, right.occurredAt) || cmp(left.id, right.id))
      .map(({ scope: _scope, ...event }) => clone(event));
  }
}

function strip(order: PurchaseOrderRecord & { scope: string }): PurchaseOrderRecord {
  const { scope: _scope, ...rest } = order;
  return clone(rest);
}
