/**
 * F5-B2: razão de estoque em memória (testes e app de teste). Mesmas regras de escrita do Postgres que importam para o
 * serviço: linha zerada criada na trava, `CHECK`s dos saldos (nunca negativo; reservado + bloqueado ≤ em mãos), chave de
 * efeito única no caminho novo, estorno total uma vez só, lote único por (produto, código). `transaction(work)` desfaz
 * tudo se `work` falhar (como o ROLLBACK do banco). Sem trava real (uma operação por vez).
 */
import { randomUUID } from 'node:crypto';

import { InventoryLedgerError } from './stock-ledger.types.js';

import type {
  BalanceListFilter, BalanceListRow, CompanyStockRow, KardexRow, LedgerLocationRow, LedgerLotRow, LedgerNewLot, LedgerProductRow, LedgerReservationRow,
  LocationBalanceRow, LocationKey, LocationPair, MovementListFilter, NewMovementRow, ReturnedTotals, StockLedgerRepository, StoredMovementRow,
} from './stock-ledger.repository.js';
import type { InventoryReconciliationSource, ReconciliationSnapshot } from './stock-reconciliation.job.js';
import type { InventoryScope, StockPosition } from './stock-ledger.types.js';

/** Fonte da conferência sobre o razão em memória. */
export class InMemoryInventoryReconciliationSource implements InventoryReconciliationSource {
  constructor(private readonly repository: InMemoryStockLedgerRepository) {}

  async snapshot(scope: InventoryScope): Promise<ReconciliationSnapshot> {
    return this.repository.reconciliationSnapshot(scope);
  }
}

type Scoped<T> = T & { tenantId: string; companyId: string };
type StoredReservation = Scoped<LedgerReservationRow & { status: 'ativa' | 'consumida' | 'liberada' | 'expirada' }>;
type StoredBalance = Scoped<{ id: string; locationId: string; productId: string; lotId: string | null; onHandMilli: number; reservedMilli: number; blockedMilli: number }>;
type StoredMovement = Scoped<StoredMovementRow & { seq: number; previousStockMilli: number; previousValueCents: number | null }>;

interface State {
  products: Array<Scoped<LedgerProductRow>>;
  locations: Array<Scoped<LedgerLocationRow>>;
  units: Array<Scoped<{ id: string; code: string; name: string }>>;
  lots: Array<Scoped<LedgerLotRow>>;
  reservations: StoredReservation[];
  company: Array<Scoped<CompanyStockRow>>;
  unitBalances: Array<Scoped<{ businessUnitId: string; productId: string; qtyMilli: number }>>;
  balances: StoredBalance[];
  movements: StoredMovement[];
  blocks: Array<Scoped<LocationKey & { qtyMilli: number }>>;
}

