/*
 * F5-E3: a execução da OS em memória para os testes de unidade e de rota — o razão REAL da B2 (`StockLedgerService` sobre
 * `InMemoryStockLedgerRepository`, a conta de custo médio é a de produção), a agenda REAL da E2 (`AppointmentService` sobre
 * o repositório em memória) e um dublê da porta de reservas da B4 que grava no MESMO estado do razão em memória
 * (`seedReservation`; liberar = a reserva sai de "ativa" e o reservado volta ao disponível, pelo `expireReservation`).
 * Tudo SINTETICO. Cada transação da OS desfaz junto o estoque, a agenda e as tabelas da execução quando o trabalho falha.
 */
import { randomUUID } from 'node:crypto';

import { AppointmentService, InMemoryAppointmentRepository } from '../../api/src/appointments/index.js';
import { InMemoryStockLedgerRepository, InventoryLedgerError, StockLedgerService } from '../../api/src/inventory/ledger/index.js';
import {
  SERVICE_ORDER_LABOR_OVERLAP_CONSTRAINT,
  SERVICE_ORDER_RESERVATION_OWNER,
  SERVICE_ORDER_STOCK_ORIGIN,
  createServiceOrderExecutionHooks,
  createServiceOrderExecutionModule,
  createServiceOrderModule,
  inMemoryServiceOrderBackend,
} from '../../api/src/service-orders/index.js';
import { resolveUnitPrice } from '../../api/src/pricing/resolve-price.js';
import { businessToday } from '../../shared/src/business-date.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './service-order-sintetico.js';

import type { Appointment } from '../../api/src/appointments/index.js';
import type { InventoryScope, LedgerProductRow } from '../../api/src/inventory/ledger/index.js';
import type { LedgerReservationRow } from '../../api/src/inventory/ledger/stock-ledger.repository.js';
import type { HoldOptions, ReservationOwnerFilter, ReserveInput } from '../../api/src/inventory/reservations/reservation.types.js';
import type {
  ConsumedMovementRow, ExecutionRepository, ExecutionReservations, LaborEntryRow, LaborRate, PartMovementRow, ServiceOrderContext, ServiceOrderExecutionDeps,
} from '../../api/src/service-orders/index.js';
import type { PriceList } from '../../api/src/pricing/pricing.types.js';
import type { CapturedAudit } from './service-order-sintetico.js';

const lower = (value: string) => value.toLowerCase();

/** Dublê da porta de reservas da B4 sobre o estado do razão em memória (mesmas recusas: disponível insuficiente → 409). */
export class MemoryReservations implements ExecutionReservations<unknown> {
  private readonly byOwner = new Map<string, string[]>();

  constructor(private readonly ledger: InMemoryStockLedgerRepository) {}

  async reserveMany(tx: unknown, scope: InventoryScope, _actorId: string, inputs: readonly ReserveInput[], options: HoldOptions<unknown> = {}): Promise<Array<{ reservationId: string; replayed: boolean }>> {
    const results: Array<{ reservationId: string; replayed: boolean }> = [];
    for (const input of inputs) {
      const existing = this.active(scope, input.owner.id).find((row) => row.ownerLineId === input.owner.lineId);
      if (existing) {
        results.push({ reservationId: existing.id, replayed: true });
        continue;
      }
      const [balance] = (await this.ledger.readLocationBalances(undefined, scope, [{ locationId: lower(input.locationId), productId: lower(input.productId) }]))
        .filter((row) => row.lotId === (input.lotId === null ? null : lower(input.lotId)));
      const available = balance ? balance.onHandMilli - balance.reservedMilli - balance.blockedMilli : 0;
      if (available < input.qtyMilli) {
        throw new InventoryLedgerError('INVENTORY_INSUFFICIENT_STOCK', undefined, {
          productId: lower(input.productId), locationId: lower(input.locationId), lotId: input.lotId, availableQtyMilli: Math.max(0, available), requestedQtyMilli: input.qtyMilli,
        });
      }
      const id = this.ledger.seedReservation(scope, {
        locationId: lower(input.locationId), productId: lower(input.productId), lotId: input.lotId === null ? null : lower(input.lotId), qtyMilli: input.qtyMilli,
        ownerKind: input.owner.kind, ownerId: input.owner.id, ownerLineId: input.owner.lineId,
      });
      this.byOwner.set(input.owner.id, [...(this.byOwner.get(input.owner.id) ?? []), id]);
      results.push({ reservationId: id, replayed: false });
      await options.audit?.({ action: 'inventory.reservation.create', resource: 'inventory_reservations', recordId: id, summary: 'Reserva (dublê SINTETICO).' }, tx);
    }
    return results;
  }

