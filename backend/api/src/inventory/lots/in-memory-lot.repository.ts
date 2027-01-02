/**
 * F5-B3: lotes e alertas de vencimento em memória (testes e app de teste), sobre o razão em memória da B2
 * (`InMemoryStockLedgerRepository`): lotes, saldos por depósito × lote, depósitos e movimentos vêm de lá; aqui ficam só
 * as correções do lote (fabricação, fornecedor, validade), a antecedência do alerta, os fornecedores e os alertas.
 * Mesmas regras de escrita do Postgres que importam: alerta único por (lote, faixa); fabricação ≤ validade; produto que
 * controla validade não fica sem validade. `transaction(work)` desfaz tudo se `work` falhar (como o ROLLBACK do banco).
 */
import { DEFAULT_EXPIRY_ALERT_DAYS, InventoryLotError, daysBetween } from './lot.types.js';

import type { InMemoryStockLedgerRepository } from '../ledger/in-memory-stock-ledger.repository.js';
import type {
  ExpiringLotCandidate, ExpiringLotFilter, ExpiryAlertBellRow, LotBalanceFilter, LotBalanceRow, LotRepository, LotUpdate,
} from './lot.repository.js';
import type { InventoryLot, InventoryScope, LotExpiryAlertRow } from './lot.types.js';
import type { PartyReach } from '../../parties/party-reach.js';

type Scoped<T> = T & { tenantId: string; companyId: string };

interface State {
  patches: Array<Scoped<{ lotId: string } & LotUpdate>>;
  alertDays: Array<Scoped<{ days: number }>>;
  suppliers: Array<Scoped<{ partyId: string }>>;
  alerts: Array<Scoped<LotExpiryAlertRow & { createdBy: string }>>;
}

