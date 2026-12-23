/** F7-B4: o mesmo contrato de `DrizzleOrdersRepository` em memória, para teste. Trava, RLS e concorrência só existem no Postgres. */
import { randomUUID } from 'node:crypto';

import type {
  MappingRecord, MarketplaceScope, OrderClaim, OrderEventRecord, OrderListQuery, OrderListResult, OrderPatch, OrderRecord, OrdersRepository, SignalInput, StoreInput, StorePatch, StoreRecord, SyncCursor,
} from './orders.repository.js';

type Scoped<T> = T & { scopeKey: string };
const keyOf = (scope: MarketplaceScope) => `${scope.tenantId}|${scope.companyId}`;
const defined = <T extends object>(patch: T): Partial<T> => Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<T>;

export class InMemoryOrdersRepository implements OrdersRepository<unknown> {
  private readonly storeRows = new Map<string, Scoped<StoreRecord>>();
  private readonly orderRows = new Map<string, Scoped<OrderRecord>>();
  private readonly eventRows: Array<OrderEventRecord & { orderId: string }> = [];
  private readonly deliveries = new Set<string>();
  private readonly mappingRows = new Map<string, MappingRecord & { storeId: string }>();
  private readonly cursors = new Map<string, SyncCursor>();

  async storeScope(storeId: string): Promise<MarketplaceScope | null> {
    const row = this.storeRows.get(storeId);
    if (!row || row.status === 'rascunho') return null;
    const [tenantId, companyId] = row.scopeKey.split('|') as [string, string];
    return { tenantId, companyId };
  }

  async stores(_tx: unknown, scope: MarketplaceScope): Promise<StoreRecord[]> {
    return [...this.storeRows.values()].filter((row) => row.scopeKey === keyOf(scope)).map((row) => ({ ...row }));
  }

  async storeById(_tx: unknown, scope: MarketplaceScope, id: string): Promise<StoreRecord | null> {
    const row = this.storeRows.get(id);
    return row?.scopeKey === keyOf(scope) ? { ...row } : null;
  }

  async saveStore(_tx: unknown, scope: MarketplaceScope, input: StoreInput): Promise<StoreRecord> {
    const existing = [...this.storeRows.values()].find((row) => row.scopeKey === keyOf(scope) && row.marketplace === input.marketplace && row.externalStoreId === input.externalStoreId);
    const row: Scoped<StoreRecord> = {
      id: randomUUID(), status: 'rascunho', importFrom: null, pausedUntil: null, lastErrorCode: null, tokenState: 'ok', tokenStartedAt: null, tokenConnectionRef: null, ...existing, ...input,
      salespersonId: input.salespersonId ?? null, scopeKey: keyOf(scope),
    };
    this.storeRows.set(row.id, row);
    return { ...row };
  }

  async updateStore(_tx: unknown, _scope: MarketplaceScope, id: string, patch: StorePatch): Promise<void> {
    const next = { ...this.storeRows.get(id)!, ...defined(patch) };
    if (next.status === 'ativa' && (!next.locationId || !next.importFrom)) throw new Error('marketplace_stores_active_location_check');
    this.storeRows.set(id, next);
  }

  private inStore(scope: MarketplaceScope, storeId: string): Array<Scoped<OrderRecord>> {
    return [...this.orderRows.values()].filter((row) => row.scopeKey === keyOf(scope) && row.storeId === storeId);
  }

  async signal(_tx: unknown, scope: MarketplaceScope, storeId: string, input: SignalInput): Promise<boolean> {
    const mine = this.inStore(scope, storeId);
    const row = mine.find((order) => order.externalId === input.externalId);
    if (!row && input.unknownLimit !== null && mine.filter((order) => order.externalUpdatedAt === null).length >= input.unknownLimit) return false;
    if (row) {
      if (row.processedSeq >= row.signalSeq) row.nextAttemptAt = input.dueAt;
      Object.assign(row, { signalSeq: row.signalSeq + 1, lastSignalAt: input.now, updatedAt: input.now });
    } else {
      const store = this.storeRows.get(storeId)!;
      const created: Scoped<OrderRecord> = {
        id: randomUUID(), scopeKey: keyOf(scope), storeId, marketplace: store.marketplace, storeName: store.displayName, externalId: input.externalId, state: 'recebido', attentionCode: null, attentionDetail: null,
        notices: [], orderStatus: null, paymentStatus: null, shippingStatus: null, currency: null, totalCents: null, snapshot: null, fingerprint: null, importedFingerprint: null, informedPayers: null, externalCreatedAt: null,
        externalUpdatedAt: null, paidAt: null, buyerExternalId: null, partyId: null, salesDocumentId: null, importedAt: null, resolvedKey: null, resolutionNote: null, resolvedBy: null, resolvedAt: null,
        signalSeq: 1, processedSeq: 0, lastSignalAt: input.now, nextAttemptAt: input.dueAt, attempts: 0, leaseToken: null, leaseExpiresAt: null, lastErrorCode: null, createdAt: input.now, updatedAt: input.now,
      };
      this.orderRows.set(created.id, created);
    }
    if (input.deliveryId === null) return true;
    const delivery = `${storeId}|${input.deliveryId}`;
    if (this.deliveries.has(delivery)) return false;
    this.deliveries.add(delivery);
    return true;
  }

