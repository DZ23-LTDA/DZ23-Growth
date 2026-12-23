/**
 * F5-E3: tipos da execução da ordem de serviço — peças no estoque (reserva, consumo, estorno, devolução), mão de obra
 * (apontamento) e agenda. As portas de fora (razão da B2, reservas da B4, agenda da E2) entram pelas interfaces abaixo,
 * sempre na transação da OS (nenhuma abre conexão).
 */
import type { Appointment, AppointmentContext, AppointmentResult, AppointmentStatus, CreateAppointmentInput, RescheduleAppointmentInput, SetAppointmentStatusOptions } from '../../appointments/appointment.types.js';
import type { BusinessTimeZoneSource } from '../../companies/business-time-zone.js';
import type { InventoryScope, LedgerLocationRow, LedgerProductRow, PostedMovement, PostOptions, StockMovementRequest } from '../../inventory/ledger/index.js';
import type { LedgerReservationRow, LocationBalanceRow, ReturnedTotals } from '../../inventory/ledger/stock-ledger.repository.js';
import type { HoldOptions, ReservationOwnerFilter, ReserveInput, ReserveResult } from '../../inventory/reservations/reservation.types.js';

/** Dono da reserva da peça (ADR-0007 §2.8) e origem gravada no razão. */
export const SERVICE_ORDER_RESERVATION_OWNER = 'ordem_servico' as const;
export const SERVICE_ORDER_STOCK_ORIGIN = 'ordem_servico';

/** Só inquilino e empresa (o contexto de quem age leva funções, como a trilha, que não vão para as portas do estoque). */
export const scopeOf = (ctx: { tenantId: string; companyId: string }): InventoryScope => ({ tenantId: ctx.tenantId, companyId: ctx.companyId });

/** Chaves de efeito do razão (ADR-0007 §2.10). */
export const consumeEffectKey = (orderId: string, itemId: string) => `os-consume:${orderId}:${itemId}`;
export const reversalEffectKey = (orderId: string, movementId: string) => `os-reversal:${orderId}:${movementId}`;
export const returnEffectKey = (orderId: string, requestHash: string) => `os-return:${orderId}:${requestHash.slice(0, 32)}`;

/** O razão (a B2 atende com o `StockLedgerService`). */
export interface ExecutionStock<Tx> {
  post(tx: Tx, scope: InventoryScope, actorId: string, requests: StockMovementRequest[], options?: PostOptions<Tx>): Promise<PostedMovement[]>;
  resolveDefaultSalesLocation(tx: Tx, scope: InventoryScope, actorId: string, businessUnitId: string | null): Promise<LedgerLocationRow>;
}

/** A porta de reservas (a B4 atende com o `InventoryReservationService`). */
export interface ExecutionReservations<Tx> {
  reserveMany(tx: Tx, scope: InventoryScope, actorId: string, inputs: readonly ReserveInput[], options?: HoldOptions<Tx>): Promise<ReserveResult[]>;
  release(tx: Tx, scope: InventoryScope, actorId: string, owner: ReservationOwnerFilter, reason: string, options?: HoldOptions<Tx>): Promise<number>;
}

/** Saída de consumo (`service_order_consume`) já gravada no razão para a OS. */
export interface ConsumedMovementRow {
  id: string;
  /** Item da OS (origem da linha no razão). */
  itemId: string;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  valueCents: number;
}