  async release(tx: unknown, scope: InventoryScope, _actorId: string, owner: ReservationOwnerFilter, _reason: string, options: HoldOptions<unknown> = {}): Promise<number> {
    const rows = this.active(scope, owner.id).filter((row) => owner.lineId === undefined || row.ownerLineId === owner.lineId);
    for (const row of rows) {
      this.ledger.expireReservation(scope, row.id);
      await options.audit?.({ action: 'inventory.reservation.release', resource: 'inventory_reservations', recordId: row.id, summary: 'Reserva liberada (dublê SINTETICO).' }, tx);
    }
    return rows.length;
  }

  /** Reservas ativas do dono (o estado volta no ROLLBACK do razão em memória: a reserva desfeita some daqui). */
  active(scope: InventoryScope, ownerId: string): LedgerReservationRow[] {
    return (this.byOwner.get(ownerId) ?? []).flatMap((id) => {
      const row = this.ledger.reservationRow(scope, id);
      return row && row.status === 'ativa' ? [{
        id: row.id, locationId: row.locationId, productId: row.productId, lotId: row.lotId, qtyMilli: row.qtyMilli, ownerKind: row.ownerKind, ownerId: row.ownerId,
        ownerLineId: row.ownerLineId,
      }] : [];
    });
  }
}

/** As tabelas da execução em memória (imita a exclusão de sobreposição do mesmo técnico: 23P01). */
export class MemoryExecutionRepository implements ExecutionRepository<unknown> {
  state: { parts: Array<PartMovementRow & InventoryScope>; labor: Array<LaborEntryRow & InventoryScope> } = { parts: [], labor: [] };
  readonly services = new Map<string, { name: string; salePriceCents: number }>();
  readonly partyLists = new Map<string, PriceList>();

  constructor(private readonly appointments: InMemoryAppointmentRepository) {}

  private same = (scope: InventoryScope) => (row: InventoryScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;

  async insertPartMovements(_tx: unknown, scope: InventoryScope, rows: readonly PartMovementRow[]): Promise<void> {
    for (const row of rows) {
      if (this.state.parts.some((existing) => this.same(scope)(existing) && existing.movementId === row.movementId)) continue;
      this.state.parts.push({ ...row, tenantId: scope.tenantId, companyId: scope.companyId });
    }
  }

  async listPartMovements(_tx: unknown, scope: InventoryScope, orderId: string): Promise<PartMovementRow[]> {
    return this.state.parts.filter((row) => this.same(scope)(row) && row.orderId === orderId).map(({ tenantId: _t, companyId: _c, ...row }) => ({ ...row }));
  }

  private overlaps(scope: InventoryScope, row: LaborEntryRow): boolean {
    if (row.status === 'cancelado') return false;
    const end = (entry: LaborEntryRow) => (entry.endedAt === null ? Number.POSITIVE_INFINITY : Date.parse(entry.endedAt));
    return this.state.labor.some((other) => this.same(scope)(other) && other.id !== row.id && other.status !== 'cancelado' && other.technicianMemberId === row.technicianMemberId
      && Date.parse(other.startedAt) < end(row) && Date.parse(row.startedAt) < end(other));
  }

  async insertLabor(_tx: unknown, scope: InventoryScope, row: LaborEntryRow): Promise<void> {
    if (this.overlaps(scope, row)) throw Object.assign(new Error('conflicting key value violates exclusion constraint'), { code: '23P01', constraint: SERVICE_ORDER_LABOR_OVERLAP_CONSTRAINT });
    this.state.labor.push({ ...row, tenantId: scope.tenantId, companyId: scope.companyId });
  }

  async updateLabor(_tx: unknown, scope: InventoryScope, row: LaborEntryRow, expectedVersion: number): Promise<boolean> {
    const index = this.state.labor.findIndex((existing) => this.same(scope)(existing) && existing.id === row.id && existing.version === expectedVersion);
    if (index < 0) return false;
    if (this.overlaps(scope, row)) throw Object.assign(new Error('conflicting key value violates exclusion constraint'), { code: '23P01', constraint: SERVICE_ORDER_LABOR_OVERLAP_CONSTRAINT });
    this.state.labor[index] = { ...row, tenantId: scope.tenantId, companyId: scope.companyId };
    return true;
  }

  async findLabor(_tx: unknown, scope: InventoryScope, orderId: string, id: string): Promise<LaborEntryRow | null> {
    const row = this.state.labor.find((existing) => this.same(scope)(existing) && existing.orderId === orderId && existing.id === id);
    return row ? (({ tenantId: _t, companyId: _c, ...rest }) => ({ ...rest }))(row) : null;
  }

  async listLabor(_tx: unknown, scope: InventoryScope, orderId: string): Promise<LaborEntryRow[]> {
    return this.state.labor.filter((row) => this.same(scope)(row) && row.orderId === orderId)
      .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || (a.id < b.id ? -1 : 1))
      .map(({ tenantId: _t, companyId: _c, ...row }) => ({ ...row }));
  }

