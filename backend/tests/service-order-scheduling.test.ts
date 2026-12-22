import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { AppointmentError } from '../api/src/appointments/index.js';
import { ServiceOrderError } from '../api/src/service-orders/index.js';
import { createExecucaoMemoria } from './helpers/service-order-execucao-memoria.js';

import type { AppointmentContext } from '../api/src/appointments/index.js';
import type { ExecucaoMemoria } from './helpers/service-order-execucao-memoria.js';

/*
 * F5-E3 (REQ-F5-085): agendar a OS cria o agendamento do técnico pela porta da E2 (na transação da OS), põe o técnico na OS e
 * passa a OS para agendada; conflito de horário devolve o 409 da agenda e nada muda; agendar de novo remarca (mesmo
 * profissional) ou troca (outro profissional); cancelar a OS cancela o agendamento ativo.
 */
const scope = { tenantId: 'inquilino-e3-agenda', companyId: 'empresa-e3-agenda' };
const customer = randomUUID();
let env: ExecucaoMemoria;
let seq = 0;
const key = (label: string) => `chave-e3-agenda-${label}-${String(++seq).padStart(4, '0')}`;
const agenda = (actor = 'dono-1', ownOnly = false): AppointmentContext => ({ ...env.ctx(actor, { ownOnly }), ownOnly, unitIds: null });

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; status?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ServiceOrderError || error instanceof AppointmentError) return { code: error.code, status: error.statusCode, details: error.details };
    throw error;
  }
  return { code: 'NO_ERROR' };
}

async function openOrder(technicianMemberId: string | null = null) {
  const { order } = await env.module.orders.open(env.ctx(), { customerPartyId: customer, technicianMemberId, reportedIssue: 'Instalação SINTETICO' }, key('abrir'));
  env.linkOrder(order);
  return order;
}

const activeOf = (orderId: string) => env.repository.activeAppointment(undefined, scope, orderId);

