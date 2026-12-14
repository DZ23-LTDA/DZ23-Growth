/**
 * F5-B4: reserva e bloqueio em memória (testes de serviço e app de teste). Mesmas regras do Postgres que importam para o
 * serviço: `reservado + bloqueado ≤ em mãos` (o CHECK da F5-B1), uma reserva ATIVA por linha do dono (o índice único
 * parcial), uma liberação por bloqueio (o UNIQUE de `releases_block_id`), chave de bloqueio única, reserva fechada não
 * volta. `transaction(work)` desfaz tudo se `work` falhar (o ROLLBACK). Sem trava real (uma operação por vez).
 *
 * Os saldos daqui são SÓ deste repositório (semeados pelo teste): o razão em memória da F5-B2 tem o seu próprio estado.
 * A interação reserva/bloqueio × `post` do razão é provada no Postgres (`f5-transferencias.integration.test.ts`).
 */
import { randomUUID } from 'node:crypto';

import { InventoryLedgerError } from '../ledger/index.js';

import type { LedgerLocationRow, LedgerLotRow, LedgerProductRow, LocationKey } from '../ledger/index.js';
import type {
  BlockListFilter, BlockRow, HoldBalanceRow, InventoryHoldRepository, NewBlockRow, NewReservationRow, OwnerSelector, ReservationListFilter, ReservationRow,
} from './reservation.repository.js';
import type { InventoryScope } from './reservation.types.js';

type Scoped<T> = T & { tenantId: string; companyId: string };

interface State {
  products: Array<Scoped<LedgerProductRow>>;
  locations: Array<Scoped<LedgerLocationRow>>;
  lots: Array<Scoped<LedgerLotRow>>;
  balances: Array<Scoped<HoldBalanceRow>>;
  reservations: Array<Scoped<ReservationRow>>;
  blocks: Array<Scoped<BlockRow>>;
}

