import { describe, expect, it } from 'vitest';

import { AppointmentError, createAppointmentService, inMemoryAppointmentBackend } from '../api/src/appointments/index.js';

import type { AppointmentContext } from '../api/src/appointments/index.js';

/*
 * FIX-O10C (revisão 1B-B-03, Ruling R-O10C-03): o agendamento de uma OS AGENDADA é da OS. Cancelar, marcar falta ou remarcar
 * pela Agenda deixaria a OS "agendada" sem visita (a OS não volta sozinha). A Agenda recusa com 409
 * APPOINTMENT_MANAGED_BY_SERVICE_ORDER e manda fazer pela OS (agendar de novo remarca; cancelar a OS cancela o agendamento).
 * Confirmar e concluir continuam pela Agenda; OS em outro estado (aberta, em execução…) não trava a Agenda.
 */
const SCOPE = { tenantId: 'inquilino-o10c-agenda', companyId: 'empresa-o10c-agenda' };
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const ORDER_SCHEDULED = '55555555-5555-4555-8555-555555555555';
const ORDER_OPEN = '66666666-6666-4666-8666-666666666666';

function fixture() {
  const backend = inMemoryAppointmentBackend();
  backend.repository.addParty(SCOPE, CUSTOMER);
  backend.repository.addMember(SCOPE, 'tecnico-1');
  backend.repository.addServiceOrder(SCOPE, { id: ORDER_SCHEDULED, technicianMemberId: 'tecnico-1', vendorMemberId: null, status: 'agendada' });
  backend.repository.addServiceOrder(SCOPE, { id: ORDER_OPEN, technicianMemberId: 'tecnico-1', vendorMemberId: null, status: 'aberta' });
  const clock = { now: () => new Date('2026-12-13T12:00:00.000Z') };
  const service = createAppointmentService({ backend, clock });
  const ctx: AppointmentContext = { ...SCOPE, actorId: 'atendente-1', requestId: 'req-o10c', ownOnly: false, unitIds: null, audit: async () => undefined };
  let seq = 0;
  const key = (label: string) => `chave-o10c-agenda-${label}-${String(++seq).padStart(4, '0')}`;
  const create = (serviceOrderId: string, startsAt: string) => service.create(ctx, {
    professionalMemberId: 'tecnico-1', startsAt, durationMin: 60, type: 'servico', title: 'Visita da OS SINTETICO', customerPartyId: CUSTOMER, serviceOrderId,
  }, key('criar'));
  return { service, ctx, key, create };
}

async function failure(promise: Promise<unknown>): Promise<{ code: string; status: number; details?: Record<string, unknown> } | null> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppointmentError) return { code: error.code, status: error.statusCode, details: error.details };
    throw error;
  }
  return null;
}

describe('FIX-O10C 1B-B-03: agendamento da OS agendada só muda pela OS', () => {
  it('cancelar, marcar falta e remarcar pela Agenda → 409 APPOINTMENT_MANAGED_BY_SERVICE_ORDER; nada muda', async () => {
    const { service, ctx, create } = fixture();
    const { appointment } = await create(ORDER_SCHEDULED, '2026-12-14T12:00:00.000Z');
    for (const status of ['cancelado', 'faltou'] as const) {
      expect(await failure(service.setStatus(ctx, appointment.id, status)))
        .toMatchObject({ code: 'APPOINTMENT_MANAGED_BY_SERVICE_ORDER', status: 409, details: { serviceOrderId: ORDER_SCHEDULED } });
    }
    expect(await failure(service.reschedule(ctx, appointment.id, { startsAt: '2026-12-14T15:00:00.000Z', durationMin: 60 }, appointment.version)))
      .toMatchObject({ code: 'APPOINTMENT_MANAGED_BY_SERVICE_ORDER', status: 409 });
    expect(await service.get(ctx, appointment.id)).toMatchObject({ status: 'agendado', startsAt: '2026-12-14T12:00:00.000Z', version: appointment.version });
  });

  it('confirmar e concluir pela Agenda continuam valendo para a visita da OS', async () => {
    const { service, ctx, create } = fixture();
    const { appointment } = await create(ORDER_SCHEDULED, '2026-12-14T12:00:00.000Z');
    expect((await service.setStatus(ctx, appointment.id, 'confirmado')).appointment.status).toBe('confirmado');
    expect((await service.setStatus(ctx, appointment.id, 'concluido')).appointment.status).toBe('concluido');
  });

  it('OS que não está agendada não trava a Agenda (cancelar e remarcar funcionam)', async () => {
    const { service, ctx, create } = fixture();
    const first = (await create(ORDER_OPEN, '2026-12-14T12:00:00.000Z')).appointment;
    expect((await service.reschedule(ctx, first.id, { startsAt: '2026-12-14T15:00:00.000Z', durationMin: 60 }, first.version)).appointment.startsAt).toBe('2026-12-14T15:00:00.000Z');
    expect((await service.setStatus(ctx, first.id, 'cancelado')).appointment.status).toBe('cancelado');
  });
});