/** Leituras de estoque na transação da OS (sem trava; o `post` e a porta de reservas conferem de novo sob trava). */
export interface ExecutionReads<Tx> extends BusinessTimeZoneSource<Tx> {
  products(tx: Tx, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>>;
  locations(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>>;
  lotBalances(tx: Tx, scope: InventoryScope, locationId: string, productId: string): Promise<LocationBalanceRow[]>;
  /** Reservas ATIVAS de dono `ordem_servico` desta OS, `created_at, id`. */
  activeReservations(tx: Tx, scope: InventoryScope, orderId: string): Promise<LedgerReservationRow[]>;
  consumedMovements(tx: Tx, scope: InventoryScope, orderId: string): Promise<ConsumedMovementRow[]>;
  returnedTotals(tx: Tx, scope: InventoryScope, movementIds: readonly string[]): Promise<Map<string, ReturnedTotals>>;
}

export const PART_MOVEMENT_KINDS = ['consumo', 'estorno', 'devolucao'] as const;
export type PartMovementKind = (typeof PART_MOVEMENT_KINDS)[number];

export interface PartMovementRow {
  id: string;
  orderId: string;
  itemId: string;
  movementId: string;
  productId: string;
  kind: PartMovementKind;
  qtyMilli: number;
  valueCents: number;
  reason: string | null;
  createdAt: string;
  createdBy: string;
}

export const LABOR_STATUSES = ['em_andamento', 'lancado', 'cancelado'] as const;
export type LaborStatus = (typeof LABOR_STATUSES)[number];
export type LaborSource = 'cronometro' | 'manual';
export type LaborPriceSource = 'lista_item' | 'lista_percentual' | 'variacao' | 'item';

export interface LaborEntryRow {
  id: string;
  orderId: string;
  technicianMemberId: string;
  serviceProductId: string;
  priceSource: LaborPriceSource;
  source: LaborSource;
  status: LaborStatus;
  startedAt: string;
  endedAt: string | null;
  minutes: number | null;
  hourlyRateCents: number;
  totalCents: number | null;
  itemId: string | null;
  cancelReason: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  version: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string | null;
}

/** Valor hora do serviço pela tabela de preço; `null` = não é um serviço ativo desta empresa. */
export interface LaborRate {
  hourlyRateCents: number;
  source: LaborPriceSource;
  serviceName: string;
}

/** As tabelas da execução (migração 20261213000850) e as leituras de agenda/preço que ela usa. */
export interface ExecutionRepository<Tx> {
  /** Grava as ligações; a mesma ligação de novo (repetição do movimento) não duplica. */
  insertPartMovements(tx: Tx, scope: InventoryScope, rows: readonly PartMovementRow[]): Promise<void>;
  listPartMovements(tx: Tx, scope: InventoryScope, orderId: string): Promise<PartMovementRow[]>;
  insertLabor(tx: Tx, scope: InventoryScope, row: LaborEntryRow): Promise<void>;
  /** Grava se a versão ainda é `expectedVersion`; `false` = mudou. */
  updateLabor(tx: Tx, scope: InventoryScope, row: LaborEntryRow, expectedVersion: number): Promise<boolean>;
  findLabor(tx: Tx, scope: InventoryScope, orderId: string, id: string): Promise<LaborEntryRow | null>;
  listLabor(tx: Tx, scope: InventoryScope, orderId: string): Promise<LaborEntryRow[]>;
  laborRate(tx: Tx, scope: InventoryScope, input: { serviceProductId: string; customerPartyId: string; on: string }): Promise<LaborRate | null>;
  /** O agendamento ativo (agendado/confirmado) da OS, se houver. */
  activeAppointment(tx: Tx, scope: InventoryScope, orderId: string): Promise<{ id: string; professionalMemberId: string; version: number } | null>;
  /**
   * O agendamento da OS como está agora, para a repetição do agendar (E-01): o ativo (agendado/confirmado) e, sem ativo
   * (a OS já saiu de `agendada`), o último criado; `null` só se a OS nunca teve agendamento.
   */
  appointmentOf(tx: Tx, scope: InventoryScope, orderId: string): Promise<Appointment | null>;
}

/** A porta da agenda (E2) na transação de quem chama. */
export interface ExecutionAppointments<Tx> {
  createWithin(tx: Tx, ctx: AppointmentContext, input: CreateAppointmentInput, idempotencyKey: string): Promise<AppointmentResult>;
  rescheduleWithin(tx: Tx, ctx: AppointmentContext, id: string, input: RescheduleAppointmentInput, expectedVersion: number): Promise<AppointmentResult>;
  setStatusWithin(tx: Tx, ctx: AppointmentContext, id: string, status: AppointmentStatus, options?: SetAppointmentStatusOptions): Promise<AppointmentResult>;
}

export interface ServiceOrderExecutionDeps<Tx> {
  stock: ExecutionStock<Tx>;
  reservations: ExecutionReservations<Tx>;
  reads: ExecutionReads<Tx>;
  repository: ExecutionRepository<Tx>;
  appointments: ExecutionAppointments<Tx>;
  /** Relógio (cronômetro, data de negócio do FEFO). Padrão: agora. */
  now?: () => Date;
  /** Dia fixo AAAA-MM-DD (lote vencido), para teste. Sem ele: o dia de `now` no fuso da EMPRESA, lido na transação da OS. */
  today?: () => string;
}