const same = (row: { tenantId: string; companyId: string }, scope: InventoryScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;

export class InMemoryLotRepository implements LotRepository<unknown> {
  private state: State = { patches: [], alertDays: [], suppliers: [], alerts: [] };
  private seq = 0;

  constructor(readonly ledger: InMemoryStockLedgerRepository, private readonly clock: { now(): Date } = { now: () => new Date(Date.UTC(2026, 11, 13, 9, 0, 0)) }) {}

  /** Roda `work` numa "transação" do razão em memória e desfaz também o estado dos lotes se falhar. */
  async transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
    const snapshot = structuredClone(this.state);
    const seq = this.seq;
    try {
      return await this.ledger.transaction(work);
    } catch (error) {
      this.state = snapshot;
      this.seq = seq;
      throw error;
    }
  }

  /* ---- semeio (testes) ---- */

  setExpiryAlertDays(scope: InventoryScope, days: number): void {
    this.state.alertDays = this.state.alertDays.filter((row) => !same(row, scope));
    this.state.alertDays.push({ ...scope, days });
  }

  seedSupplier(scope: InventoryScope, partyId: string): void {
    this.state.suppliers.push({ ...scope, partyId: partyId.toLowerCase() });
  }

  alertRows(scope: InventoryScope): LotExpiryAlertRow[] {
    return this.state.alerts.filter((row) => same(row, scope)).map(({ tenantId: _t, companyId: _c, createdBy: _b, ...row }) => structuredClone(row));
  }

  /* ---- leitura de apoio ---- */

  private lots(scope: InventoryScope): InventoryLot[] {
    return this.ledger.lotRows(scope).map((lot) => {
      const patch = this.state.patches.find((row) => same(row, scope) && row.lotId === lot.id);
      return patch
        ? { ...lot, manufacturedOn: patch.manufacturedOn, supplierPartyId: patch.supplierPartyId, expiresOn: patch.expiresOn }
        : { ...lot };
    });
  }

  private async productNames(scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, { name: string; tracksExpiry: boolean }>> {
    const products = await this.ledger.loadProducts(undefined, scope, productIds);
    return new Map([...products.entries()].map(([id, row]) => [id, { name: row.name, tracksExpiry: row.tracksExpiry }]));
  }

  private onHandByLot(scope: InventoryScope, locationIds?: readonly string[]): Map<string, number> {
    const allowed = locationIds ? new Set(locationIds.map((id) => id.toLowerCase())) : undefined;
    const sums = new Map<string, number>();
    for (const row of this.ledger.balanceRows(scope)) {
      if (row.lotId === null || (allowed && !allowed.has(row.locationId))) continue;
      sums.set(row.lotId, (sums.get(row.lotId) ?? 0) + row.onHandMilli);
    }
    return sums;
  }

  /* ---- LotRepository ---- */

  async listLotBalances(_tx: unknown, scope: InventoryScope, filter: LotBalanceFilter): Promise<{ rows: LotBalanceRow[]; total: number }> {
    const locations = new Map(this.ledger.locationRows(scope).map((row) => [row.id, row]));
    const allowed = new Set(filter.locationIds.map((id) => id.toLowerCase()));
    const lots = new Map(this.lots(scope).map((lot) => [lot.id, lot]));
    const names = await this.productNames(scope, [...lots.values()].map((lot) => lot.productId));
    const rows: LotBalanceRow[] = [];
    for (const balance of this.ledger.balanceRows(scope)) {
      const lot = balance.lotId ? lots.get(balance.lotId) : undefined;
      const location = locations.get(balance.locationId);
      if (!lot || !location || balance.onHandMilli <= 0 || !allowed.has(balance.locationId)) continue;
      if (filter.productId !== undefined && lot.productId !== filter.productId.toLowerCase()) continue;
      if (filter.expiringBefore !== undefined && (lot.expiresOn === null || lot.expiresOn > filter.expiringBefore)) continue;
      rows.push({
        ...lot, productName: names.get(lot.productId)?.name ?? '', locationId: location.id, locationCode: location.code, businessUnitId: location.businessUnitId,
        onHandMilli: balance.onHandMilli, reservedMilli: balance.reservedMilli, blockedMilli: balance.blockedMilli,
      });
    }
    rows.sort((left, right) => compareNullsLast(left.expiresOn, right.expiresOn) || left.code.localeCompare(right.code) || left.id.localeCompare(right.id)
      || left.locationCode.localeCompare(right.locationCode) || left.locationId.localeCompare(right.locationId));
    return { rows: rows.slice(filter.offset, filter.offset + filter.limit), total: rows.length };
  }

  async findLot(_tx: unknown, scope: InventoryScope, lotId: string): Promise<InventoryLot | null> {
    return this.lots(scope).find((lot) => lot.id === lotId.toLowerCase()) ?? null;
  }

  async lotStockLocationIds(_tx: unknown, scope: InventoryScope, lotId: string): Promise<string[]> {
    const id = lotId.toLowerCase();
    return [...new Set(this.ledger.balanceRows(scope)
      .filter((row) => row.lotId === id && (row.onHandMilli > 0 || row.reservedMilli > 0 || row.blockedMilli > 0))
      .map((row) => row.locationId))].sort();
  }

  async hasMovements(_tx: unknown, scope: InventoryScope, lotId: string): Promise<boolean> {
    return this.ledger.movements(scope).some((movement) => movement.lotId === lotId.toLowerCase());
  }

  async productTracksExpiry(_tx: unknown, scope: InventoryScope, productId: string): Promise<boolean> {
    return (await this.productNames(scope, [productId.toLowerCase()])).get(productId.toLowerCase())?.tracksExpiry ?? false;
  }

  async supplierExists(_tx: unknown, scope: InventoryScope, partyId: string, reaches?: PartyReach): Promise<boolean> {
    return this.state.suppliers.some((row) => same(row, scope) && row.partyId === partyId.toLowerCase() && reaches?.({ id: row.partyId }) !== false);
  }

  async updateLot(_tx: unknown, scope: InventoryScope, _actorId: string, lotId: string, update: LotUpdate): Promise<void> {
    const lot = await this.findLot(undefined, scope, lotId);
    if (!lot) throw new InventoryLotError('INVENTORY_LOT_CONCURRENT_UPDATE');
    if (update.manufacturedOn !== null && update.expiresOn !== null && update.manufacturedOn > update.expiresOn) throw new InventoryLotError('INVENTORY_LOT_DATES_INVALID');
    if (update.expiresOn === null && (await this.productTracksExpiry(undefined, scope, lot.productId))) throw new InventoryLotError('INVENTORY_LOT_EXPIRY_REQUIRED');
    if (update.supplierPartyId !== null && !(await this.supplierExists(undefined, scope, update.supplierPartyId))) throw new InventoryLotError('INVENTORY_LOT_SUPPLIER_NOT_FOUND');
    this.state.patches = this.state.patches.filter((row) => !(same(row, scope) && row.lotId === lot.id));
    this.state.patches.push({ ...scope, lotId: lot.id, ...update });
  }

  async expiryAlertDays(_tx: unknown, scope: InventoryScope): Promise<number> {
    return this.state.alertDays.find((row) => same(row, scope))?.days ?? DEFAULT_EXPIRY_ALERT_DAYS;
  }

  async expiringLots(_tx: unknown, scope: InventoryScope, filter: ExpiringLotFilter): Promise<ExpiringLotCandidate[]> {
    const onHand = this.onHandByLot(scope);
    const candidates: ExpiringLotCandidate[] = [];
    for (const lot of this.lots(scope)) {
      const qty = onHand.get(lot.id) ?? 0;
      if (lot.expiresOn === null || qty <= 0) continue;
      const daysLeft = daysBetween(filter.today, lot.expiresOn);
      if (daysLeft > filter.alertDays) continue;
      const band = daysLeft <= 0 ? 0 : filter.alertDays > 7 && daysLeft <= 7 ? 7 : filter.alertDays;
      const alerted = this.state.alerts.filter((row) => same(row, scope) && row.lotId === lot.id).map((row) => row.thresholdDays);
      if (alerted.some((threshold) => threshold <= band)) continue;
      candidates.push({ lotId: lot.id, productId: lot.productId, code: lot.code, expiresOn: lot.expiresOn, onHandMilli: qty,
        alertedMinThreshold: alerted.length === 0 ? null : Math.min(...alerted) });
    }
    candidates.sort((left, right) => left.expiresOn.localeCompare(right.expiresOn) || left.code.localeCompare(right.code) || left.lotId.localeCompare(right.lotId));
    return candidates.slice(0, filter.limit);
  }

  async insertExpiryAlert(_tx: unknown, scope: InventoryScope, actorId: string, alert: Omit<LotExpiryAlertRow, 'createdAt'>): Promise<boolean> {
    if (this.state.alerts.some((row) => same(row, scope) && (row.id === alert.id || (row.lotId === alert.lotId && row.thresholdDays === alert.thresholdDays)))) return false;
    if (alert.onHandMilli <= 0) throw new Error('alerta sem saldo (CHECK inventory_lot_expiry_alerts_on_hand_check)');
    this.seq += 1;
    this.state.alerts.push({ ...scope, ...alert, createdBy: actorId, createdAt: new Date(this.clock.now().getTime() + this.seq).toISOString() });
    return true;
  }

  async listExpiryAlerts(_tx: unknown, scope: InventoryScope, filter: { locationIds: readonly string[]; limit: number }): Promise<{ rows: ExpiryAlertBellRow[]; total: number }> {
    const visible = this.onHandByLot(scope, filter.locationIds);
    const lots = new Map(this.lots(scope).map((lot) => [lot.id, lot]));
    const latest = new Map<string, Scoped<LotExpiryAlertRow>>();
    const ordered = this.state.alerts.filter((row) => same(row, scope))
      .sort((left, right) => left.lotId.localeCompare(right.lotId) || left.thresholdDays - right.thresholdDays || right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id));
    for (const row of ordered) if (!latest.has(row.lotId)) latest.set(row.lotId, row);
    const names = await this.productNames(scope, [...latest.values()].map((row) => row.productId));
    const rows: ExpiryAlertBellRow[] = [];
    for (const row of latest.values()) {
      const qty = visible.get(row.lotId) ?? 0;
      const lot = lots.get(row.lotId);
      if (qty <= 0 || !lot) continue;
      rows.push({
        id: row.id, lotId: row.lotId, productId: row.productId, thresholdDays: row.thresholdDays, expiresOn: row.expiresOn, onHandMilli: row.onHandMilli,
        businessDate: row.businessDate, createdAt: row.createdAt, lotCode: lot.code, productName: names.get(row.productId)?.name ?? '', visibleOnHandMilli: qty,
      });
    }
    rows.sort((left, right) => left.expiresOn.localeCompare(right.expiresOn) || left.thresholdDays - right.thresholdDays
      || right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id));
    return { rows: rows.slice(0, filter.limit), total: rows.length };
  }
}

function compareNullsLast(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left < right ? -1 : 1;
}
