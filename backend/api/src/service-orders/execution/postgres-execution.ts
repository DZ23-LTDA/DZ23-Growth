/**
 * F5-E3: a execução da OS no Postgres (dz23_app, RLS por empresa). Tudo na transação da OS (`withTenantScope` de quem chama):
 * nenhuma função abre conexão (`f5-sem-segunda-conexao.test.ts`). O estoque entra pelas portas — razão da B2
 * (`StockLedgerService` sobre `PostgresStockLedgerRepository`) e reservas da B4 (`InventoryReservationService`) — e a agenda
 * pela porta da E2 (`AppointmentService.*Within`). Leituras com `ORDER BY` total (último critério = `id`).
 */
import { sql } from 'drizzle-orm';

import { numericToCents } from '../../../../shared/src/money.js';
import { numericToQtyMilli, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { AppointmentService } from '../../appointments/appointment.service.js';
import { PostgresAppointmentRepository } from '../../appointments/appointment.repository.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../../inventory/ledger/index.js';
import { PostgresInventoryHoldRepository } from '../../inventory/reservations/reservation.repository.js';
import { InventoryReservationService } from '../../inventory/reservations/reservation.service.js';
import { resolveUnitPrice } from '../../pricing/resolve-price.js';
import { createServiceOrderExecutionHooks } from './execution-hooks.js';
import { SERVICE_ORDER_RESERVATION_OWNER, SERVICE_ORDER_STOCK_ORIGIN } from './execution.types.js';

import type { SQL } from 'drizzle-orm';
import type { Appointment } from '../../appointments/appointment.types.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { InventoryScope, LedgerLocationRow, LedgerProductRow } from '../../inventory/ledger/index.js';
import type { LedgerReservationRow, LocationBalanceRow, ReturnedTotals } from '../../inventory/ledger/stock-ledger.repository.js';
import type { PriceListRule } from '../../pricing/pricing.types.js';
import type { ServiceOrderExecutionHooks } from '../orders/order.repository.js';
import type {
  ConsumedMovementRow, ExecutionReads, ExecutionRepository, LaborEntryRow, LaborPriceSource, LaborRate, PartMovementRow, ServiceOrderExecutionDeps,
} from './execution.types.js';

type Tx = DatabaseTransaction;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const rowsOf = async <T>(tx: Tx, query: SQL): Promise<T[]> => (await tx.execute(query)).rows as T[];
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

function toInteger(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) throw new RangeError('SERVICE_ORDER_INTEGER_OUT_OF_RANGE');
  return parsed;
}

function cents(value: unknown): number {
  const parsed = numericToCents(value === null || value === undefined ? null : String(value));
  if (parsed === null) throw new RangeError('SERVICE_ORDER_MONEY_INVALID');
  return parsed;
}

/** Leituras de estoque na transação da OS (sem trava). */
export class PostgresExecutionReads implements ExecutionReads<Tx> {
  constructor(private readonly ledger = new PostgresStockLedgerRepository()) {}

  businessTimeZone(tx: Tx, scope: InventoryScope): Promise<string> {
    return this.ledger.businessTimeZone(tx, scope);
  }

