/**
 * F5-B5: inventário em memória (testes de serviço e app de teste). Mesmas regras do Postgres que importam para o serviço:
 * chave da abertura e da aprovação únicas, um ativo por depósito, transições com versão + 1, a contagem de uma linha é
 * gravada uma vez, uma recontagem por linha, nada é apagado. A MARCA do razão é a posição do razão em memória (quantos
 * movimentos a empresa tinha): um movimento está "entre o snapshot e a contagem" quando a posição dele fica entre as duas
 * marcas — o equivalente, sem concorrência, do `pg_visible_in_snapshot` do Postgres.
 */
import { randomUUID } from 'node:crypto';

import { InventoryLedgerError } from '../ledger/index.js';
import { compareCountItems } from './count.repository.js';
import { InventoryCountError } from './count.types.js';

import type { InMemoryStockLedgerRepository } from '../ledger/index.js';
import type {
  ApproverCandidate, CountDeltaQuery, CountItemRow, CountListFilter, CountRepository, CountRow, CountSnapshot, NewCountItem, NewCountRow,
} from './count.repository.js';
import type { CountStatus, InventoryScope } from './count.types.js';

type Stored = CountRow & { tenantId: string; companyId: string };
type State = { rows: Stored[]; seq: number };

const same = (row: { tenantId: string; companyId: string }, scope: InventoryScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const clone = <T>(value: T): T => structuredClone(value);
const ACTIVE: readonly CountStatus[] = ['aberta', 'contando', 'em_revisao'];
const TRANSITIONS: Readonly<Record<CountStatus, readonly CountStatus[]>> = {
  aberta: ['contando', 'cancelada'],
  contando: ['contando', 'em_revisao', 'cancelada'],
  em_revisao: ['em_revisao', 'aprovada', 'cancelada'],
  aprovada: [],
  cancelada: [],
};

export class InMemoryCountRepository implements CountRepository<unknown> {
  private state: State = { rows: [], seq: 0 };
  private readonly now: () => string;
  private candidates: ApproverCandidate[] = [];

  constructor(private readonly ledger: InMemoryStockLedgerRepository, clock: { now?: () => string } = {}) {
    this.now = clock.now ?? (() => new Date(Date.UTC(2026, 11, 13, 13, 0, 0, this.state.seq)).toISOString());
  }

  /** Retrato para desfazer (a transação do backend em memória). */
  snapshot(): State {
    return clone(this.state);
  }

  restore(snapshot: State): void {
    this.state = snapshot;
  }

  /** Candidatos a aprovador (teste). */
  seedApproverCandidates(candidates: ApproverCandidate[]): void {
    this.candidates = clone(candidates);
  }

  async captureSnapshot(_tx: unknown, scope: InventoryScope, locationId: string, productIds: readonly string[] | null): Promise<CountSnapshot> {
    const products = productIds === null ? null : new Set(productIds.map((id) => id.toLowerCase()));
    const rows = this.ledger.balanceRows(scope)
      .filter((row) => row.locationId === locationId.toLowerCase() && (products === null || products.has(row.productId)))
      .map((row) => ({ productId: row.productId, lotId: row.lotId, onHandMilli: row.onHandMilli }));
    return { mark: this.mark(scope), rows };
  }

  async findByIdempotencyKey(_tx: unknown, scope: InventoryScope, idempotencyKey: string): Promise<CountRow | null> {
    const row = this.state.rows.find((candidate) => same(candidate, scope) && candidate.idempotencyKey === idempotencyKey);
    return row ? strip(row) : null;
  }

  async findActiveByLocation(_tx: unknown, scope: InventoryScope, locationId: string): Promise<string | null> {
    return this.state.rows.find((row) => same(row, scope) && row.locationId === locationId.toLowerCase() && ACTIVE.includes(row.status))?.id ?? null;
  }

  async insert(_tx: unknown, scope: InventoryScope, actorId: string, row: NewCountRow): Promise<string> {
    if (this.state.rows.some((candidate) => same(candidate, scope) && candidate.idempotencyKey === row.idempotencyKey)) {
      throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { constraint: 'inventory_counts_idempotency_key' });
    }
    if (this.state.rows.some((candidate) => same(candidate, scope) && candidate.locationId === row.locationId && ACTIVE.includes(candidate.status))) {
      throw new InventoryCountError('INVENTORY_COUNT_LOCATION_BUSY');
    }
    const id = randomUUID();
    const at = this.tick();
    const items: CountItemRow[] = row.lines.map((line) => ({
      id: randomUUID(), countId: id, lineKey: line.lineKey, productId: line.productId, lotId: line.lotId, newLot: null, snapshotQtyMilli: line.snapshotQtyMilli,
      countedQtyMilli: null, countedBy: null, countedAt: null, countedMark: null, recountOf: null, createdAt: at, createdBy: actorId,
    }));
    this.state.rows.push({
      ...scope, id, locationId: row.locationId, status: 'aberta', blind: row.blind, version: 1, productIds: row.productIds ? [...row.productIds] : null, reason: row.reason,
      openedAt: at, createdBy: actorId, closedAt: null, closedBy: null, approvedAt: null, approvedBy: null, selfApproved: null, approvedShortageCents: null,
      approvedSurplusCents: null, cancelledAt: null, cancelledBy: null, cancelReason: null, snapshotMark: row.snapshotMark, idempotencyKey: row.idempotencyKey,
      requestSha256: row.requestSha256, approveIdempotencyKey: null, approvePreviewHash: null, items,
    });
    return id;
  }

  async get(_tx: unknown, scope: InventoryScope, id: string): Promise<CountRow | null> {
    const row = this.find(scope, id);
    return row ? strip(row) : null;
  }

  async lock(tx: unknown, scope: InventoryScope, id: string): Promise<CountRow | null> {
    return this.get(tx, scope, id);
  }

  async markCounted(_tx: unknown, scope: InventoryScope, actorId: string, itemId: string, qtyMilli: number): Promise<boolean> {
    const item = this.state.rows.filter((row) => same(row, scope)).flatMap((row) => row.items).find((candidate) => candidate.id === itemId);
    if (!item || item.countedQtyMilli !== null) return false;
    this.assertActive(scope, item.countId);
    Object.assign(item, { countedQtyMilli: qtyMilli, countedBy: actorId, countedAt: this.tick(), countedMark: this.mark(scope) });
    return true;
  }

  async insertItem(_tx: unknown, scope: InventoryScope, actorId: string, item: NewCountItem): Promise<string> {
    const row = this.assertActive(scope, item.countId);
    if (item.recountOf !== null && row.items.some((candidate) => candidate.recountOf === item.recountOf)) throw new InventoryCountError('INVENTORY_COUNT_RECOUNT_STALE');
    if (item.recountOf === null && row.items.some((candidate) => candidate.recountOf === null && candidate.lineKey === item.lineKey)) {
      throw new InventoryCountError('INVENTORY_COUNT_LINE_ALREADY_COUNTED');
    }
    const id = randomUUID();
    const at = this.tick();
    row.items.push({
      id, countId: item.countId, lineKey: item.lineKey, productId: item.productId, lotId: item.lotId, newLot: item.newLot ? { ...item.newLot } : null,
      snapshotQtyMilli: item.snapshotQtyMilli, countedQtyMilli: item.countedQtyMilli, countedBy: actorId, countedAt: at, countedMark: this.mark(scope), recountOf: item.recountOf,
      createdAt: at, createdBy: actorId,
    });
    return id;
  }

  async advance(_tx: unknown, scope: InventoryScope, actorId: string, id: string, change: { version: number; status: CountStatus; closing: boolean }): Promise<void> {
    const row = this.transition(scope, id, change.status, change.version);
    Object.assign(row, { status: change.status, version: change.version, ...(change.closing ? { closedAt: this.tick(), closedBy: actorId } : {}) });
  }

  async markApproved(_tx: unknown, scope: InventoryScope, actorId: string, id: string, change: {
    version: number; idempotencyKey: string; previewHash: string; shortageCents: number; surplusCents: number; selfApproved: boolean;
  }): Promise<void> {
    if (this.state.rows.some((candidate) => same(candidate, scope) && candidate.approveIdempotencyKey === change.idempotencyKey)) {
      throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { constraint: 'inventory_counts_approve_key' });
    }
    const row = this.transition(scope, id, 'aprovada', change.version);
    Object.assign(row, {
      status: 'aprovada' as CountStatus, version: change.version, approvedAt: this.tick(), approvedBy: actorId, approveIdempotencyKey: change.idempotencyKey,
      approvePreviewHash: change.previewHash, approvedShortageCents: change.shortageCents, approvedSurplusCents: change.surplusCents, selfApproved: change.selfApproved,
    });
  }

  async markCancelled(_tx: unknown, scope: InventoryScope, actorId: string, id: string, change: { version: number; reason: string }): Promise<void> {
    const row = this.transition(scope, id, 'cancelada', change.version);
    Object.assign(row, { status: 'cancelada' as CountStatus, version: change.version, cancelledAt: this.tick(), cancelledBy: actorId, cancelReason: change.reason });
  }

  async movementDeltas(_tx: unknown, scope: InventoryScope, locationId: string, queries: readonly CountDeltaQuery[]): Promise<Map<string, number>> {
    const movements = this.ledger.movements(scope);
    const map = new Map<string, number>();
    for (const query of queries) {
      const from = Number(query.fromMark);
      const to = Number(query.toMark);
      const delta = movements.slice(from, Math.max(from, to))
        .filter((movement) => movement.locationId === locationId.toLowerCase() && movement.productId === query.productId && movement.lotId === query.lotId)
        .reduce((sum, movement) => sum + movement.qtyMilli, 0);
      map.set(query.key, delta);
    }
    return map;
  }

  async list(_tx: unknown, scope: InventoryScope, filter: CountListFilter): Promise<{ rows: CountRow[]; total: number }> {
    const visible = new Set(filter.locationIds.map((id) => id.toLowerCase()));
    const all = this.state.rows.filter((row) => same(row, scope) && visible.has(row.locationId) && (!filter.status || row.status === filter.status))
      .sort((left, right) => (left.openedAt === right.openedAt ? (left.id < right.id ? 1 : -1) : left.openedAt < right.openedAt ? 1 : -1));
    return { rows: all.slice(filter.offset, filter.offset + filter.limit).map((row) => ({ ...strip(row), items: [] })), total: all.length };
  }

  async approverCandidates(): Promise<ApproverCandidate[]> {
    return clone(this.candidates);
  }

  translateError(error: unknown): unknown {
    return error;
  }

  private mark(scope: InventoryScope): string {
    return String(this.ledger.movements(scope).length);
  }

  private tick(): string {
    this.state.seq += 1;
    return this.now();
  }

  private find(scope: InventoryScope, id: string): Stored | undefined {
    return this.state.rows.find((candidate) => same(candidate, scope) && candidate.id === id.toLowerCase());
  }

  /** O gatilho do banco recusa linha nova ou contagem em inventário que não está ativo. */
  private assertActive(scope: InventoryScope, countId: string): Stored {
    const row = this.find(scope, countId);
    if (!row || !ACTIVE.includes(row.status)) throw new Error('INVENTORY_COUNT_ITEM_COUNT_CLOSED');
    return row;
  }

  /** O gatilho de guarda recusa transição fora do plano e versão fora de sequência. */
  private transition(scope: InventoryScope, id: string, status: CountStatus, version: number): Stored {
    const row = this.find(scope, id);
    if (!row || !TRANSITIONS[row.status].includes(status) || version !== row.version + 1) throw new Error('INVENTORY_COUNT_TRANSITION_INVALID');
    return row;
  }
}

function strip(row: Stored): CountRow {
  const { tenantId: _tenant, companyId: _company, ...rest } = row;
  const copy = clone(rest);
  copy.items.sort(compareCountItems);
  return copy;
}