  async laborRate(_tx: unknown, _scope: InventoryScope, input: { serviceProductId: string; customerPartyId: string; on: string }): Promise<LaborRate | null> {
    const service = this.services.get(lower(input.serviceProductId));
    if (!service) return null;
    const resolved = resolveUnitPrice({
      item: { id: lower(input.serviceProductId), type: 'servico', salePriceCents: service.salePriceCents, variants: [] }, priceList: this.partyLists.get(input.customerPartyId) ?? null,
      on: input.on,
    });
    return { hourlyRateCents: resolved.unitPriceCents, source: resolved.source, serviceName: service.name };
  }

  async activeAppointment(_tx: unknown, scope: InventoryScope, orderId: string): Promise<{ id: string; professionalMemberId: string; version: number } | null> {
    const rows = await this.appointments.listAppointments({ inMemory: true }, scope, { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z', status: ['agendado', 'confirmado'] },
      { ownerId: null, unitIds: null });
    const row = rows.find((candidate) => candidate.serviceOrderId === orderId);
    return row ? { id: row.id, professionalMemberId: row.professionalMemberId, version: row.version } : null;
  }

  /** Como no Postgres: o ativo primeiro; sem ativo, o último criado (`created_at DESC, id DESC`). */
  async appointmentOf(_tx: unknown, scope: InventoryScope, orderId: string): Promise<Appointment | null> {
    const active = (status: string) => status === 'agendado' || status === 'confirmado';
    const rows = (await this.appointments.listAppointments({ inMemory: true }, scope, { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' },
      { ownerId: null, unitIds: null })).filter((candidate) => candidate.serviceOrderId === orderId)
      .sort((a, b) => Number(active(b.status)) - Number(active(a.status)) || Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? 1 : -1));
    const row = rows[0];
    return row ? { ...row, durationMin: Math.round((Date.parse(row.endsAt) - Date.parse(row.startsAt)) / 60_000) } : null;
  }
}

export type ExecucaoMemoria = ReturnType<typeof createExecucaoMemoria>;

/** Monta OS + execução em memória para uma empresa (escopo fixo). */
export function createExecucaoMemoria(scope: InventoryScope, options: { start?: string } = {}) {
  const clock = { at: new Date(options.start ?? '2026-12-14T13:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const ledgerRepository = new InMemoryStockLedgerRepository();
  const today = () => businessToday(clock.now());
  const ledger = new StockLedgerService<unknown>(ledgerRepository, { today });
  const reservations = new MemoryReservations(ledgerRepository);
  const appointmentsRepository = new InMemoryAppointmentRepository();
  const repository = new MemoryExecutionRepository(appointmentsRepository);
  const deps: ServiceOrderExecutionDeps<unknown> = {
    stock: ledger,
    reservations,
    reads: {
      products: (tx, s, ids) => ledgerRepository.loadProducts(tx, s, ids),
      locations: (tx, s, ids) => ledgerRepository.loadLocations(tx, s, ids),
      lotBalances: (tx, s, locationId, productId) => ledgerRepository.readLocationBalances(tx, s, [{ locationId: lower(locationId), productId: lower(productId) }]),
      activeReservations: async (_tx, s, orderId) => reservations.active(s, orderId),
      consumedMovements: async (_tx, s, orderId): Promise<ConsumedMovementRow[]> => ledgerRepository.movements(s)
        .filter((row) => row.kind === 'service_order_consume' && row.locationId !== null && row.originKind === SERVICE_ORDER_STOCK_ORIGIN && row.originId === orderId)
        .map((row) => ({ id: row.id, itemId: row.originLineId!, productId: row.productId, locationId: row.locationId!, lotId: row.lotId, qtyMilli: Math.abs(row.qtyMilli), valueCents: Math.abs(row.valueCents) })),
      returnedTotals: (tx, s, ids) => ledgerRepository.returnedTotals(tx, s, ids),
    },
    repository,
    appointments: new AppointmentService<unknown>({
      backend: { repository: appointmentsRepository, transaction: async () => { throw new Error('a agenda da OS roda na transação da OS'); } },
      clock,
    }),
    now: () => clock.now(),
    today,
  };
  const hooks = createServiceOrderExecutionHooks(deps);
  const backend = inMemoryServiceOrderBackend({
    execution: hooks,
    // A transação da OS desfaz junto o estoque (razão em memória), a agenda e as tabelas da execução.
    around: async <T>(work: () => Promise<T>): Promise<T> => {
      const agenda = appointmentsRepository.snapshot();
      const execution = structuredClone(repository.state);
      try {
        return await ledgerRepository.transaction(() => work());
      } catch (error) {
        appointmentsRepository.restore(agenda);
        repository.state = execution;
        throw error;
      }
    },
  });
  const module = createServiceOrderModule<unknown>({ backend, storage: new MemoryServiceOrderStorage(), clock });
  const execution = createServiceOrderExecutionModule(module, deps);

  const audits: CapturedAudit[] = [];
  const ctx = (actor = 'dono-1', extra: { ownOnly?: boolean; unitIds?: readonly string[] | null } = {}): ServiceOrderContext =>
    serviceOrderContext(scope, actor, { ownOnly: extra.ownOnly ?? false, unitIds: extra.unitIds ?? null, audits });

  /** Produto com estoque inicial (entrada com custo) num depósito. */
  async function seedStock(input: { productId?: string; locationId: string; qtyMilli: number; valueCents: number; lot?: { id: string; code: string; expiresOn: string | null } }) {
    const productId = lower(input.productId ?? randomUUID());
    await ledgerRepository.transaction(async () => {
      await ledger.post(undefined, scope, 'teste:estoque', [{
        kind: 'entry', productId, locationId: input.locationId, lotId: input.lot?.id ?? null, qtyMilli: input.qtyMilli, valueCents: input.valueCents,
        origin: { kind: 'teste', id: randomUUID() }, effectKey: `teste:entrada:${randomUUID()}`, reason: 'Estoque inicial SINTETICO',
      }]);
    });
    return productId;
  }

  function addProduct(product: Partial<LedgerProductRow> & { productId: string; name?: string }) {
    ledgerRepository.seedProduct(scope, product);
    backend.repository.addProduct(scope, lower(product.productId));
  }

  function addLocation(location: { id: string; code: string; businessUnitId?: string | null; isDefaultForSales?: boolean }) {
    ledgerRepository.seedLocation(scope, { ...location, isDefaultForSales: location.isDefaultForSales ?? false });
  }

  for (const member of ['dono-1', 'tecnico-1', 'tecnico-2', 'vendedor-1']) {
    backend.repository.addMember(scope, member);
    appointmentsRepository.addMember(scope, member);
  }

  return {
    scope, clock, ledger, ledgerRepository, reservations, appointmentsRepository, repository, deps, hooks, backend, module, execution, audits, ctx, seedStock, addProduct, addLocation,
    ownerKind: SERVICE_ORDER_RESERVATION_OWNER,
    /** Cliente da OS (nas duas: OS e agenda). */
    addCustomer(id: string) {
      backend.repository.addParty(scope, id);
      appointmentsRepository.addParty(scope, id);
    },
    /** A OS aberta precisa existir também na agenda em memória (a E2 confere a OS visível). */
    linkOrder(order: { id: string; technicianMemberId: string | null; vendorMemberId: string | null }) {
      appointmentsRepository.addServiceOrder(scope, order);
    },
  };
}