describe('F5-E3: OS → agenda', () => {
  beforeEach(() => {
    env = createExecucaoMemoria(scope);
    env.addCustomer(customer);
  });

  it('agendar a OS cria o agendamento e muda para agendada (com o técnico)', async () => {
    const order = await openOrder();
    const result = await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, {
      professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 90, idempotencyKey: key('agendar'),
    });
    expect(result.order).toMatchObject({ status: 'agendada', technicianMemberId: 'tecnico-1' });
    expect(result.appointment).toMatchObject({ serviceOrderId: order.id, professionalMemberId: 'tecnico-1', customerPartyId: customer, startsAt: '2026-12-15T12:00:00.000Z',
      endsAt: '2026-12-15T13:30:00.000Z', status: 'agendado', type: 'servico' });
    expect(await activeOf(order.id)).toMatchObject({ id: result.appointment!.id });
    expect(env.audits.map((audit) => audit.event.action)).toEqual(expect.arrayContaining(['appointments.created', 'service_orders.status_changed', 'service_orders.scheduled']));
    expect(env.audits.every((audit) => audit.inTransaction)).toBe(true);
  });

  it('conflito de agenda devolve o 409 da agenda e a OS continua aberta', async () => {
    const first = await openOrder();
    await env.execution.scheduling.schedule(env.ctx(), agenda(), first.id, { professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, idempotencyKey: key('um') });
    const second = await openOrder();
    const refused = await errorOf(env.execution.scheduling.schedule(env.ctx(), agenda(), second.id, {
      professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:30:00-03:00', durationMin: 60, idempotencyKey: key('dois'),
    }));
    expect(refused).toMatchObject({ code: 'APPOINTMENT_PROFESSIONAL_CONFLICT', status: 409 });
    expect(refused.details).toMatchObject({ conflictsWith: { startsAt: '2026-12-15T12:00:00.000Z', endsAt: '2026-12-15T13:00:00.000Z' } });
    expect((await env.module.orders.get(env.ctx(), second.id)).status).toBe('aberta');
    expect(await activeOf(second.id)).toBeNull();
    // Encostado (fim = início) passa; outro profissional no mesmo horário passa.
    expect((await env.execution.scheduling.schedule(env.ctx(), agenda(), second.id, {
      professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T10:00:00-03:00', durationMin: 60, idempotencyKey: key('encostado'),
    })).order.status).toBe('agendada');
    const third = await openOrder();
    expect((await env.execution.scheduling.schedule(env.ctx(), agenda(), third.id, {
      professionalMemberId: 'tecnico-2', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, idempotencyKey: key('outro'),
    })).appointment?.professionalMemberId).toBe('tecnico-2');
  });

  it('expediente do profissional: fora dele → 422 da agenda e a OS continua aberta; reenviado com allowOutsideHours, agenda', async () => {
    // 15/12/2026 é terça (2): expediente 08:00–12:00 em São Paulo.
    await env.appointmentsRepository.replaceWorkingHours({ inMemory: true }, scope, 'tecnico-1',
      { timeZone: 'America/Sao_Paulo', intervals: [{ weekday: 2, startMinute: 480, endMinute: 720 }] }, 'dono-1', '2026-12-14T12:00:00.000Z');
    const order = await openOrder();
    const body = { professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T13:00:00-03:00', durationMin: 60, idempotencyKey: key('fora') };
    expect(await errorOf(env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, body))).toMatchObject({ code: 'APPOINTMENT_OUTSIDE_WORKING_HOURS', status: 422 });
    expect((await env.module.orders.get(env.ctx(), order.id)).status).toBe('aberta');
    const confirmed = await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, { ...body, allowOutsideHours: true, idempotencyKey: key('fora-ok') });
    expect(confirmed.appointment).toMatchObject({ outsideWorkingHours: true, status: 'agendado' });
    expect((await env.execution.scheduling.schedule(env.ctx(), agenda(), (await openOrder()).id, {
      professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, idempotencyKey: key('dentro'),
    })).appointment?.outsideWorkingHours).toBe(false);
  });

  it('agendar de novo: mesmo profissional remarca o MESMO agendamento; outro profissional cancela o antigo e cria outro', async () => {
    const order = await openOrder();
    const first = await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, { professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, idempotencyKey: key('a') });
    const moved = await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, { professionalMemberId: 'tecnico-1', startsAt: '2026-12-16T14:00:00-03:00', durationMin: 60, idempotencyKey: key('b') });
    expect(moved.appointment).toMatchObject({ id: first.appointment!.id, startsAt: '2026-12-16T17:00:00.000Z', version: 2 });
    const swapped = await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, { professionalMemberId: 'tecnico-2', startsAt: '2026-12-16T14:00:00-03:00', durationMin: 60, idempotencyKey: key('c') });
    expect(swapped.appointment!.id).not.toBe(first.appointment!.id);
    expect(swapped.order.technicianMemberId).toBe('tecnico-2');
    const old = await env.appointmentsRepository.findAppointment({ inMemory: true }, scope, first.appointment!.id, { ownerId: null, unitIds: null }, false);
    expect(old?.status).toBe('cancelado');
  });

  it('mesma chave com outro corpo → 409; OS em execução não se agenda', async () => {
    const order = await openOrder();
    const body = { professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, idempotencyKey: key('chave') };
    await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, body);
    expect(await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, body)).toMatchObject({ replayed: true });
    expect((await errorOf(env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, { ...body, durationMin: 30 }))).code).toBe('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
    await env.module.orders.transition(env.ctx(), order.id, 'em_execucao');
    expect((await errorOf(env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, { ...body, idempotencyKey: key('execucao') }))).code).toBe('SERVICE_ORDER_NOT_SCHEDULABLE');
  });

  it('repetir o agendamento com a mesma chave devolve o mesmo agendamento (E-01)', async () => {
    const order = await openOrder();
    const body = { professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 90, idempotencyKey: key('repete') };
    const first = await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, body);
    const again = await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, body);
    expect(again.replayed).toBe(true);
    expect(again.appointment).toMatchObject({ id: first.appointment!.id, startsAt: first.appointment!.startsAt, endsAt: first.appointment!.endsAt, durationMin: 90,
      professionalMemberId: 'tecnico-1', serviceOrderId: order.id, status: 'agendado' });
    // Remarcado depois por outra chave: a repetição da PRIMEIRA chave devolve o agendamento como está agora (o mesmo id).
    const moved = await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, { ...body, startsAt: '2026-12-16T09:00:00-03:00', idempotencyKey: key('remarca') });
    expect((await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, body)).appointment).toMatchObject({ id: first.appointment!.id, startsAt: moved.appointment!.startsAt });
  });

  it('"só os seus": o técnico agenda só para si', async () => {
    const order = await openOrder('tecnico-1');
    expect((await errorOf(env.execution.scheduling.schedule(env.ctx('tecnico-1', { ownOnly: true }), agenda('tecnico-1', true), order.id, {
      professionalMemberId: 'tecnico-2', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, idempotencyKey: key('alheio'),
    }))).code).toBe('ACCESS_OWN_ONLY');
    expect((await env.execution.scheduling.schedule(env.ctx('tecnico-1', { ownOnly: true }), agenda('tecnico-1', true), order.id, {
      professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, idempotencyKey: key('proprio'),
    })).order.status).toBe('agendada');
  });

  it('cancelar a OS cancela o agendamento ativo (o horário do técnico fica livre)', async () => {
    const order = await openOrder();
    const scheduled = await env.execution.scheduling.schedule(env.ctx(), agenda(), order.id, { professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, idempotencyKey: key('x') });
    await env.module.orders.cancel(env.ctx(), order.id, { reason: 'Cliente desistiu SINTETICO' });
    const appointment = await env.appointmentsRepository.findAppointment({ inMemory: true }, scope, scheduled.appointment!.id, { ownerId: null, unitIds: null }, false);
    expect(appointment?.status).toBe('cancelado');
    const next = await openOrder();
    expect((await env.execution.scheduling.schedule(env.ctx(), agenda(), next.id, {
      professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, idempotencyKey: key('livre'),
    })).order.status).toBe('agendada');
  });
});
