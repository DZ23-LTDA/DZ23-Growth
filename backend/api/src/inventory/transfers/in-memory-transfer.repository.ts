/**
 * F5-B4: transferências em memória (testes de serviço e app de teste). Mesmas regras do Postgres que importam para o
 * serviço: chave do pedido única por empresa, só rascunho muda, versão + 1, nada é apagado. O razão em memória
 * (`InMemoryStockLedgerRepository`, F5-B2) guarda os saldos; `inMemoryTransferBackend` junta os dois numa transação que
 * desfaz tudo se falhar.
 */
import { randomUUID } from 'node:crypto';

import { InventoryLedgerError } from '../ledger/index.js';

import type { InventoryScope, TransferItem, TransferStatus } from './transfer.types.js';
import type { NewTransferRow, TransferListFilter, TransferRepository, TransferRow } from './transfer.repository.js';

type Stored = TransferRow & { tenantId: string; companyId: string };

const same = (row: { tenantId: string; companyId: string }, scope: InventoryScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const clone = <T>(value: T): T => structuredClone(value);
const strip = (row: Stored): TransferRow => {
  const { tenantId: _tenant, companyId: _company, ...rest } = row;
  return clone(rest);
};

export class InMemoryTransferRepository implements TransferRepository<unknown> {
  private rows: Stored[] = [];
  private seq = 0;
  private readonly now: () => string;

  constructor(clock: { now?: () => string } = {}) {
    this.now = clock.now ?? (() => new Date(Date.UTC(2026, 11, 13, 13, 0, 0, this.seq)).toISOString());
  }

  /** Retrato para desfazer (a transação do backend em memória). */
  snapshot(): { rows: Stored[]; seq: number } {
    return { rows: clone(this.rows), seq: this.seq };
  }

  restore(snapshot: { rows: Stored[]; seq: number }): void {
    this.rows = snapshot.rows;
    this.seq = snapshot.seq;
  }

  all(scope: InventoryScope): TransferRow[] {
    return this.rows.filter((row) => same(row, scope)).map(strip);
  }

  async findByIdempotencyKey(_tx: unknown, scope: InventoryScope, idempotencyKey: string): Promise<TransferRow | null> {
    const row = this.rows.find((candidate) => same(candidate, scope) && candidate.idempotencyKey === idempotencyKey);
    return row ? strip(row) : null;
  }

  async insert(_tx: unknown, scope: InventoryScope, actorId: string, row: NewTransferRow): Promise<string> {
    if (this.rows.some((candidate) => same(candidate, scope) && candidate.idempotencyKey === row.idempotencyKey)) {
      throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { constraint: 'inventory_transfers_idempotency_key' });
    }
    const id = randomUUID();
    this.seq += 1;
    const items: TransferItem[] = row.items.map((item) => ({ id: randomUUID(), lineNo: item.lineNo, productId: item.productId, lotId: item.lotId, qtyMilli: item.qtyMilli }));
    this.rows.push({
      ...scope, id, fromLocationId: row.fromLocationId, toLocationId: row.toLocationId, status: 'rascunho', version: 1, reason: row.reason, items,
      createdAt: this.now(), createdBy: actorId, completedAt: null, completedBy: null, completedValueCents: null, cancelledAt: null, cancelledBy: null, cancelReason: null,
      idempotencyKey: row.idempotencyKey, requestSha256: row.requestSha256, completeIdempotencyKey: null,
    });
    return id;
  }

  async get(_tx: unknown, scope: InventoryScope, id: string): Promise<TransferRow | null> {
    const row = this.rows.find((candidate) => same(candidate, scope) && candidate.id === id.toLowerCase());
    return row ? strip(row) : null;
  }

  async lock(tx: unknown, scope: InventoryScope, id: string): Promise<TransferRow | null> {
    return this.get(tx, scope, id);
  }

  async markCompleted(_tx: unknown, scope: InventoryScope, actorId: string, id: string, change: { version: number; idempotencyKey: string; valueCents: number }): Promise<void> {
    const row = this.draft(scope, id, change.version);
    if (this.rows.some((candidate) => same(candidate, scope) && candidate.completeIdempotencyKey === change.idempotencyKey)) {
      throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { constraint: 'inventory_transfers_complete_key' });
    }
    Object.assign(row, {
      status: 'concluida' as TransferStatus, version: change.version, completedAt: this.now(), completedBy: actorId, completeIdempotencyKey: change.idempotencyKey,
      completedValueCents: change.valueCents,
    });
  }

  async markCancelled(_tx: unknown, scope: InventoryScope, actorId: string, id: string, change: { version: number; reason: string }): Promise<void> {
    const row = this.draft(scope, id, change.version);
    Object.assign(row, { status: 'cancelada' as TransferStatus, version: change.version, cancelledAt: this.now(), cancelledBy: actorId, cancelReason: change.reason });
  }

  async list(_tx: unknown, scope: InventoryScope, filter: TransferListFilter): Promise<{ rows: TransferRow[]; total: number }> {
    const visible = new Set(filter.locationIds.map((id) => id.toLowerCase()));
    const all = this.rows.filter((row) => same(row, scope) && visible.has(row.fromLocationId) && visible.has(row.toLocationId) && (!filter.status || row.status === filter.status))
      .sort((left, right) => (left.createdAt === right.createdAt ? (left.id < right.id ? 1 : -1) : left.createdAt < right.createdAt ? 1 : -1));
    return { rows: all.slice(filter.offset, filter.offset + filter.limit).map(strip), total: all.length };
  }

  async itemsOf(_tx: unknown, scope: InventoryScope, ids: readonly string[]): Promise<Map<string, TransferItem[]>> {
    return new Map(this.rows.filter((row) => same(row, scope) && ids.includes(row.id)).map((row) => [row.id, clone(row.items)]));
  }

  translateError(error: unknown): unknown {
    return error;
  }

  /** O banco recusa (gatilho de guarda) mudar o que não é rascunho e versão fora de sequência. */
  private draft(scope: InventoryScope, id: string, version: number): Stored {
    const row = this.rows.find((candidate) => same(candidate, scope) && candidate.id === id.toLowerCase());
    if (!row || row.status !== 'rascunho' || version !== row.version + 1) throw new Error('INVENTORY_TRANSFER_TRANSITION_INVALID');
    return row;
  }
}
