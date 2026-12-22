/**
 * F5-B6: ficha técnica e ordens de produção em memória (testes de serviço e app de teste). Mesmas regras do Postgres que
 * importam para o serviço: chaves únicas por empresa, uma versão aberta por produto, versão imutável (só fecha uma vez),
 * componente ≠ produto, só rascunho → concluida | cancelada e concluida → estornada, versão + 1, nada é apagado. O razão em
 * memória (`InMemoryStockLedgerRepository`, F5-B2) guarda os saldos; `inMemoryProductionBackend` junta os dois numa
 * transação que desfaz tudo se falhar.
 */
import { randomUUID } from 'node:crypto';

import { InventoryLedgerError } from '../ledger/index.js';
import { InventoryProductionError } from './production.types.js';

import type { InventoryScope, ProductionOrderItem, ProductionStatus } from './production.types.js';
import type {
  BomRow, CompleteChange, NewBomRow, NewProductionOrderRow, ProductionOrderListFilter, ProductionOrderRow, ProductionRepository, ReverseChange,
} from './production.repository.js';

type Scoped<T> = T & { tenantId: string; companyId: string };

const same = (row: { tenantId: string; companyId: string }, scope: InventoryScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const clone = <T>(value: T): T => structuredClone(value);
function strip<T extends { tenantId: string; companyId: string }>(row: T): Omit<T, 'tenantId' | 'companyId'> {
  const { tenantId: _tenant, companyId: _company, ...rest } = row;
  return clone(rest);
}
const previousDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

export class InMemoryProductionRepository implements ProductionRepository<unknown> {
  private boms: Array<Scoped<BomRow>> = [];
  private orders: Array<Scoped<ProductionOrderRow>> = [];
  private seq = 0;
  private readonly now: () => string;

  constructor(clock: { now?: () => string } = {}) {
    this.now = clock.now ?? (() => new Date(Date.UTC(2026, 11, 13, 13, 0, 0, this.seq)).toISOString());
  }

  /** Retrato para desfazer (a transação do backend em memória). */
  snapshot(): { boms: Array<Scoped<BomRow>>; orders: Array<Scoped<ProductionOrderRow>>; seq: number } {
    return { boms: clone(this.boms), orders: clone(this.orders), seq: this.seq };
  }

  restore(snapshot: { boms: Array<Scoped<BomRow>>; orders: Array<Scoped<ProductionOrderRow>>; seq: number }): void {
    this.boms = snapshot.boms;
    this.orders = snapshot.orders;
    this.seq = snapshot.seq;
  }

  allBoms(scope: InventoryScope): BomRow[] {
    return this.boms.filter((row) => same(row, scope)).map(strip);
  }

  allOrders(scope: InventoryScope): ProductionOrderRow[] {
    return this.orders.filter((row) => same(row, scope)).map(strip);
  }

  async lockBomWrites(): Promise<void> {
    // Em memória tudo roda em série.
  }

  async findBomByIdempotencyKey(_tx: unknown, scope: InventoryScope, idempotencyKey: string): Promise<BomRow | null> {
    const row = this.boms.find((candidate) => same(candidate, scope) && candidate.idempotencyKey === idempotencyKey);
    return row ? strip(row) : null;
  }

  async openBom(_tx: unknown, scope: InventoryScope, productId: string): Promise<BomRow | null> {
    const row = this.boms.find((candidate) => same(candidate, scope) && candidate.productId === productId.toLowerCase() && candidate.validTo === null);
    return row ? strip(row) : null;
  }

  async closeBom(_tx: unknown, scope: InventoryScope, _actorId: string, bomId: string, validTo: string): Promise<void> {
    const row = this.boms.find((candidate) => same(candidate, scope) && candidate.id === bomId);
    if (!row || row.validTo !== null || validTo < previousDay(row.validFrom)) throw new Error('INVENTORY_BOM_TRANSITION_INVALID');
    row.validTo = validTo;
  }

  async insertBom(_tx: unknown, scope: InventoryScope, actorId: string, row: NewBomRow): Promise<string> {
    if (this.boms.some((candidate) => same(candidate, scope) && (candidate.idempotencyKey === row.idempotencyKey
      || (candidate.productId === row.productId && (candidate.version === row.version || candidate.validTo === null))))) {
      throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { constraint: 'inventory_bills_of_materials' });
    }
    if (row.items.some((item) => item.productId === row.productId)) throw new InventoryProductionError('BOM_SELF_REFERENCE');
    const id = randomUUID();
    this.seq += 1;
    this.boms.push({
      ...scope, id, productId: row.productId, version: row.version, validFrom: row.validFrom, validTo: null, notes: row.notes,
      items: row.items.map((item) => ({ id: randomUUID(), lineNo: item.lineNo, productId: item.productId, factor4: item.factor4 })),
      createdAt: this.now(), createdBy: actorId, idempotencyKey: row.idempotencyKey, requestSha256: row.requestSha256,
    });
    return id;
  }

  async getBom(_tx: unknown, scope: InventoryScope, id: string): Promise<BomRow | null> {
    const row = this.boms.find((candidate) => same(candidate, scope) && candidate.id === id.toLowerCase());
    return row ? strip(row) : null;
  }

  async listBoms(_tx: unknown, scope: InventoryScope, filter: { productId?: string; limit: number; offset: number }): Promise<{ rows: BomRow[]; total: number }> {
    const all = this.boms.filter((row) => same(row, scope) && (filter.productId === undefined || row.productId === filter.productId.toLowerCase()))
      .sort((left, right) => (left.productId !== right.productId ? (left.productId < right.productId ? -1 : 1)
        : left.version !== right.version ? right.version - left.version : left.id < right.id ? 1 : -1));
    return { rows: all.slice(filter.offset, filter.offset + filter.limit).map(strip), total: all.length };
  }

  async vigentBom(_tx: unknown, scope: InventoryScope, productId: string, date: string): Promise<BomRow | null> {
    const row = this.boms.filter((candidate) => same(candidate, scope) && candidate.productId === productId.toLowerCase() && candidate.validFrom <= date
      && (candidate.validTo === null || candidate.validTo >= date))
      .sort((left, right) => (left.validFrom !== right.validFrom ? (left.validFrom < right.validFrom ? 1 : -1) : right.version - left.version))[0];
    return row ? strip(row) : null;
  }

  async activeEdges(_tx: unknown, scope: InventoryScope, date: string): Promise<Array<{ productId: string; componentId: string }>> {
    return this.boms.filter((row) => same(row, scope) && (row.validTo === null || (row.validTo >= row.validFrom && row.validTo >= date)))
      .flatMap((row) => row.items.map((item) => ({ productId: row.productId, componentId: item.productId })));
  }

  async findOrderByIdempotencyKey(_tx: unknown, scope: InventoryScope, idempotencyKey: string): Promise<ProductionOrderRow | null> {
    const row = this.orders.find((candidate) => same(candidate, scope) && candidate.idempotencyKey === idempotencyKey);
    return row ? strip(row) : null;
  }

  async insertOrder(_tx: unknown, scope: InventoryScope, actorId: string, row: NewProductionOrderRow): Promise<string> {
    if (this.orders.some((candidate) => same(candidate, scope) && candidate.idempotencyKey === row.idempotencyKey)) {
      throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { constraint: 'production_orders_idempotency_key' });
    }
    const id = randomUUID();
    this.seq += 1;
    const items: ProductionOrderItem[] = row.items.map((item) => ({
      id: randomUUID(), lineNo: item.lineNo, productId: item.productId, factor4: item.factor4, qtyMilli: item.qtyMilli, roundedToZero: item.qtyMilli === 0,
    }));
    this.orders.push({
      ...scope, id, productId: row.productId, bomId: row.bomId, locationId: row.locationId, qtyMilli: row.qtyMilli, outputLot: row.outputLot, status: 'rascunho',
      version: 1, reason: row.reason, items, createdAt: this.now(), createdBy: actorId, completedAt: null, completedBy: null, extraCostCents: null,
      consumedValueCents: null, outputValueCents: null, cancelledAt: null, cancelledBy: null, cancelReason: null, reversedAt: null, reversedBy: null,
      reverseReason: null, reversedOutputValueCents: null, reversedConsumedValueCents: null, reverseCostDifferenceCents: null,
      idempotencyKey: row.idempotencyKey, requestSha256: row.requestSha256, completeIdempotencyKey: null, completeRequestSha256: null,
      reverseIdempotencyKey: null, reverseRequestSha256: null,
    });
    return id;
  }

  async getOrder(_tx: unknown, scope: InventoryScope, id: string): Promise<ProductionOrderRow | null> {
    const row = this.orders.find((candidate) => same(candidate, scope) && candidate.id === id.toLowerCase());
    return row ? strip(row) : null;
  }

  async lockOrder(tx: unknown, scope: InventoryScope, id: string): Promise<ProductionOrderRow | null> {
    return this.getOrder(tx, scope, id);
  }

  async markCompleted(_tx: unknown, scope: InventoryScope, actorId: string, id: string, change: CompleteChange): Promise<void> {
    const row = this.transition(scope, id, 'rascunho', change.version);
    if (this.orders.some((candidate) => same(candidate, scope) && candidate.completeIdempotencyKey === change.idempotencyKey)) {
      throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { constraint: 'production_orders_complete_key' });
    }
    if (change.outputValueCents !== change.consumedValueCents + change.extraCostCents) throw new Error('production_orders_completed_check');
    Object.assign(row, {
      status: 'concluida' as ProductionStatus, version: change.version, completedAt: this.now(), completedBy: actorId, completeIdempotencyKey: change.idempotencyKey,
      completeRequestSha256: change.requestSha256, extraCostCents: change.extraCostCents, consumedValueCents: change.consumedValueCents,
      outputValueCents: change.outputValueCents,
    });
  }

  async markCancelled(_tx: unknown, scope: InventoryScope, actorId: string, id: string, change: { version: number; reason: string }): Promise<void> {
    const row = this.transition(scope, id, 'rascunho', change.version);
    Object.assign(row, { status: 'cancelada' as ProductionStatus, version: change.version, cancelledAt: this.now(), cancelledBy: actorId, cancelReason: change.reason });
  }

  async markReversed(_tx: unknown, scope: InventoryScope, actorId: string, id: string, change: ReverseChange): Promise<void> {
    const row = this.transition(scope, id, 'concluida', change.version);
    if (this.orders.some((candidate) => same(candidate, scope) && candidate.reverseIdempotencyKey === change.idempotencyKey)) {
      throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { constraint: 'production_orders_reverse_key' });
    }
    if (change.consumedValueCents !== row.consumedValueCents) throw new Error('production_orders_reversed_check');
    Object.assign(row, {
      status: 'estornada' as ProductionStatus, version: change.version, reversedAt: this.now(), reversedBy: actorId, reverseIdempotencyKey: change.idempotencyKey,
      reverseRequestSha256: change.requestSha256, reverseReason: change.reason, reversedOutputValueCents: change.outputValueCents,
      reversedConsumedValueCents: change.consumedValueCents, reverseCostDifferenceCents: change.costDifferenceCents,
    });
  }

  async listOrders(_tx: unknown, scope: InventoryScope, filter: ProductionOrderListFilter): Promise<{ rows: ProductionOrderRow[]; total: number }> {
    const visible = new Set(filter.locationIds.map((id) => id.toLowerCase()));
    const all = this.orders.filter((row) => same(row, scope) && visible.has(row.locationId) && (!filter.status || row.status === filter.status))
      .sort((left, right) => (left.createdAt === right.createdAt ? (left.id < right.id ? 1 : -1) : left.createdAt < right.createdAt ? 1 : -1));
    return { rows: all.slice(filter.offset, filter.offset + filter.limit).map(strip), total: all.length };
  }

  translateError(error: unknown): unknown {
    return error;
  }

  /** O banco recusa (gatilho de guarda) transição fora do caminho e versão fora de sequência. */
  private transition(scope: InventoryScope, id: string, from: ProductionStatus, version: number): Scoped<ProductionOrderRow> {
    const row = this.orders.find((candidate) => same(candidate, scope) && candidate.id === id.toLowerCase());
    if (!row || row.status !== from || version !== row.version + 1) throw new Error('PRODUCTION_ORDER_TRANSITION_INVALID');
    return row;
  }
}