const same = (row: { tenantId: string; companyId: string }, scope: InventoryScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const clone = <T>(value: T): T => structuredClone(value);
const strip = <T extends { tenantId: string; companyId: string }>(row: T): Omit<T, 'tenantId' | 'companyId'> => {
  const { tenantId: _tenant, companyId: _company, ...rest } = row;
  return clone(rest);
};
const ownerMatches = (row: ReservationRow, owner: OwnerSelector) => row.ownerKind === owner.kind && row.ownerId === owner.id
  && (owner.lineId === undefined || row.ownerLineId === owner.lineId);
const byCreatedDesc = (left: { createdAt: string; id: string }, right: { createdAt: string; id: string }) =>
  (left.createdAt === right.createdAt ? (left.id < right.id ? 1 : -1) : left.createdAt < right.createdAt ? 1 : -1);

export interface InMemoryHoldClock {
  /** Instante gravado (ISO). Padrão: contador fixo crescente (determinístico). */
  now?: () => string;
}

export class InMemoryInventoryHoldRepository implements InventoryHoldRepository<unknown> {
  private state: State = { products: [], locations: [], lots: [], balances: [], reservations: [], blocks: [] };
  private seq = 0;
  private readonly now: () => string;

  constructor(clock: InMemoryHoldClock = {}) {
    this.now = clock.now ?? (() => new Date(Date.UTC(2026, 11, 13, 12, 0, 0, this.seq)).toISOString());
  }

  async transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
    const snapshot = clone(this.state);
    const seq = this.seq;
    try {
      return await work(undefined);
    } catch (error) {
      this.state = snapshot;
      this.seq = seq;
      throw error;
    }
  }

  /* ---- semeio e leitura de apoio (testes) ---- */

  seedProduct(scope: InventoryScope, product: Partial<LedgerProductRow> & { productId: string; name?: string }): void {
    this.state.products.push({
      ...scope, productId: product.productId.toLowerCase(), itemId: (product.itemId ?? product.productId).toLowerCase(), variantId: product.variantId ?? null,
      type: product.type ?? 'produto', name: product.name ?? 'Produto SINTETICO', tracksLots: product.tracksLots ?? false, tracksExpiry: product.tracksExpiry ?? false,
    });
  }

  seedLocation(scope: InventoryScope, location: Partial<LedgerLocationRow> & { id: string; code: string }): void {
    this.state.locations.push({
      ...scope, id: location.id.toLowerCase(), code: location.code, businessUnitId: location.businessUnitId?.toLowerCase() ?? null, active: location.active ?? true,
      isDefaultForSales: location.isDefaultForSales ?? false,
    });
  }

  seedLot(scope: InventoryScope, lot: Partial<LedgerLotRow> & { id: string; productId: string; code: string }): void {
    this.state.lots.push({
      ...scope, id: lot.id.toLowerCase(), productId: lot.productId.toLowerCase(), code: lot.code, expiresOn: lot.expiresOn ?? null, manufacturedOn: lot.manufacturedOn ?? null,
      supplierPartyId: lot.supplierPartyId ?? null,
    });
  }

  /** Em mãos de um depósito × lote (o razão gravaria). */
  seedOnHand(scope: InventoryScope, key: LocationKey, onHandMilli: number): void {
    const existing = this.state.balances.find((row) => same(row, scope) && row.locationId === key.locationId.toLowerCase()
      && row.productId === key.productId.toLowerCase() && row.lotId === (key.lotId?.toLowerCase() ?? null));
    if (existing) {
      existing.onHandMilli = onHandMilli;
      return;
    }
    this.state.balances.push({
      ...scope, id: randomUUID(), locationId: key.locationId.toLowerCase(), productId: key.productId.toLowerCase(), lotId: key.lotId?.toLowerCase() ?? null,
      onHandMilli, reservedMilli: 0, blockedMilli: 0,
    });
  }

  deactivateLocation(scope: InventoryScope, locationId: string): void {
    const location = this.state.locations.find((row) => same(row, scope) && row.id === locationId.toLowerCase());
    if (location) location.active = false;
  }

  balanceRows(scope: InventoryScope): HoldBalanceRow[] {
    return this.state.balances.filter((row) => same(row, scope)).map(strip);
  }

  reservationRows(scope: InventoryScope): ReservationRow[] {
    return this.state.reservations.filter((row) => same(row, scope)).map(strip);
  }

  blockRows(scope: InventoryScope): BlockRow[] {
    return this.state.blocks.filter((row) => same(row, scope)).map(strip);
  }

  /* ---- porta ---- */

  async loadProducts(_tx: unknown, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>> {
    const wanted = new Set(productIds.map((id) => id.toLowerCase()));
    return new Map(this.state.products.filter((row) => same(row, scope) && wanted.has(row.productId)).map((row) => [row.productId, strip(row)]));
  }

  async loadLocations(_tx: unknown, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>> {
    const wanted = new Set(locationIds.map((id) => id.toLowerCase()));
    return new Map(this.state.locations.filter((row) => same(row, scope) && wanted.has(row.id)).map((row) => [row.id, strip(row)]));
  }

  async loadLots(_tx: unknown, scope: InventoryScope, lotIds: readonly string[]): Promise<Map<string, LedgerLotRow>> {
    const wanted = new Set(lotIds.map((id) => id.toLowerCase()));
    return new Map(this.state.lots.filter((row) => same(row, scope) && wanted.has(row.id)).map((row) => [row.id, strip(row)]));
  }

  async allLocations(_tx: unknown, scope: InventoryScope): Promise<LedgerLocationRow[]> {
    return this.state.locations.filter((row) => same(row, scope))
      .sort((left, right) => (left.businessUnitId ?? '').localeCompare(right.businessUnitId ?? '') || left.code.localeCompare(right.code) || left.id.localeCompare(right.id))
      .map(strip);
  }

  async lockOwnerReservations(_tx: unknown, scope: InventoryScope, owners: readonly OwnerSelector[]): Promise<ReservationRow[]> {
    return this.state.reservations.filter((row) => same(row, scope) && row.status === 'ativa' && owners.some((owner) => ownerMatches(row, owner)))
      .sort((left, right) => (left.id < right.id ? -1 : 1)).map(strip);
  }

  async lockReservation(_tx: unknown, scope: InventoryScope, id: string): Promise<ReservationRow | null> {
    const row = this.state.reservations.find((candidate) => same(candidate, scope) && candidate.id === id.toLowerCase());
    return row ? strip(row) : null;
  }

  async findActiveOwnerReservations(tx: unknown, scope: InventoryScope, owners: readonly OwnerSelector[]): Promise<ReservationRow[]> {
    return this.lockOwnerReservations(tx, scope, owners);
  }

  async findReservation(tx: unknown, scope: InventoryScope, id: string): Promise<ReservationRow | null> {
    return this.lockReservation(tx, scope, id);
  }

  async findLatestOwnerReservation(_tx: unknown, scope: InventoryScope, owner: { kind: string; id: string; lineId: string }): Promise<ReservationRow | null> {
    const rows = this.state.reservations.filter((row) => same(row, scope) && ownerMatches(row, owner)).sort(byCreatedDesc);
    return rows[0] ? strip(rows[0]) : null;
  }

  async lockLocations(tx: unknown, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>> {
    return this.loadLocations(tx, scope, locationIds);
  }

  async shareCompanyStock(_tx: unknown, _scope: InventoryScope, _productIds: readonly string[]): Promise<void> {
    // Sem trava real em memória (uma operação por vez).
  }

  async lockBalances(_tx: unknown, scope: InventoryScope, _actorId: string, keys: readonly LocationKey[]): Promise<HoldBalanceRow[]> {
    const wanted = new Set(keys.map((key) => `${key.locationId}|${key.productId}|${key.lotId ?? ''}`.toLowerCase()));
    return this.state.balances.filter((row) => same(row, scope) && wanted.has(`${row.locationId}|${row.productId}|${row.lotId ?? ''}`)).map(strip);
  }

  async insertReservation(_tx: unknown, scope: InventoryScope, actorId: string, row: NewReservationRow): Promise<string> {
    const clash = this.state.reservations.some((candidate) => same(candidate, scope) && candidate.status === 'ativa' && candidate.ownerKind === row.ownerKind
      && candidate.ownerId === row.ownerId && candidate.ownerLineId === row.ownerLineId);
    if (clash) throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { constraint: 'inventory_reservations_owner_active_key' });
    const id = randomUUID();
    this.seq += 1;
    this.state.reservations.push({
      ...scope, id, locationId: row.locationId, productId: row.productId, lotId: row.lotId, qtyMilli: row.qtyMilli, ownerKind: row.ownerKind, ownerId: row.ownerId,
      ownerLineId: row.ownerLineId, status: 'ativa', expiresAt: row.expiresAt, reason: row.reason, createdAt: this.now(), createdBy: actorId, consumedAt: null, releasedAt: null,
    });
    return id;
  }

  async closeReservation(_tx: unknown, scope: InventoryScope, _actorId: string, id: string, status: 'liberada' | 'expirada', at: string, reason: string): Promise<boolean> {
    const row = this.state.reservations.find((candidate) => same(candidate, scope) && candidate.id === id.toLowerCase());
    if (!row || row.status !== 'ativa') return false;
    row.status = status;
    row.releasedAt = at;
    row.reason = reason;
    return true;
  }

  async setBalanceHolds(_tx: unknown, scope: InventoryScope, _actorId: string, balanceId: string, reservedMilli: number, blockedMilli: number): Promise<void> {
    const row = this.state.balances.find((candidate) => same(candidate, scope) && candidate.id === balanceId);
    if (!row) throw new Error('linha de saldo inexistente');
    if (reservedMilli < 0 || blockedMilli < 0 || reservedMilli + blockedMilli > row.onHandMilli) {
      throw new Error('reservado + bloqueado maior que o em mãos (CHECK inventory_location_balances_available_check)');
    }
    row.reservedMilli = reservedMilli;
    row.blockedMilli = blockedMilli;
  }

  async findBlockByKey(_tx: unknown, scope: InventoryScope, idempotencyKey: string): Promise<BlockRow | null> {
    const row = this.state.blocks.find((candidate) => same(candidate, scope) && candidate.idempotencyKey === idempotencyKey);
    return row ? strip(row) : null;
  }

  async findBlock(_tx: unknown, scope: InventoryScope, id: string): Promise<BlockRow | null> {
    const row = this.state.blocks.find((candidate) => same(candidate, scope) && candidate.id === id.toLowerCase());
    return row ? strip(row) : null;
  }

  async findRelease(_tx: unknown, scope: InventoryScope, blockId: string): Promise<BlockRow | null> {
    const row = this.state.blocks.find((candidate) => same(candidate, scope) && candidate.releasesBlockId === blockId.toLowerCase());
    return row ? strip(row) : null;
  }

  async insertBlock(_tx: unknown, scope: InventoryScope, actorId: string, row: NewBlockRow): Promise<string> {
    if (this.state.blocks.some((candidate) => same(candidate, scope) && candidate.idempotencyKey === row.idempotencyKey)
      || (row.releasesBlockId !== null && this.state.blocks.some((candidate) => same(candidate, scope) && candidate.releasesBlockId === row.releasesBlockId))) {
      throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { constraint: 'inventory_blocks' });
    }
    const id = randomUUID();
    this.seq += 1;
    this.state.blocks.push({
      ...scope, id, locationId: row.locationId, productId: row.productId, lotId: row.lotId, qtyMilli: row.qtyMilli, reason: row.reason, releasesBlockId: row.releasesBlockId,
      releasedAt: row.releasedAt, idempotencyKey: row.idempotencyKey, requestSha256: row.requestSha256, createdAt: this.now(), createdBy: actorId,
    });
    return id;
  }

  async listReservations(_tx: unknown, scope: InventoryScope, filter: ReservationListFilter): Promise<{ rows: ReservationRow[]; total: number }> {
    const locations = new Set(filter.locationIds.map((id) => id.toLowerCase()));
    const all = this.state.reservations.filter((row) => same(row, scope) && locations.has(row.locationId)
      && (!filter.productId || row.productId === filter.productId.toLowerCase()) && (!filter.status || row.status === filter.status)
      && (!filter.ownerKind || row.ownerKind === filter.ownerKind) && (!filter.ownerId || row.ownerId === filter.ownerId)).sort(byCreatedDesc);
    return { rows: all.slice(filter.offset, filter.offset + filter.limit).map(strip), total: all.length };
  }

  async listBlocks(_tx: unknown, scope: InventoryScope, filter: BlockListFilter): Promise<{ rows: Array<BlockRow & { release: BlockRow | null }>; total: number }> {
    const locations = new Set(filter.locationIds.map((id) => id.toLowerCase()));
    const releaseOf = (id: string) => this.state.blocks.find((row) => same(row, scope) && row.releasesBlockId === id) ?? null;
    const all = this.state.blocks.filter((row) => same(row, scope) && row.releasesBlockId === null && locations.has(row.locationId)
      && (!filter.productId || row.productId === filter.productId.toLowerCase()) && (!filter.openOnly || releaseOf(row.id) === null)).sort(byCreatedDesc);
    return {
      rows: all.slice(filter.offset, filter.offset + filter.limit).map((row) => {
        const release = releaseOf(row.id);
        return { ...strip(row), release: release ? strip(release) : null };
      }),
      total: all.length,
    };
  }

  async dueReservations(_tx: unknown, scope: InventoryScope, at: string, limit: number): Promise<string[]> {
    return this.state.reservations
      .filter((row) => same(row, scope) && row.status === 'ativa' && row.expiresAt !== null && Date.parse(row.expiresAt) < Date.parse(at))
      .sort((left, right) => (left.expiresAt === right.expiresAt ? (left.id < right.id ? -1 : 1) : Date.parse(left.expiresAt!) - Date.parse(right.expiresAt!)))
      .slice(0, limit)
      .map((row) => row.id);
  }

  translateError(error: unknown): unknown {
    return error;
  }
}