  products(tx: Tx, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>> {
    return this.ledger.loadProducts(tx, scope, productIds.filter((id) => UUID.test(id)));
  }

  locations(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>> {
    return this.ledger.loadLocations(tx, scope, locationIds.filter((id) => UUID.test(id)));
  }

  lotBalances(tx: Tx, scope: InventoryScope, locationId: string, productId: string): Promise<LocationBalanceRow[]> {
    return this.ledger.readLocationBalances(tx, scope, [{ locationId: locationId.toLowerCase(), productId: productId.toLowerCase() }]);
  }

  async activeReservations(tx: Tx, scope: InventoryScope, orderId: string): Promise<LedgerReservationRow[]> {
    const rows = await rowsOf<Record<string, unknown>>(tx, sql`
      SELECT r.id::text AS id, r.location_id::text AS location_id, r.product_id::text AS product_id, r.lot_id::text AS lot_id, r.quantity::text AS quantity,
             r.owner_kind, r.owner_id, r.owner_line_id
        FROM public.inventory_reservations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.status = 'ativa'
         AND r.owner_kind = ${SERVICE_ORDER_RESERVATION_OWNER} AND r.owner_id = ${orderId}
       ORDER BY r.created_at, r.id`);
    return rows.map((row) => ({
      id: String(row.id), locationId: String(row.location_id), productId: String(row.product_id), lotId: text(row.lot_id), qtyMilli: numericToQtyMilli(String(row.quantity)),
      ownerKind: String(row.owner_kind), ownerId: String(row.owner_id), ownerLineId: String(row.owner_line_id),
    }));
  }

  async consumedMovements(tx: Tx, scope: InventoryScope, orderId: string): Promise<ConsumedMovementRow[]> {
    const rows = await rowsOf<Record<string, unknown>>(tx, sql`
      SELECT m.id::text AS id, m.origin_line_id, m.product_id::text AS product_id, m.location_id::text AS location_id, m.lot_id::text AS lot_id,
             m.quantity::text AS quantity, m.value_cents::text AS value_cents
        FROM public.inventory_stock_movements AS m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.origin_kind = ${SERVICE_ORDER_STOCK_ORIGIN} AND m.origin_id = ${orderId}
         AND m.movement_type = 'service_order_consume' AND m.location_id IS NOT NULL
       ORDER BY m.created_at, m.id`);
    return rows.map((row) => ({
      id: String(row.id), itemId: String(row.origin_line_id), productId: String(row.product_id), locationId: String(row.location_id), lotId: text(row.lot_id),
      qtyMilli: Math.abs(numericToQtyMilli(String(row.quantity))), valueCents: Math.abs(toInteger(row.value_cents)),
    }));
  }

  returnedTotals(tx: Tx, scope: InventoryScope, movementIds: readonly string[]): Promise<Map<string, ReturnedTotals>> {
    return this.ledger.returnedTotals(tx, scope, movementIds);
  }
}

const LABOR_COLUMNS = sql`l.id::text AS id, l.service_order_id::text AS service_order_id, l.technician_member_id, l.service_product_id::text AS service_product_id,
  l.price_source, l.source, l.status, ${iso('l.started_at')} AS started_at, ${iso('l.ended_at')} AS ended_at, l.minutes, l.hourly_rate_cents::text AS hourly_rate_cents,
  l.total_cents::text AS total_cents, l.item_id::text AS item_id, l.cancel_reason, l.approved_by, ${iso('l.approved_at')} AS approved_at, l.version,
  ${iso('l.created_at')} AS created_at, l.created_by, ${iso('l.updated_at')} AS updated_at, l.updated_by`;

function laborFrom(row: Record<string, unknown>): LaborEntryRow {
  return {
    id: String(row.id), orderId: String(row.service_order_id), technicianMemberId: String(row.technician_member_id), serviceProductId: String(row.service_product_id),
    priceSource: String(row.price_source) as LaborPriceSource, source: String(row.source) as LaborEntryRow['source'], status: String(row.status) as LaborEntryRow['status'],
    startedAt: String(row.started_at), endedAt: text(row.ended_at), minutes: row.minutes === null ? null : toInteger(row.minutes),
    hourlyRateCents: toInteger(row.hourly_rate_cents), totalCents: row.total_cents === null ? null : toInteger(row.total_cents), itemId: text(row.item_id),
    cancelReason: text(row.cancel_reason), approvedBy: text(row.approved_by), approvedAt: text(row.approved_at), version: toInteger(row.version),
    createdAt: String(row.created_at), createdBy: String(row.created_by), updatedAt: String(row.updated_at), updatedBy: text(row.updated_by),
  };
}

/** As tabelas da execução (migração 20261213000850) e as leituras de preço e agenda. */
export class PostgresExecutionRepository implements ExecutionRepository<Tx> {
  async insertPartMovements(tx: Tx, scope: InventoryScope, rows: readonly PartMovementRow[]): Promise<void> {
    for (const row of rows) {
      await tx.execute(sql`
        INSERT INTO public.service_order_part_movements (id, tenant_id, company_id, service_order_id, item_id, movement_id, product_id, kind, qty, value_cents,
          reason, created_at, created_by)
        VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.orderId}::uuid, ${row.itemId}::uuid, ${row.movementId}::uuid, ${row.productId}::uuid,
          ${row.kind}, ${quantityToDecimalString(row.qtyMilli)}::numeric, ${row.valueCents}, ${row.reason}, ${row.createdAt}::timestamptz, ${row.createdBy})
        ON CONFLICT (tenant_id, company_id, movement_id) DO NOTHING`);
    }
  }

  async listPartMovements(tx: Tx, scope: InventoryScope, orderId: string): Promise<PartMovementRow[]> {
    const rows = await rowsOf<Record<string, unknown>>(tx, sql`
      SELECT p.id::text AS id, p.service_order_id::text AS service_order_id, p.item_id::text AS item_id, p.movement_id::text AS movement_id,
             p.product_id::text AS product_id, p.kind, p.qty::text AS qty, p.value_cents::text AS value_cents, p.reason, ${iso('p.created_at')} AS created_at, p.created_by
        FROM public.service_order_part_movements AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.service_order_id = ${orderId}::uuid
       ORDER BY p.created_at, p.id`);
    return rows.map((row) => ({
      id: String(row.id), orderId: String(row.service_order_id), itemId: String(row.item_id), movementId: String(row.movement_id), productId: String(row.product_id),
      kind: String(row.kind) as PartMovementRow['kind'], qtyMilli: numericToQtyMilli(String(row.qty)), valueCents: toInteger(row.value_cents), reason: text(row.reason),
      createdAt: String(row.created_at), createdBy: String(row.created_by),
    }));
  }

  async insertLabor(tx: Tx, scope: InventoryScope, row: LaborEntryRow): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.service_order_labor_entries (id, tenant_id, company_id, service_order_id, technician_member_id, service_product_id, price_source, source,
        status, started_at, ended_at, minutes, hourly_rate_cents, total_cents, item_id, version, created_at, updated_at, created_by, updated_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.orderId}::uuid, ${row.technicianMemberId}, ${row.serviceProductId}::uuid, ${row.priceSource},
        ${row.source}, ${row.status}, ${row.startedAt}::timestamptz, ${row.endedAt}::timestamptz, ${row.minutes}, ${row.hourlyRateCents}, ${row.totalCents},
        ${row.itemId}::uuid, ${row.version}, ${row.createdAt}::timestamptz, ${row.updatedAt}::timestamptz, ${row.createdBy}, ${row.updatedBy})`);
  }

  async updateLabor(tx: Tx, scope: InventoryScope, row: LaborEntryRow, expectedVersion: number): Promise<boolean> {
    const result = await tx.execute(sql`
      UPDATE public.service_order_labor_entries AS l
         SET status = ${row.status}, ended_at = ${row.endedAt}::timestamptz, minutes = ${row.minutes}, total_cents = ${row.totalCents}, item_id = ${row.itemId}::uuid,
             cancel_reason = ${row.cancelReason}, approved_by = ${row.approvedBy}, approved_at = ${row.approvedAt}::timestamptz, version = ${row.version},
             updated_at = ${row.updatedAt}::timestamptz, updated_by = ${row.updatedBy}
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.id = ${row.id}::uuid AND l.version = ${expectedVersion}`);
    return (result.rowCount ?? 0) === 1;
  }

  async findLabor(tx: Tx, scope: InventoryScope, orderId: string, id: string): Promise<LaborEntryRow | null> {
    if (!UUID.test(id)) return null;
    const [row] = await rowsOf<Record<string, unknown>>(tx, sql`
      SELECT ${LABOR_COLUMNS} FROM public.service_order_labor_entries AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.service_order_id = ${orderId}::uuid AND l.id = ${id}::uuid`);
    return row ? laborFrom(row) : null;
  }

  async listLabor(tx: Tx, scope: InventoryScope, orderId: string): Promise<LaborEntryRow[]> {
    const rows = await rowsOf<Record<string, unknown>>(tx, sql`
      SELECT ${LABOR_COLUMNS} FROM public.service_order_labor_entries AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.service_order_id = ${orderId}::uuid
       ORDER BY l.started_at, l.id`);
    return rows.map(laborFrom);
  }

  /**
   * Valor hora pela tabela de preço: a lista padrão do cliente (ativa, na validade, para serviços) e, sem ela, o preço do
   * serviço no catálogo (`resolveUnitPrice`, a mesma regra da venda). O serviço precisa ser do tipo serviço e ativo.
   */
  async laborRate(tx: Tx, scope: InventoryScope, input: { serviceProductId: string; customerPartyId: string; on: string }): Promise<LaborRate | null> {
    if (!UUID.test(input.serviceProductId)) return null;
    const [item] = await rowsOf<Record<string, unknown>>(tx, sql`
      SELECT c.id::text AS id, c.name, c.sale_price::text AS sale_price FROM public.catalog_items AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${input.serviceProductId}::uuid
         AND c.type = 'servico' AND c.active AND c.deleted_at IS NULL`);
    if (!item) return null;
    const [party] = UUID.test(input.customerPartyId) ? await rowsOf<Record<string, unknown>>(tx, sql`
      SELECT p.default_price_list_id::text AS list_id FROM public.parties AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${input.customerPartyId}::uuid`) : [];
    let priceList: PriceListRule | null = null;
    const listId = text(party?.list_id);
    if (listId) {
      const [list] = await rowsOf<Record<string, unknown>>(tx, sql`
        SELECT l.id::text AS id, l.name, l.kind, l.adjustment_bp, l.applies_to, l.valid_from::text AS valid_from, l.valid_to::text AS valid_to, l.active
          FROM public.price_lists AS l
         WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.id = ${listId}::uuid AND l.deleted_at IS NULL`);
      if (list) {
        const entries = await rowsOf<Record<string, unknown>>(tx, sql`
          SELECT i.item_id::text AS item_id, i.variant_id::text AS variant_id, i.price::text AS price FROM public.price_list_items AS i
           WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.price_list_id = ${listId}::uuid AND i.item_id = ${input.serviceProductId}::uuid
           ORDER BY i.variant_id NULLS FIRST, i.id`);
        priceList = {
          id: String(list.id), name: String(list.name), kind: String(list.kind) as PriceListRule['kind'],
          ...(list.adjustment_bp === null ? {} : { adjustmentBp: toInteger(list.adjustment_bp) }),
          appliesTo: String(list.applies_to) as PriceListRule['appliesTo'],
          ...(list.valid_from ? { validFrom: String(list.valid_from) } : {}), ...(list.valid_to ? { validTo: String(list.valid_to) } : {}),
          active: list.active === true,
          items: entries.map((entry) => ({ itemId: String(entry.item_id), ...(entry.variant_id ? { variantId: String(entry.variant_id) } : {}), priceCents: cents(entry.price) })),
        };
      }
    }
    const resolved = resolveUnitPrice({ item: { id: String(item.id), type: 'servico', salePriceCents: cents(item.sale_price), variants: [] }, priceList, on: input.on });
    return { hourlyRateCents: resolved.unitPriceCents, source: resolved.source, serviceName: String(item.name) };
  }

  async activeAppointment(tx: Tx, scope: InventoryScope, orderId: string): Promise<{ id: string; professionalMemberId: string; version: number } | null> {
    const [row] = await rowsOf<Record<string, unknown>>(tx, sql`
      SELECT a.id::text AS id, a.professional_member_id, a.version FROM public.appointments AS a
       WHERE a.tenant_id = ${scope.tenantId} AND a.company_id = ${scope.companyId} AND a.service_order_id = ${orderId}::uuid
         AND a.status = ANY (ARRAY['agendado', 'confirmado'])
       ORDER BY a.starts_at, a.id LIMIT 1`);
    return row ? { id: String(row.id), professionalMemberId: String(row.professional_member_id), version: toInteger(row.version) } : null;
  }

  async appointmentOf(tx: Tx, scope: InventoryScope, orderId: string): Promise<Appointment | null> {
    if (!UUID.test(orderId)) return null;
    const [row] = await rowsOf<Record<string, unknown>>(tx, sql`
      SELECT a.id::text AS id, a.professional_member_id, a.customer_party_id::text AS customer_party_id, a.service_order_id::text AS service_order_id,
             a.business_unit_id::text AS business_unit_id, ${iso('a.starts_at')} AS starts_at, ${iso('a.ends_at')} AS ends_at, a.status, a.type, a.title, a.notes,
             a.outside_working_hours, a.version, a.legacy_record_id::text AS legacy_record_id, a.crm_opportunity_id::text AS crm_opportunity_id, ${iso('a.created_at')} AS created_at,
             ${iso('a.updated_at')} AS updated_at, a.created_by, a.updated_by
        FROM public.appointments AS a
       WHERE a.tenant_id = ${scope.tenantId} AND a.company_id = ${scope.companyId} AND a.service_order_id = ${orderId}::uuid
       ORDER BY (a.status = ANY (ARRAY['agendado', 'confirmado'])) DESC, a.created_at DESC, a.id DESC LIMIT 1`);
    if (!row) return null;
    const startsAt = String(row.starts_at);
    const endsAt = String(row.ends_at);
    return {
      id: String(row.id), professionalMemberId: String(row.professional_member_id), customerPartyId: text(row.customer_party_id), serviceOrderId: text(row.service_order_id),
      businessUnitId: text(row.business_unit_id), startsAt, endsAt, durationMin: Math.round((Date.parse(endsAt) - Date.parse(startsAt)) / 60_000),
      status: String(row.status) as Appointment['status'], type: String(row.type) as Appointment['type'], title: String(row.title), notes: text(row.notes),
      outsideWorkingHours: row.outside_working_hours === true, version: toInteger(row.version), legacyRecordId: text(row.legacy_record_id),
      opportunityId: text(row.crm_opportunity_id), createdAt: String(row.created_at), updatedAt: String(row.updated_at), createdBy: String(row.created_by), updatedBy: text(row.updated_by),
    };
  }
}

/** As dependências da execução no Postgres (sem conexão própria: tudo na transação recebida). */
export function postgresServiceOrderExecutionDeps(options: { now?: () => Date } = {}): ServiceOrderExecutionDeps<Tx> {
  const ledgerRepository = new PostgresStockLedgerRepository();
  const now = options.now ?? (() => new Date());
  return {
    stock: new StockLedgerService<Tx>(ledgerRepository),
    reservations: new InventoryReservationService<Tx>(new PostgresInventoryHoldRepository(), { now }),
    reads: new PostgresExecutionReads(ledgerRepository),
    repository: new PostgresExecutionRepository(),
    // Só as portas `*Within` (na transação de quem chama): a agenda não abre transação própria aqui.
    appointments: new AppointmentService<Tx>({
      backend: { repository: new PostgresAppointmentRepository(), transaction: async () => { throw new Error('a agenda da OS roda na transação da OS'); } },
      clock: { now },
    }),
    now,
  };
}

export function createPostgresServiceOrderExecution(options: { now?: () => Date } = {}): ServiceOrderExecutionHooks<Tx> {
  return createServiceOrderExecutionHooks(postgresServiceOrderExecutionDeps(options));
}
