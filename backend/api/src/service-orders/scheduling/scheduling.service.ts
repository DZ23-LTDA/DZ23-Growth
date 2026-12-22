/**
 * F5-E3: agendar a OS (REQ-F5-085). Numa transação: trava a OS (T1), cria o agendamento pela porta da E2 (`createWithin`, com
 * `serviceOrderId`) — ou remarca o agendamento ativo da OS se o profissional é o mesmo (`rescheduleWithin`), ou cancela o
 * antigo e cria outro se o profissional mudou —, põe o profissional como técnico da OS e passa a OS para `agendada`.
 * Expediente e "só os seus" são as regras da agenda (E2). Conflito: a conferência da E2 devolve 409
 * APPOINTMENT_PROFESSIONAL_CONFLICT com o horário; numa corrida, o banco recusa (23P01), a transação desfaz e uma NOVA
 * tentativa (nunca duas abertas) enxerga o vencedor e devolve o mesmo 409. Nada de estoque.
 */
import { appointmentErrorFromDatabase, appointmentPgError, isProfessionalOverlap } from '../../appointments/appointment.types.js';
import { fingerprintText } from '../orders/order.service.js';
import { canonicalServiceOrderJson } from '../acceptance/content-hash.js';
import { ServiceOrderError } from '../service-order.errors.js';
import { scopeOf } from '../execution/execution.types.js';

import type { Appointment, AppointmentContext } from '../../appointments/appointment.types.js';
import type { OrderRow } from '../orders/order.repository.js';
import type { ServiceOrderCore, ServiceOrderService } from '../orders/order.service.js';
import type { ServiceOrder, ServiceOrderContext } from '../service-order.types.js';
import type { ExecutionAppointments, ExecutionRepository } from '../execution/execution.types.js';

const MAX_ATTEMPTS = 3;

export interface ScheduleServiceOrderInput {
  professionalMemberId: string;
  startsAt: string;
  durationMin: number;
  allowOutsideHours?: boolean | undefined;
  idempotencyKey: string;
}

export interface ScheduleServiceOrderResult {
  order: ServiceOrder;
  /** Na repetição, o agendamento da OS como está agora; `null` só se a OS nunca teve agendamento. */
  appointment: Appointment | null;
  replayed: boolean;
}

export class ServiceOrderSchedulingService<Tx> {
  constructor(
    private readonly core: ServiceOrderCore<Tx>,
    private readonly orders: ServiceOrderService<Tx>,
    private readonly repository: ExecutionRepository<Tx>,
    private readonly appointments: ExecutionAppointments<Tx>,
  ) {}

  /**
   * `ctx`: o recorte de ordens de serviço (OS visível, "só os seus"); `agenda`: o recorte da agenda (o profissional "só os
   * seus" é a própria pessoa). Os dois são da mesma sessão; a trilha vai na mesma transação.
   */
  async schedule(ctx: ServiceOrderContext, agenda: AppointmentContext, orderId: string, input: ScheduleServiceOrderInput): Promise<ScheduleServiceOrderResult> {
    const keyHash = this.core.keyHash(input.idempotencyKey);
    const professional = typeof input.professionalMemberId === 'string' ? input.professionalMemberId : '';
    if (ctx.ownOnly && professional !== ctx.actorId) throw new ServiceOrderError('ACCESS_OWN_ONLY');
    const fingerprint = fingerprintText(canonicalServiceOrderJson({
      professional, startsAt: input.startsAt, durationMin: input.durationMin, allowOutsideHours: input.allowOutsideHours === true,
    }));
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.core.transaction(ctx, (tx) => this.scheduleIn(tx, ctx, agenda, orderId, input, keyHash, fingerprint));
      } catch (error) {
        // Corrida: o banco recusou o horário (23P01) ou houve impasse; a nova tentativa vê o vencedor (ou a repetição).
        const pg = appointmentPgError(error);
        const retry = isProfessionalOverlap(error) || pg.code === '40P01' || pg.code === '40001' || this.core.isRequestConflict(error)
          || (error instanceof ServiceOrderError && error.code === 'SERVICE_ORDER_CONCURRENT_UPDATE' && attempt === 1);
        if (retry && attempt < MAX_ATTEMPTS) continue;
        throw appointmentErrorFromDatabase(error) ?? error;
      }
    }
  }

  private async scheduleIn(tx: Tx, ctx: ServiceOrderContext, agenda: AppointmentContext, orderId: string, input: ScheduleServiceOrderInput, keyHash: string,
    fingerprint: string): Promise<ScheduleServiceOrderResult> {
    const row = await this.core.loadVisible(tx, ctx, orderId, true);
    const existing = await this.core.repository.findRequest(tx, ctx, keyHash);
    if (existing) {
      this.core.matchesRequest(existing, { operation: 'schedule', orderId: row.id, actorId: ctx.actorId, fingerprint });
      // A repetição (retry depois de timeout) devolve o agendamento da OS como está agora: mesmo id e horário (E-01).
      return { order: await this.core.toOrder(tx, ctx, row), appointment: await this.repository.appointmentOf(tx, scopeOf(ctx), row.id), replayed: true };
    }
    if (row.status !== 'aberta' && row.status !== 'agendada') throw new ServiceOrderError('SERVICE_ORDER_NOT_SCHEDULABLE', { status: row.status });
    const active = await this.repository.activeAppointment(tx, scopeOf(ctx), row.id);
    let appointment: Appointment;
    if (active && active.professionalMemberId === input.professionalMemberId) {
      appointment = (await this.appointments.rescheduleWithin(tx, agenda, active.id, {
        startsAt: input.startsAt, durationMin: input.durationMin, allowOutsideHours: input.allowOutsideHours === true,
      }, active.version)).appointment;
    } else {
      if (active) await this.appointments.setStatusWithin(tx, { ...agenda, ownOnly: false, unitIds: null }, active.id, 'cancelado');
      appointment = (await this.appointments.createWithin(tx, agenda, {
        professionalMemberId: input.professionalMemberId, customerPartyId: row.customerPartyId, startsAt: input.startsAt, durationMin: input.durationMin,
        type: 'servico', title: `Ordem de serviço ${row.number}`, serviceOrderId: row.id, businessUnitId: row.businessUnitId,
        allowOutsideHours: input.allowOutsideHours === true,
      }, `os-agenda:${keyHash.slice(0, 48)}`)).appointment;
    }
    let current: OrderRow = row;
    if (row.technicianMemberId !== input.professionalMemberId) {
      current = await this.core.bumpVersion(tx, ctx, row, { technicianMemberId: input.professionalMemberId });
    }
    if (current.status === 'aberta') {
      current = await this.orders.transitionInTransaction(tx, ctx, current, 'agendada', { auditAfter: { appointmentId: appointment.id } });
    }
    await this.core.repository.insertRequest(tx, ctx, { keyHash, operation: 'schedule', fingerprint, orderId: row.id, actorId: ctx.actorId, createdAt: this.core.now() });
    await this.core.audit(tx, ctx, 'service_orders.scheduled', row.id, `Ordem de serviço ${row.number} agendada.`, {
      appointmentId: appointment.id, professionalMemberId: appointment.professionalMemberId, startsAt: appointment.startsAt, endsAt: appointment.endsAt,
      previousAppointmentId: active && active.id !== appointment.id ? active.id : null, version: current.version,
    });
    return { order: await this.core.toOrder(tx, ctx, current), appointment, replayed: false };
  }
}