const same = (row: { tenantId: string; companyId: string }, scope: InventoryScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const clone = <T>(value: T): T => structuredClone(value);

export interface InMemoryLedgerClock {
  /** Instante gravado no movimento (ISO); padrão: um contador fixo crescente (determinístico). */
  now?: () => string;
}

export class InMemoryStockLedgerRepository implements StockLedgerRepository<unknown> {
  private state: State = { products: [], locations: [], units: [], lots: [], reservations: [], company: [], unitBalances: [], balances: [], movements: [], blocks: [] };
  private seq = 0;
  private readonly now: () => string;

  constructor(clock: InMemoryLedgerClock = {}) {
    this.now = clock.now ?? (() => new Date(Date.UTC(2026, 11, 13, 12, 0, 0, this.seq)).toISOString());
  }

  /** Roda `work` e desfaz tudo se falhar (o ROLLBACK do banco). */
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

  /* ---- semeio (testes) ---- */

  seedProduct(scope: InventoryScope, product: Partial<LedgerProductRow> & { productId: string; name?: string }): void {
    this.state.products.push({
      ...scope, productId: product.productId.toLowerCase(), itemId: (product.itemId ?? product.productId).toLowerCase(), variantId: product.variantId ?? null,
      type: product.type ?? 'produto', name: product.name ?? 'Produto SINTETICO', tracksLots: product.tracksLots ?? false, tracksExpiry: product.tracksExpiry ?? false,
    });
  }

  seedBusinessUnit(scope: InventoryScope, unit: { id: string; code: string; name: string }): void {
    this.state.units.push({ ...scope, ...unit, id: unit.id.toLowerCase() });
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

  /** Reserva ativa (a B4 cria; aqui só para testar o consumo) — soma `reserved` na linha do depósito × lote. */
  seedReservation(scope: InventoryScope, reservation: Omit<LedgerReservationRow, 'id'> & { id?: string }): string {
    const id = (reservation.id ?? randomUUID()).toLowerCase();
    this.state.reservations.push({ ...scope, ...reservation, id, status: 'ativa' });
    const balance = this.ensureBalance(scope, 'teste', { locationId: reservation.locationId, productId: reservation.productId, lotId: reservation.lotId });
    balance.reservedMilli += reservation.qtyMilli;
    if (balance.reservedMilli + balance.blockedMilli > balance.onHandMilli) throw new Error('reserva maior que o em mãos (CHECK inventory_location_balances_available_check)');
    return id;
  }

  /** Bloqueio (a B4 grava a linha; aqui só a coluna `blocked`). */
  seedBlocked(scope: InventoryScope, key: LocationKey, qtyMilli: number): void {
    const balance = this.ensureBalance(scope, 'teste', key);
    balance.blockedMilli += qtyMilli;
    if (balance.reservedMilli + balance.blockedMilli > balance.onHandMilli) throw new Error('bloqueio maior que o em mãos');
    this.state.blocks.push({ ...scope, locationId: balance.locationId, productId: balance.productId, lotId: balance.lotId, qtyMilli });
  }

  /** Só para testar a conferência: muda a quantidade da empresa SEM movimento (o banco recusaria no commit). */
  tamperCompanyStock(scope: InventoryScope, productId: string, qtyMilli: number): void {
    this.ensureCompany(scope, 'teste', productId.toLowerCase()).qtyMilli = qtyMilli;
  }

  /** O retrato da conferência (ADR-0007 §2.12) sobre o estado em memória. */
  reconciliationSnapshot(scope: InventoryScope): ReconciliationSnapshot {
    const sumBy = <T>(items: T[], key: (item: T) => string, qty: (item: T) => number) => {
      const map = new Map<string, { item: T; qtyMilli: number }>();
      for (const item of items) {
        const current = map.get(key(item));
        map.set(key(item), { item, qtyMilli: (current?.qtyMilli ?? 0) + qty(item) });
      }
      return [...map.values()];
    };
    const newPath = this.state.movements.filter((row) => same(row, scope) && row.locationId !== null);
    const byProduct = new Map<string, { qtyMilli: number; valueCents: number }>();
    for (const row of newPath) {
      const current = byProduct.get(row.productId) ?? { qtyMilli: 0, valueCents: 0 };
      byProduct.set(row.productId, { qtyMilli: current.qtyMilli + row.qtyMilli, valueCents: current.valueCents + row.valueCents });
    }
    const located = (row: { locationId: string | null; productId: string; lotId: string | null }) => `${row.locationId}|${row.productId}|${row.lotId ?? ''}`;
    return {
      company: this.state.company.filter((row) => same(row, scope)).map((row) => ({ productId: row.productId, qtyMilli: row.qtyMilli, valueCents: row.valueCents })),
      units: this.state.unitBalances.filter((row) => same(row, scope)).map((row) => ({ businessUnitId: row.businessUnitId, productId: row.productId, qtyMilli: row.qtyMilli })),
      balances: this.state.balances.filter((row) => same(row, scope)).map((row) => ({
        locationId: row.locationId, businessUnitId: this.state.locations.find((location) => same(location, scope) && location.id === row.locationId)?.businessUnitId ?? null,
        productId: row.productId, lotId: row.lotId, onHandMilli: row.onHandMilli, reservedMilli: row.reservedMilli, blockedMilli: row.blockedMilli,
      })),
      ledgerByProduct: [...byProduct.entries()].map(([productId, sums]) => ({ productId, ...sums })),
      ledgerByBalance: sumBy(newPath, located, (row) => row.qtyMilli).map(({ item, qtyMilli }) => ({ locationId: item.locationId!, productId: item.productId, lotId: item.lotId, qtyMilli })),
      activeReservations: sumBy(this.state.reservations.filter((row) => same(row, scope) && row.status === 'ativa'), located, (row) => row.qtyMilli)
        .map(({ item, qtyMilli }) => ({ locationId: item.locationId, productId: item.productId, lotId: item.lotId, qtyMilli })),
      openBlocks: sumBy(this.state.blocks.filter((row) => same(row, scope)), located, (row) => row.qtyMilli)
        .map(({ item, qtyMilli }) => ({ locationId: item.locationId, productId: item.productId, lotId: item.lotId, qtyMilli })),
    };
  }

  /* ---- leitura de apoio (testes e conferência em memória) ---- */

  movements(scope: InventoryScope): StoredMovementRow[] {
    return this.state.movements.filter((row) => same(row, scope)).sort((left, right) => left.seq - right.seq).map((row) => clone(row));
  }

  companyRow(scope: InventoryScope, productId: string): CompanyStockRow | undefined {
    const row = this.state.company.find((candidate) => same(candidate, scope) && candidate.productId === productId.toLowerCase());
    return row ? clone(row) : undefined;
  }

  unitBalance(scope: InventoryScope, businessUnitId: string, productId: string): number | undefined {
    return this.state.unitBalances.find((row) => same(row, scope) && row.businessUnitId === businessUnitId.toLowerCase() && row.productId === productId.toLowerCase())?.qtyMilli;
  }

  balanceRows(scope: InventoryScope): StoredBalance[] {
    return this.state.balances.filter((row) => same(row, scope)).map((row) => clone(row));
  }

  reservationRow(scope: InventoryScope, id: string): StoredReservation | undefined {
    const row = this.state.reservations.find((candidate) => same(candidate, scope) && candidate.id === id.toLowerCase());
    return row ? clone(row) : undefined;
  }

  lotRows(scope: InventoryScope): LedgerLotRow[] {
    return this.state.lots.filter((row) => same(row, scope)).map((row) => clone(row));
  }

  locationRows(scope: InventoryScope): LedgerLocationRow[] {
    return this.state.locations.filter((row) => same(row, scope)).map((row) => clone(row));
  }

  /** Grava um movimento LEGADO (sem depósito) e muda só a quantidade da empresa — como o caminho antigo depois da abertura. */
  seedLegacyMovement(scope: InventoryScope, movement: { productId: string; kind: 'entry' | 'output' | 'pos_sale' | 'pos_reversal' | 'adjustment'; qtyMilli: number; effectKey?: string },
    options: { beforeOpening?: boolean } = {}): string {
    const company = this.ensureCompany(scope, 'teste', movement.productId.toLowerCase());
    const previous = company.qtyMilli;
    // Antes da abertura da F5-B1 o efeito já está no saldo aberto (a empresa não muda aqui); depois, muda só a empresa.
    if (!options.beforeOpening) company.qtyMilli += movement.qtyMilli;
    if (company.qtyMilli < 0) throw new Error('legado negativo');
    const id = randomUUID();
    this.seq += 1;
    this.state.movements.push({
      ...scope, id, seq: this.seq, kind: movement.kind, productId: movement.productId.toLowerCase(), locationId: null, lotId: null, businessUnitId: null,
      qtyMilli: movement.qtyMilli, valueCents: 0, previousStockMilli: previous, resultingStockMilli: options.beforeOpening ? previous + movement.qtyMilli : company.qtyMilli, previousValueCents: null, resultingValueCents: null, resultingUnitMilli: null,
      effectKey: movement.effectKey ?? null, fingerprint: null, reversesMovementId: null, returnedMovementId: null, originKind: null, originId: null, originLineId: null,
      reason: 'Legado SINTETICO', createdAt: this.now(),
    });
    return id;
  }

  /* ---- StockLedgerRepository ---- */

  async loadProducts(_tx: unknown, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>> {
    const ids = new Set(productIds.map((id) => id.toLowerCase()));
    return new Map(this.state.products.filter((row) => same(row, scope) && ids.has(row.productId)).map((row) => [row.productId, strip(row)]));
  }

  async loadLocations(_tx: unknown, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>> {
    const ids = new Set(locationIds.map((id) => id.toLowerCase()));
    return new Map(this.state.locations.filter((row) => same(row, scope) && ids.has(row.id)).map((row) => [row.id, strip(row)]));
  }

  async loadLots(_tx: unknown, scope: InventoryScope, lotIds: readonly string[]): Promise<Map<string, LedgerLotRow>> {
    const ids = new Set(lotIds.map((id) => id.toLowerCase()));
    return new Map(this.state.lots.filter((row) => same(row, scope) && ids.has(row.id)).map((row) => [row.id, strip(row)]));
  }

  async loadMovements(_tx: unknown, scope: InventoryScope, movementIds: readonly string[]): Promise<Map<string, StoredMovementRow>> {
    const ids = new Set(movementIds.map((id) => id.toLowerCase()));
    return new Map(this.state.movements.filter((row) => same(row, scope) && ids.has(row.id)).map((row) => [row.id, toStored(row)]));
  }

  async lockLocations(tx: unknown, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>> {
    return this.loadLocations(tx, scope, locationIds);
  }

  async sumOnHandByProduct(_tx: unknown, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, number>> {
    const ids = new Set(productIds.map((id) => id.toLowerCase()));
    const result = new Map<string, number>();
    for (const row of this.state.balances) {
      if (same(row, scope) && ids.has(row.productId)) result.set(row.productId, (result.get(row.productId) ?? 0) + row.onHandMilli);
    }
    return result;
  }

  /** Só para testar: desativa um depósito (a B1 faz pela rota de depósitos). */
  deactivateLocation(scope: InventoryScope, locationId: string): void {
    const row = this.state.locations.find((candidate) => same(candidate, scope) && candidate.id === locationId.toLowerCase());
    if (row) row.active = false;
  }

  /** Só para testar: expira uma reserva ativa e devolve a quantidade ao disponível (a rotina `reservas-expiradas` da B4 faz no Postgres). */
  expireReservation(scope: InventoryScope, reservationId: string): void {
    const row = this.state.reservations.find((candidate) => same(candidate, scope) && candidate.id === reservationId.toLowerCase() && candidate.status === 'ativa');
    if (!row) throw new Error('reserva ativa não encontrada');
    row.status = 'expirada';
    this.ensureBalance(scope, 'teste', { locationId: row.locationId, productId: row.productId, lotId: row.lotId }).reservedMilli -= row.qtyMilli;
  }

  async lockReservations(_tx: unknown, scope: InventoryScope, owners: ReadonlyArray<{ kind: string; id: string; lineId: string }>): Promise<LedgerReservationRow[]> {
    return this.state.reservations
      .filter((row) => same(row, scope) && row.status === 'ativa' && owners.some((owner) => owner.kind === row.ownerKind && owner.id === row.ownerId && owner.lineId === row.ownerLineId))
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((row) => ({ id: row.id, locationId: row.locationId, productId: row.productId, lotId: row.lotId, qtyMilli: row.qtyMilli, ownerKind: row.ownerKind, ownerId: row.ownerId, ownerLineId: row.ownerLineId }));
  }

  async insertLots(_tx: unknown, scope: InventoryScope, _actorId: string, lots: readonly LedgerNewLot[]): Promise<void> {
    for (const lot of lots) {
      if (this.state.lots.some((row) => same(row, scope) && row.productId === lot.productId && row.code === lot.code)) continue;
      const product = this.state.products.find((row) => same(row, scope) && row.productId === lot.productId);
      if (!product?.tracksLots) throw new InventoryLedgerError('INVENTORY_LOT_NOT_TRACKED');
      if (product.tracksExpiry && !lot.expiresOn) throw new InventoryLedgerError('INVENTORY_LOT_EXPIRY_REQUIRED');
      this.state.lots.push({ ...scope, id: randomUUID(), ...lot });
    }
  }

  async findLotsByCode(_tx: unknown, scope: InventoryScope, keys: ReadonlyArray<{ productId: string; code: string }>): Promise<LedgerLotRow[]> {
    return this.state.lots.filter((row) => same(row, scope) && keys.some((key) => key.productId === row.productId && key.code === row.code)).map(strip);
  }

  async lockCompanyStock(_tx: unknown, scope: InventoryScope, actorId: string, products: readonly LedgerProductRow[]): Promise<Map<string, CompanyStockRow>> {
    const result = new Map<string, CompanyStockRow>();
    for (const product of [...products].sort((left, right) => left.productId.localeCompare(right.productId))) {
      result.set(product.productId, strip(this.ensureCompany(scope, actorId, product.productId)));
    }
    return result;
  }

  async lockUnitBalances(_tx: unknown, scope: InventoryScope, _actorId: string, keys: ReadonlyArray<{ businessUnitId: string; productId: string }>): Promise<Map<string, { businessUnitId: string; productId: string; qtyMilli: number }>> {
    const result = new Map<string, { businessUnitId: string; productId: string; qtyMilli: number }>();
    for (const key of keys) {
      let row = this.state.unitBalances.find((candidate) => same(candidate, scope) && candidate.businessUnitId === key.businessUnitId && candidate.productId === key.productId);
      if (!row) {
        row = { ...scope, businessUnitId: key.businessUnitId, productId: key.productId, qtyMilli: 0 };
        this.state.unitBalances.push(row);
      }
      result.set(`${key.businessUnitId}|${key.productId}`, { businessUnitId: row.businessUnitId, productId: row.productId, qtyMilli: row.qtyMilli });
    }
    return result;
  }

  async peekLocationBalances(tx: unknown, scope: InventoryScope, pairs: readonly LocationPair[]): Promise<LocationBalanceRow[]> {
    return this.readLocationBalances(tx, scope, pairs);
  }

  async readLocationBalances(_tx: unknown, scope: InventoryScope, pairs: readonly LocationPair[]): Promise<LocationBalanceRow[]> {
    return this.state.balances
      .filter((row) => same(row, scope) && pairs.some((pair) => pair.locationId === row.locationId && pair.productId === row.productId))
      .sort(orderBalances)
      .map((row) => this.toBalance(row));
  }

  async lockLocationBalances(_tx: unknown, scope: InventoryScope, actorId: string, exact: readonly LocationKey[], pairs: readonly LocationPair[]): Promise<LocationBalanceRow[]> {
    for (const key of exact) this.ensureBalance(scope, actorId, key);
    return this.state.balances
      .filter((row) => same(row, scope) && (exact.some((key) => key.locationId === row.locationId && key.productId === row.productId && key.lotId === row.lotId)
        || pairs.some((pair) => pair.locationId === row.locationId && pair.productId === row.productId)))
      .sort(orderBalances)
      .map((row) => this.toBalance(row));
  }

  async findMovementsByEffectKeys(_tx: unknown, scope: InventoryScope, keys: readonly string[]): Promise<StoredMovementRow[]> {
    const wanted = new Set(keys);
    return this.state.movements
      .filter((row) => same(row, scope) && row.locationId !== null && row.effectKey !== null && wanted.has(row.effectKey.replace(/#\d+$/u, '')))
      .map(toStored);
  }

  async returnedTotals(_tx: unknown, scope: InventoryScope, originalIds: readonly string[]): Promise<Map<string, ReturnedTotals>> {
    const result = new Map<string, ReturnedTotals>();
    const mine = this.state.movements.filter((row) => same(row, scope));
    for (const id of originalIds) {
      const parts = mine.filter((row) => (row.returnedMovementId === id || row.reversesMovementId === id) && !mine.some((undone) => undone.reversesMovementId === row.id));
      if (parts.length === 0) continue;
      result.set(id, {
        qtyMilli: parts.reduce((sum, row) => sum + Math.abs(row.qtyMilli), 0),
        valueCents: parts.reduce((sum, row) => sum + Math.abs(row.valueCents), 0),
        reversed: parts.some((row) => row.reversesMovementId === id),
      });
    }
    return result;
  }

  async lastNonZeroPosition(_tx: unknown, scope: InventoryScope, productId: string): Promise<StockPosition | null> {
    const row = this.state.movements
      .filter((candidate) => same(candidate, scope) && candidate.productId === productId && candidate.locationId !== null && candidate.resultingStockMilli > 0)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))[0];
    return row ? { qtyMilli: row.resultingStockMilli, valueCents: row.resultingValueCents ?? 0 } : null;
  }

  async insertMovement(_tx: unknown, scope: InventoryScope, row: NewMovementRow): Promise<{ id: string }> {
    if (this.state.movements.some((candidate) => same(candidate, scope) && candidate.locationId !== null && candidate.effectKey === row.effectKey)) {
      throw Object.assign(new Error('duplicate key value violates unique constraint "uq_inventory_stock_movements_effect_key_v2"'), { code: '23505' });
    }
    if (row.reversesMovementId && this.state.movements.some((candidate) => same(candidate, scope) && candidate.reversesMovementId === row.reversesMovementId)) {
      throw Object.assign(new Error('duplicate key value violates unique constraint "inventory_stock_movements_reverses_key"'), { code: '23505' });
    }
    if (row.resultingStockMilli !== row.previousStockMilli + row.qtyMilli || row.resultingValueCents !== row.previousValueCents + row.valueCents
      || (row.previousUnitMilli !== null && row.resultingUnitMilli !== row.previousUnitMilli + row.qtyMilli)) {
      throw Object.assign(new Error('new row violates check constraint "inventory_stock_movements_new_path_chain_check"'), { code: '23514' });
    }
    if (row.valueCents !== 0 && (row.valueCents > 0) !== (row.qtyMilli > 0)) {
      throw Object.assign(new Error('new row violates check constraint "inventory_stock_movements_new_path_value_sign_check"'), { code: '23514' });
    }
    const id = randomUUID();
    this.seq += 1;
    this.state.movements.push({
      ...scope, id, seq: this.seq, kind: row.kind, productId: row.productId, locationId: row.locationId, lotId: row.lotId, businessUnitId: row.businessUnitId,
      qtyMilli: row.qtyMilli, valueCents: row.valueCents, previousStockMilli: row.previousStockMilli, resultingStockMilli: row.resultingStockMilli,
      previousValueCents: row.previousValueCents, resultingValueCents: row.resultingValueCents, resultingUnitMilli: row.resultingUnitMilli, effectKey: row.effectKey, fingerprint: row.fingerprint,
      reversesMovementId: row.reversesMovementId, returnedMovementId: row.returnedMovementId, originKind: row.originKind, originId: row.originId,
      originLineId: row.originLineId, reason: row.reason, createdAt: this.now(),
    });
    return { id };
  }

  async updateCompanyStock(_tx: unknown, scope: InventoryScope, _actorId: string, productId: string, position: StockPosition, costUnknown: boolean): Promise<void> {
    if (position.qtyMilli < 0 || position.valueCents < 0 || (position.qtyMilli === 0 && position.valueCents !== 0)) {
      throw Object.assign(new Error('INVENTORY_ZERO_STOCK_WITH_VALUE ou saldo negativo'), { code: '23514' });
    }
    const row = this.ensureCompany(scope, 'teste', productId);
    row.qtyMilli = position.qtyMilli;
    row.valueCents = position.valueCents;
    row.costUnknown = costUnknown;
  }

  async updateUnitBalance(_tx: unknown, scope: InventoryScope, _actorId: string, businessUnitId: string, productId: string, qtyMilli: number): Promise<void> {
    if (qtyMilli < 0) throw Object.assign(new Error('inventory_stock_balances_stock_check'), { code: '23514' });
    const row = this.state.unitBalances.find((candidate) => same(candidate, scope) && candidate.businessUnitId === businessUnitId && candidate.productId === productId);
    if (row) row.qtyMilli = qtyMilli;
  }

  async updateLocationBalance(_tx: unknown, scope: InventoryScope, _actorId: string, balanceId: string, onHandMilli: number, reservedMilli: number): Promise<void> {
    const row = this.state.balances.find((candidate) => same(candidate, scope) && candidate.id === balanceId);
    if (!row) throw new Error('linha de saldo inexistente');
    if (onHandMilli < 0 || reservedMilli < 0 || reservedMilli + row.blockedMilli > onHandMilli) {
      throw Object.assign(new Error('new row violates check constraint "inventory_location_balances_available_check"'), { code: '23514' });
    }
    row.onHandMilli = onHandMilli;
    row.reservedMilli = reservedMilli;
  }

  async markReservationConsumed(_tx: unknown, scope: InventoryScope, _actorId: string, reservationId: string): Promise<void> {
    const row = this.state.reservations.find((candidate) => same(candidate, scope) && candidate.id === reservationId && candidate.status === 'ativa');
    if (row) row.status = 'consumida';
  }

  async readCompanyStock(_tx: unknown, scope: InventoryScope, productId: string): Promise<CompanyStockRow | null> {
    const row = this.state.company.find((candidate) => same(candidate, scope) && candidate.productId === productId);
    return row ? strip(row) : null;
  }

  async defaultSalesLocation(_tx: unknown, scope: InventoryScope, actorId: string, businessUnitId: string | null): Promise<LedgerLocationRow | null> {
    const unit = businessUnitId?.toLowerCase() ?? null;
    let rows = this.state.locations.filter((row) => same(row, scope) && row.businessUnitId === unit);
    if (rows.length === 0) {
      const unitRow = unit ? this.state.units.find((row) => same(row, scope) && row.id === unit) : null;
      if (unit && !unitRow) return null;
      const code = unitRow ? `UN-${unitRow.code}` : 'PRINCIPAL';
      if (!this.state.locations.some((row) => same(row, scope) && row.code === code)) {
        this.state.locations.push({ ...scope, id: randomUUID(), code, businessUnitId: unit, active: true, isDefaultForSales: true });
      }
      void actorId;
      rows = this.state.locations.filter((row) => same(row, scope) && row.businessUnitId === unit);
    }
    const chosen = rows.find((row) => row.isDefaultForSales);
    return chosen ? strip(chosen) : null;
  }

  async allLocations(_tx: unknown, scope: InventoryScope): Promise<LedgerLocationRow[]> {
    return this.state.locations.filter((row) => same(row, scope))
      .sort((left, right) => (left.businessUnitId ?? '').localeCompare(right.businessUnitId ?? '') || left.code.localeCompare(right.code) || left.id.localeCompare(right.id))
      .map(strip);
  }

  async listBalances(_tx: unknown, scope: InventoryScope, filter: BalanceListFilter): Promise<{ rows: BalanceListRow[]; total: number }> {
    const allowed = new Set(filter.locationIds.map((id) => id.toLowerCase()));
    const rows = this.state.balances.filter((row) => same(row, scope) && allowed.has(row.locationId)
      && (!filter.productId || row.productId === filter.productId.toLowerCase()) && (!filter.lotId || row.lotId === filter.lotId.toLowerCase()))
      .map((row): BalanceListRow => {
        const location = this.state.locations.find((candidate) => same(candidate, scope) && candidate.id === row.locationId)!;
        const product = this.state.products.find((candidate) => same(candidate, scope) && candidate.productId === row.productId);
        const company = this.ensureCompany(scope, 'leitura', row.productId);
        const lot = row.lotId ? this.state.lots.find((candidate) => candidate.id === row.lotId) : undefined;
        return {
          locationId: row.locationId, locationCode: location.code, businessUnitId: location.businessUnitId, productId: row.productId, productName: product?.name ?? '',
          lotId: row.lotId, lotCode: lot?.code ?? null, expiresOn: lot?.expiresOn ?? null, onHandMilli: row.onHandMilli, reservedMilli: row.reservedMilli,
          blockedMilli: row.blockedMilli, companyQtyMilli: company.qtyMilli, companyValueCents: company.valueCents, costUnknown: company.costUnknown, minStockMilli: company.minStockMilli,
        };
      })
      .filter((row) => !filter.belowMinimum || filter.belowMinimumExempt === 'all' || (filter.belowMinimumExempt ?? []).includes(row.productId)
        || (row.minStockMilli !== null && row.companyQtyMilli <= row.minStockMilli))
      .sort((left, right) => left.productName.localeCompare(right.productName) || left.productId.localeCompare(right.productId)
        || left.locationCode.localeCompare(right.locationCode) || left.locationId.localeCompare(right.locationId)
        || (left.expiresOn === right.expiresOn ? 0 : left.expiresOn === null ? 1 : right.expiresOn === null ? -1 : left.expiresOn.localeCompare(right.expiresOn))
        || (left.lotId ?? '').localeCompare(right.lotId ?? ''));
    return { rows: rows.slice(filter.offset, filter.offset + filter.limit), total: rows.length };
  }

  async listMovementsPage(_tx: unknown, scope: InventoryScope, filter: MovementListFilter): Promise<KardexRow[]> {
    const allowed = new Set(filter.locationIds.map((id) => id.toLowerCase()));
    return this.state.movements
      .filter((row) => same(row, scope) && row.locationId !== null && allowed.has(row.locationId) && (!filter.productId || row.productId === filter.productId.toLowerCase())
        && (!filter.before || row.createdAt < filter.before.createdAt || (row.createdAt === filter.before.createdAt && row.id < filter.before.id)))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
      .slice(0, filter.limit)
      .map((row) => ({ ...toStored(row), createdAtCursor: row.createdAt, previousStockMilli: row.previousStockMilli }));
  }

  async movementByExactEffectKey(_tx: unknown, scope: InventoryScope, effectKey: string): Promise<StoredMovementRow | null> {
    const row = this.state.movements.filter((candidate) => same(candidate, scope) && candidate.effectKey === effectKey).sort((left, right) => left.seq - right.seq)[0];
    return row ? toStored(row) : null;
  }

  async movementsByEffectPrefix(_tx: unknown, scope: InventoryScope, kind: StoredMovementRow['kind'], effectKey: string): Promise<StoredMovementRow[]> {
    return this.state.movements
      .filter((row) => same(row, scope) && row.kind === kind && row.effectKey !== null && (row.effectKey === effectKey || row.effectKey.startsWith(`${effectKey}:`)))
      .sort((left, right) => left.effectKey!.localeCompare(right.effectKey!) || left.id.localeCompare(right.id))
      .map(toStored);
  }

  async readUnitStock(_tx: unknown, scope: InventoryScope, businessUnitId: string, productId: string): Promise<number> {
    return this.unitBalance(scope, businessUnitId, productId) ?? 0;
  }

  translateError(error: unknown): unknown {
    if (error instanceof InventoryLedgerError) return error;
    const code = (error as { code?: string } | null)?.code;
    if (code === '23505') return new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { databaseCode: code });
    return error;
  }

  private ensureCompany(scope: InventoryScope, _actorId: string, productId: string): Scoped<CompanyStockRow> {
    let row = this.state.company.find((candidate) => same(candidate, scope) && candidate.productId === productId);
    if (!row) {
      row = { ...scope, productId, qtyMilli: 0, valueCents: 0, costUnknown: false, minStockMilli: null };
      this.state.company.push(row);
    }
    return row;
  }

  /** Mínimo da empresa (para testar o aviso de estoque baixo). */
  setMinimum(scope: InventoryScope, productId: string, minStockMilli: number | null): void {
    this.ensureCompany(scope, 'teste', productId.toLowerCase()).minStockMilli = minStockMilli;
  }

  private ensureBalance(scope: InventoryScope, _actorId: string, key: LocationKey): StoredBalance {
    const locationId = key.locationId.toLowerCase();
    const productId = key.productId.toLowerCase();
    const lotId = key.lotId?.toLowerCase() ?? null;
    let row = this.state.balances.find((candidate) => same(candidate, scope) && candidate.locationId === locationId && candidate.productId === productId && candidate.lotId === lotId);
    if (!row) {
      row = { ...scope, id: randomUUID(), locationId, productId, lotId, onHandMilli: 0, reservedMilli: 0, blockedMilli: 0 };
      this.state.balances.push(row);
    }
    return row;
  }

  private toBalance(row: StoredBalance): LocationBalanceRow {
    const lot = row.lotId ? this.state.lots.find((candidate) => candidate.id === row.lotId) : undefined;
    return {
      id: row.id, locationId: row.locationId, productId: row.productId, lotId: row.lotId, lotCode: lot?.code ?? null, lotExpiresOn: lot?.expiresOn ?? null,
      onHandMilli: row.onHandMilli, reservedMilli: row.reservedMilli, blockedMilli: row.blockedMilli,
    };
  }
}

function strip<T extends { tenantId: string; companyId: string }>(row: T): Omit<T, 'tenantId' | 'companyId'> {
  const { tenantId: _tenantId, companyId: _companyId, ...rest } = row;
  return clone(rest);
}

function toStored(row: StoredMovement): StoredMovementRow {
  const { tenantId: _t, companyId: _c, seq: _s, previousStockMilli: _p, previousValueCents: _v, ...rest } = row;
  return clone(rest);
}

function orderBalances(left: StoredBalance, right: StoredBalance): number {
  return left.locationId.localeCompare(right.locationId) || left.productId.localeCompare(right.productId)
    || (left.lotId === right.lotId ? 0 : left.lotId === null ? -1 : right.lotId === null ? 1 : left.lotId.localeCompare(right.lotId));
}