  async claim(_tx: unknown, scope: MarketplaceScope, storeId: string, input: { now: Date; leaseMs: number; limit: number }): Promise<OrderClaim[]> {
    const leaseToken = randomUUID();
    return this.inStore(scope, storeId)
      .filter((row) => row.processedSeq < row.signalSeq && row.nextAttemptAt <= input.now && (row.leaseExpiresAt === null || row.leaseExpiresAt <= input.now))
      .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime()).slice(0, input.limit)
      .map((row) => {
        Object.assign(row, { leaseToken, leaseExpiresAt: new Date(input.now.getTime() + input.leaseMs) });
        return { order: { ...row }, leaseToken, claimedSeq: row.signalSeq };
      });
  }

  async release(_tx: unknown, _scope: MarketplaceScope, claims: readonly OrderClaim[], nextAttemptAt: Date): Promise<void> {
    for (const { order, leaseToken } of claims) {
      const row = this.orderRows.get(order.id);
      if (row?.leaseToken === leaseToken) Object.assign(row, { leaseToken: null, leaseExpiresAt: null, nextAttemptAt });
    }
  }

  async lockOrder(_tx: unknown, scope: MarketplaceScope, id: string): Promise<OrderRecord | null> {
    const row = this.orderRows.get(id);
    return row?.scopeKey === keyOf(scope) ? { ...row } : null;
  }

  async orderById(tx: unknown, scope: MarketplaceScope, id: string): Promise<OrderRecord | null> {
    return this.lockOrder(tx, scope, id);
  }

  async knownVersions(_tx: unknown, scope: MarketplaceScope, storeId: string, externalIds: readonly string[]): Promise<Map<string, { updatedAt: Date | null; fingerprint: string | null }>> {
    return new Map(this.inStore(scope, storeId).filter((row) => externalIds.includes(row.externalId)).map((row) => [row.externalId, { updatedAt: row.externalUpdatedAt, fingerprint: row.fingerprint }]));
  }

  async updateOrder(_tx: unknown, _scope: MarketplaceScope, id: string, patch: OrderPatch, now: Date): Promise<void> {
    Object.assign(this.orderRows.get(id)!, defined(patch), { updatedAt: now });
  }

  async addEvent(_tx: unknown, _scope: MarketplaceScope, order: { id: string }, event: OrderEventRecord): Promise<void> {
    this.eventRows.push({ ...event, orderId: order.id });
  }

  async events(_tx: unknown, _scope: MarketplaceScope, orderId: string): Promise<OrderEventRecord[]> {
    return this.eventRows.filter((row) => row.orderId === orderId).map(({ orderId: _orderId, ...event }) => event).reverse();
  }

  async list(_tx: unknown, scope: MarketplaceScope, query: OrderListQuery): Promise<OrderListResult> {
    const rank = (row: { createdAt: Date; id: string }) => `${row.createdAt.toISOString()}|${row.id}`;
    const all = [...this.orderRows.values()]
      .filter((row) => row.scopeKey === keyOf(scope) && (!query.state || row.state === query.state) && (!query.storeId || row.storeId === query.storeId) && (!query.cursor || rank(row) < rank(query.cursor)))
      .sort((a, b) => (rank(a) < rank(b) ? 1 : -1));
    const items = all.slice(0, query.limit).map((row) => ({ ...row }));
    const last = items.at(-1);
    return { items, next: all.length > query.limit && last ? { createdAt: last.createdAt, id: last.id } : null };
  }

  async requeueWaitingFor(tx: unknown, scope: MarketplaceScope, storeId: string, matchKey: string, now: Date): Promise<number> {
    const waiting = this.inStore(scope, storeId).filter((row) => row.state === 'precisa_atencao' && row.salesDocumentId === null
      && (row.snapshot?.items as Array<{ key: string | null }> | undefined)?.some((item) => item.key === matchKey));
    for (const row of waiting) await this.requeue(tx, scope, row.id, now);
    return waiting.length;
  }

  async requeue(_tx: unknown, scope: MarketplaceScope, id: string, now: Date): Promise<boolean> {
    const row = this.orderRows.get(id);
    if (row?.scopeKey !== keyOf(scope)) return false;
    Object.assign(row, { signalSeq: row.signalSeq + 1, nextAttemptAt: now, attempts: 0 });
    return true;
  }

  async mappings(_tx: unknown, scope: MarketplaceScope, storeId: string, keys?: readonly string[]): Promise<MappingRecord[]> {
    return [...this.mappingRows].filter(([key, row]) => key === `${keyOf(scope)}|${storeId}|${row.matchKey}` && (!keys || keys.includes(row.matchKey))).map(([, row]) => row);
  }

  async saveMapping(_tx: unknown, scope: MarketplaceScope, storeId: string, input: { matchKey: string; itemId: string; variantId: string | null }, actorId: string, now: Date): Promise<MappingRecord> {
    const key = `${keyOf(scope)}|${storeId}|${input.matchKey}`;
    const row = { id: this.mappingRows.get(key)?.id ?? randomUUID(), storeId, ...input, updatedAt: now, updatedBy: actorId };
    this.mappingRows.set(key, row);
    return row;
  }

  async cursor(_tx: unknown, _scope: MarketplaceScope, storeId: string): Promise<SyncCursor | null> {
    return this.cursors.get(storeId) ?? null;
  }

  async saveCursor(_tx: unknown, _scope: MarketplaceScope, storeId: string, cursor: SyncCursor): Promise<void> {
    this.cursors.set(storeId, { ...cursor });
  }
}
