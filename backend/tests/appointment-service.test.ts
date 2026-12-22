import { describe, expect, it } from 'vitest';

import { AppointmentError, InMemoryAppointmentRepository, createAppointmentService, inMemoryAppointmentBackend } from '../api/src/appointments/index.js';

import type { AppointmentContext, AppointmentScope, CreateAppointmentInput, InMemoryAppointmentTx } from '../api/src/appointments/index.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';

/*
 * F5-E2: serviço da agenda tipada sobre o repositório em memória (que imita a restrição de exclusão do banco: 23P01 em
 * `appointments_professional_no_overlap`). O mesmo comportamento é provado no Postgres em f5-agenda.integration.test.ts.
 * 14/12/2026 = segunda-feira. São Paulo = UTC−3.
 */
const SCOPE = { tenantId: 'tenant-e2', companyId: 'company-a' };
const OTHER = { tenantId: 'tenant-e2', companyId: 'company-b' };
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const UNIT_A = '22222222-2222-4222-8222-222222222222';
const UNIT_B = '33333333-3333-4333-8333-333333333333';
const ORDER_TEC1 = '55555555-5555-4555-8555-555555555555';
const UNKNOWN = '44444444-4444-4444-8444-444444444444';
const ENGLISH_WORDS = /\b(the|is|was|not|already|required|invalid)\b/iu;

function fixture(now = '2026-12-13T12:00:00.000Z') {
  const backend = inMemoryAppointmentBackend();
  for (const scope of [SCOPE, OTHER]) {
    backend.repository.addParty(scope, CUSTOMER);
    backend.repository.addBusinessUnit(scope, UNIT_A);
    backend.repository.addBusinessUnit(scope, UNIT_B);
    for (const member of ['tecnico-1', 'tecnico-2', 'tecnico-3', 'tecnico-4', 'vendedor-1', 'vendedor-2']) backend.repository.addMember(scope, member);
  }
  backend.repository.addServiceOrder(SCOPE, { id: ORDER_TEC1, technicianMemberId: 'tecnico-1', vendorMemberId: 'vendedor-1' });
  const clock = { at: new Date(now), now() { return new Date(this.at.getTime()); } };
  const events: AuditEvent[] = [];
  const service = createAppointmentService({ backend, clock });
  const ctx = (actorId = 'atendente-1', options: { ownOnly?: boolean; unitIds?: string[] | null; scope?: typeof SCOPE } = {}): AppointmentContext => ({
    ...(options.scope ?? SCOPE), actorId, requestId: 'req-e2', ownOnly: options.ownOnly ?? false, unitIds: options.unitIds ?? null,
    audit: async (event) => { events.push(event); },
  });
  let seq = 0;
  const key = (label: string) => `chave-e2-${label}-${String(++seq).padStart(4, '0')}`;
  const input = (overrides: Partial<CreateAppointmentInput> = {}): CreateAppointmentInput => ({
    professionalMemberId: 'tecnico-1', startsAt: '2026-12-14T12:00:00.000Z', durationMin: 60, type: 'servico', title: 'Visita técnica SINTETICO',
    customerPartyId: CUSTOMER, ...overrides,
  });
  const create = (overrides: Partial<CreateAppointmentInput> = {}, actor = 'atendente-1', options: Parameters<typeof ctx>[1] = {}) =>
    service.create(ctx(actor, options), input(overrides), key('criar'));
  return { backend, clock, events, service, ctx, key, input, create };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppointmentError) return error.code;
    throw error;
  }
  return 'SEM_ERRO';
}

async function errorOf(promise: Promise<unknown>): Promise<AppointmentError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppointmentError) return error;
    throw error;
  }
  throw new Error('esperava erro');
}

describe('F5-E2: conflito de horário', () => {
  it('dois agendamentos sobrepostos do mesmo profissional → 409 APPOINTMENT_PROFESSIONAL_CONFLICT com o horário que conflita', async () => {
    const f = fixture();
    const first = await f.create();
    expect(first.appointment).toMatchObject({ status: 'agendado', startsAt: '2026-12-14T12:00:00.000Z', endsAt: '2026-12-14T13:00:00.000Z', durationMin: 60, version: 1 });
    const error = await errorOf(f.create({ startsAt: '2026-12-14T12:30:00.000Z' }));
    expect([error.code, error.statusCode]).toEqual(['APPOINTMENT_PROFESSIONAL_CONFLICT', 409]);
    expect(error.details).toEqual({ conflictsWith: { startsAt: '2026-12-14T12:00:00.000Z', endsAt: '2026-12-14T13:00:00.000Z' } });
    expect(error.message).toContain('09:00');
    expect(error.message).toContain('10:00');
    expect(error.message).not.toMatch(ENGLISH_WORDS);
  });

  it('o banco é quem decide: sem a conferência prévia (corrida), a recusa do índice de exclusão vira o mesmo 409', async () => {
    const f = fixture();
    await f.create();
    f.backend.repository.skipNextOverlapPrechecks = 1;
    const error = await errorOf(f.create({ startsAt: '2026-12-14T11:30:00.000Z' }));
    expect(error.code).toBe('APPOINTMENT_PROFESSIONAL_CONFLICT');
    expect(error.details).toEqual({ conflictsWith: { startsAt: '2026-12-14T12:00:00.000Z', endsAt: '2026-12-14T13:00:00.000Z' } });
  });

  it('encostados (fim = início) passam', async () => {
    const f = fixture();
    await f.create();
    await expect(f.create({ startsAt: '2026-12-14T13:00:00.000Z' })).resolves.toMatchObject({ replayed: false });
    await expect(f.create({ startsAt: '2026-12-14T11:00:00.000Z' })).resolves.toMatchObject({ replayed: false });
  });

  it('cancelado e faltou não ocupam', async () => {
    const f = fixture();
    const a = await f.create();
    await f.service.setStatus(f.ctx(), a.appointment.id, 'cancelado');
    const b = await f.create();
    await f.service.setStatus(f.ctx(), b.appointment.id, 'faltou');
    await expect(f.create()).resolves.toMatchObject({ appointment: { status: 'agendado' } });
  });

  it('outro profissional no mesmo horário passa', async () => {
    const f = fixture();
    await f.create();
    await expect(f.create({ professionalMemberId: 'tecnico-2' })).resolves.toMatchObject({ appointment: { professionalMemberId: 'tecnico-2' } });
  });

  it('remarcar para o próprio horário não conflita consigo; para cima de outro, conflita; versão velha → 409', async () => {
    const f = fixture();
    const a = await f.create();
    const b = await f.create({ startsAt: '2026-12-14T14:00:00.000Z' });
    const same = await f.service.reschedule(f.ctx(), a.appointment.id, { startsAt: '2026-12-14T12:00:00.000Z', durationMin: 60 }, 1);
    expect(same.appointment).toMatchObject({ version: 2, startsAt: '2026-12-14T12:00:00.000Z' });
    const longer = await f.service.reschedule(f.ctx(), a.appointment.id, { startsAt: '2026-12-14T11:30:00.000Z', durationMin: 120 }, 2);
    expect(longer.appointment).toMatchObject({ version: 3, endsAt: '2026-12-14T13:30:00.000Z' });
    expect(await codeOf(f.service.reschedule(f.ctx(), a.appointment.id, { startsAt: '2026-12-14T13:30:00.000Z', durationMin: 60 }, 3))).toBe('APPOINTMENT_PROFESSIONAL_CONFLICT');
    expect(await codeOf(f.service.reschedule(f.ctx(), a.appointment.id, { startsAt: '2026-12-14T16:00:00.000Z', durationMin: 60 }, 2))).toBe('APPOINTMENT_CONCURRENT_UPDATE');
    expect((await f.service.get(f.ctx(), b.appointment.id)).version).toBe(1);
  });

  it('remarcar idempotente: a mesma chave e o mesmo corpo devolvem o mesmo resultado (replayed)', async () => {
    const f = fixture();
    const a = await f.create();
    const idempotencyKey = f.key('remarcar');
    const first = await f.service.reschedule(f.ctx(), a.appointment.id, { startsAt: '2026-12-14T15:00:00.000Z', durationMin: 30, idempotencyKey }, 1);
    const again = await f.service.reschedule(f.ctx(), a.appointment.id, { startsAt: '2026-12-14T15:00:00.000Z', durationMin: 30, idempotencyKey }, 1);
    expect([first.replayed, again.replayed, again.appointment.version]).toEqual([false, true, 2]);
    expect(await codeOf(f.service.reschedule(f.ctx(), a.appointment.id, { startsAt: '2026-12-14T16:00:00.000Z', durationMin: 30, idempotencyKey }, 2))).toBe('APPOINTMENT_IDEMPOTENCY_CONFLICT');
  });
});

describe('F5-E2: expediente, folga e fuso', () => {
  it('fora do expediente pede confirmação (422); com allowOutsideHours grava e marca', async () => {
    const f = fixture();
    await f.service.setWorkingHours(f.ctx(), 'tecnico-1', { intervals: [{ weekday: 1, startMinute: 480, endMinute: 720 }] });
    const error = await errorOf(f.create({ startsAt: '2026-12-14T16:00:00.000Z' }));
    expect([error.code, error.statusCode, error.details]).toEqual(['APPOINTMENT_OUTSIDE_WORKING_HOURS', 422, { reason: 'fora_do_expediente', timeZone: 'America/Sao_Paulo' }]);
    const forced = await f.create({ startsAt: '2026-12-14T16:00:00.000Z', allowOutsideHours: true });
    expect(forced.appointment.outsideWorkingHours).toBe(true);
    const inside = await f.create({ startsAt: '2026-12-14T11:00:00.000Z' });
    expect(inside.appointment.outsideWorkingHours).toBe(false);
  });

  it('a folga conta como fora do expediente; remover a folga libera', async () => {
    const f = fixture();
    const off = await f.service.addTimeOff(f.ctx(), { professionalMemberId: 'tecnico-1', startsAt: '2026-12-14T11:00:00.000Z', endsAt: '2026-12-14T21:00:00.000Z', reason: 'Consulta médica SINTETICO' });
    const error = await errorOf(f.create());
    expect([error.code, error.details?.reason]).toEqual(['APPOINTMENT_OUTSIDE_WORKING_HOURS', 'folga']);
    await f.service.removeTimeOff(f.ctx(), off.timeOff.id);
    await expect(f.create()).resolves.toMatchObject({ replayed: false });
  });

  it('horários livres pelo serviço: expediente, folga, só agendamentos ativos e o fuso do expediente', async () => {
    const f = fixture();
    await f.service.setWorkingHours(f.ctx(), 'tecnico-1', { timeZone: 'America/Manaus', intervals: [{ weekday: 1, startMinute: 480, endMinute: 720 }] });
    // 08:00–12:00 em Manaus = 12:00Z–16:00Z.
    await f.create({ startsAt: '2026-12-14T13:00:00.000Z' });
    const cancelled = await f.create({ startsAt: '2026-12-14T14:00:00.000Z' });
    await f.service.setStatus(f.ctx(), cancelled.appointment.id, 'cancelado');
    await f.service.addTimeOff(f.ctx(), { professionalMemberId: 'tecnico-1', startsAt: '2026-12-14T15:00:00.000Z', endsAt: '2026-12-14T16:00:00.000Z' });
    const result = await f.service.availability(f.ctx(), { professionalMemberId: 'tecnico-1', date: '2026-12-14', durationMin: 60 });
    expect(result).toMatchObject({ timeZone: 'America/Manaus', workingHoursConfigured: true, date: '2026-12-14', durationMin: 60 });
    expect(result.slots.map((slot) => slot.startsAt)).toEqual(['2026-12-14T12:00:00.000Z', '2026-12-14T14:00:00.000Z']);
  });

  it('sem expediente cadastrado vale o fuso da empresa e o dia inteiro', async () => {
    const f = fixture('2026-12-01T00:00:00.000Z');
    f.backend.repository.setCompanyTimeZone(SCOPE, 'America/Rio_Branco');
    const hours = await f.service.getWorkingHours(f.ctx(), 'tecnico-1');
    expect(hours).toEqual({ professionalMemberId: 'tecnico-1', timeZone: 'America/Rio_Branco', configured: false, intervals: [] });
    const result = await f.service.availability(f.ctx(), { professionalMemberId: 'tecnico-1', date: '2026-12-14', durationMin: 720 });
    expect(result.slots).toEqual([
      { startsAt: '2026-12-14T05:00:00.000Z', endsAt: '2026-12-14T17:00:00.000Z' },
      { startsAt: '2026-12-14T17:00:00.000Z', endsAt: '2026-12-15T05:00:00.000Z' },
    ]);
  });

  it('início sem fuso escrito é recusado (o servidor não adivinha o fuso); duração fora de 5–1440 também', async () => {
    const f = fixture();
    for (const startsAt of ['2026-12-14T09:00:00', '2026-12-14 09:00', '14/12/2026 09:00', '2026-02-30T09:00:00Z']) {
      expect(await codeOf(f.create({ startsAt })), startsAt).toBe('APPOINTMENT_INVALID');
    }
    expect(await codeOf(f.create({ durationMin: 4 }))).toBe('APPOINTMENT_INVALID');
    expect(await codeOf(f.create({ durationMin: 1441 }))).toBe('APPOINTMENT_INVALID');
    const offset = await f.create({ startsAt: '2026-12-14T09:00:00-03:00' });
    expect(offset.appointment.startsAt).toBe('2026-12-14T12:00:00.000Z');
  });

  it('expediente com fuso inválido → 422; com sobreposição → 422', async () => {
    const f = fixture();
    expect(await codeOf(f.service.setWorkingHours(f.ctx(), 'tecnico-1', { timeZone: 'BRT', intervals: [] }))).toBe('APPOINTMENT_TIME_ZONE_INVALID');
    expect(await codeOf(f.service.setWorkingHours(f.ctx(), 'tecnico-1', {
      intervals: [{ weekday: 1, startMinute: 480, endMinute: 720 }, { weekday: 1, startMinute: 700, endMinute: 800 }],
    }))).toBe('APPOINTMENT_WORKING_HOURS_INVALID');
  });
});

describe('F5-E2: idempotência e estados', () => {
  it('idempotência da criação: mesma chave + mesmo corpo = o mesmo agendamento; outro corpo → 409; chave fora do formato → 400', async () => {
    const f = fixture();
    const idempotencyKey = f.key('mesma');
    const first = await f.service.create(f.ctx(), f.input(), idempotencyKey);
    const again = await f.service.create(f.ctx(), f.input(), idempotencyKey);
    expect([again.replayed, again.appointment.id]).toEqual([true, first.appointment.id]);
    expect(await codeOf(f.service.create(f.ctx(), f.input({ title: 'Outro SINTETICO' }), idempotencyKey))).toBe('APPOINTMENT_IDEMPOTENCY_CONFLICT');
    expect(await codeOf(f.service.create(f.ctx('atendente-2'), f.input(), idempotencyKey))).toBe('APPOINTMENT_IDEMPOTENCY_CONFLICT');
    expect(await codeOf(f.service.create(f.ctx(), f.input(), 'curta'))).toBe('APPOINTMENT_IDEMPOTENCY_KEY_INVALID');
    expect((await f.service.list(f.ctx(), { from: '2026-12-14T00:00:00Z', to: '2026-12-15T00:00:00Z' }))).toHaveLength(1);
  });

  it('estados: agendado → confirmado → concluído; final não muda nem remarca', async () => {
    const f = fixture();
    const a = await f.create();
    expect((await f.service.setStatus(f.ctx(), a.appointment.id, 'confirmado')).appointment).toMatchObject({ status: 'confirmado', version: 2 });
    expect((await f.service.setStatus(f.ctx(), a.appointment.id, 'confirmado')).replayed).toBe(true);
    expect(await codeOf(f.service.setStatus(f.ctx(), a.appointment.id, 'agendado'))).toBe('APPOINTMENT_INVALID_STATUS_TRANSITION');
    await f.service.setStatus(f.ctx(), a.appointment.id, 'concluido');
    expect(await codeOf(f.service.setStatus(f.ctx(), a.appointment.id, 'cancelado'))).toBe('APPOINTMENT_INVALID_STATUS_TRANSITION');
    expect(await codeOf(f.service.reschedule(f.ctx(), a.appointment.id, { startsAt: '2026-12-14T18:00:00.000Z', durationMin: 30 }, 3))).toBe('APPOINTMENT_NOT_RESCHEDULABLE');
    expect(await codeOf(f.service.setStatus(f.ctx(), a.appointment.id, 'concluido', { expectedVersion: 1 }))).toBe('APPOINTMENT_CONCURRENT_UPDATE');
  });

  it('a trilha grava appointments.* com recurso calendar, sem nome de cliente nem observação', async () => {
    const f = fixture();
    const a = await f.create({ notes: 'Portão azul SINTETICO' });
    await f.service.reschedule(f.ctx(), a.appointment.id, { startsAt: '2026-12-14T15:00:00.000Z', durationMin: 60 }, 1);
    await f.service.setStatus(f.ctx(), a.appointment.id, 'cancelado');
    expect(f.events.map((event) => [event.action, event.resource, event.recordId])).toEqual([
      ['appointments.created', 'calendar', a.appointment.id],
      ['appointments.rescheduled', 'calendar', a.appointment.id],
      ['appointments.status_changed', 'calendar', a.appointment.id],
    ]);
    expect(JSON.stringify(f.events)).not.toContain('Portão azul');
  });

  it('porta da E3: createWithin grava na transação de quem chama (sem abrir outra) e respeita o conflito', async () => {
    const f = fixture();
    await f.create();
    const result = await f.backend.transaction(SCOPE, (tx) => f.service.createWithin(tx, f.ctx(), f.input({ startsAt: '2026-12-14T13:00:00.000Z', serviceOrderId: ORDER_TEC1 }), f.key('e3')));
    expect([result.replayed, result.appointment.serviceOrderId]).toEqual([false, ORDER_TEC1]);
    const conflict = f.backend.transaction(SCOPE, (tx) => f.service.createWithin(tx, f.ctx(), f.input({ startsAt: '2026-12-14T12:30:00.000Z' }), f.key('e3-conflito')));
    expect(await codeOf(conflict)).toBe('APPOINTMENT_PROFESSIONAL_CONFLICT');
  });

  it('cliente, ordem de serviço e unidade precisam existir nesta empresa', async () => {
    const f = fixture();
    expect(await codeOf(f.create({ customerPartyId: UNKNOWN }))).toBe('APPOINTMENT_CUSTOMER_NOT_FOUND');
    expect(await codeOf(f.create({ serviceOrderId: UNKNOWN }))).toBe('APPOINTMENT_SERVICE_ORDER_NOT_FOUND');
    expect(await codeOf(f.create({ serviceOrderId: ORDER_TEC1 }, 'atendente-1', { scope: OTHER }))).toBe('APPOINTMENT_SERVICE_ORDER_NOT_FOUND');
    expect(await codeOf(f.create({ businessUnitId: UNKNOWN }))).toBe('APPOINTMENT_BUSINESS_UNIT_NOT_FOUND');
    // O profissional precisa ser pessoa ativa da empresa (a mesma regra do técnico da OS).
    expect(await codeOf(f.create({ professionalMemberId: 'fora-da-empresa' }))).toBe('APPOINTMENT_PROFESSIONAL_NOT_FOUND');
    expect(await codeOf(f.service.setWorkingHours(f.ctx(), 'fora-da-empresa', { intervals: [] }))).toBe('APPOINTMENT_PROFESSIONAL_NOT_FOUND');
    expect(await codeOf(f.service.addTimeOff(f.ctx(), { professionalMemberId: 'fora-da-empresa', startsAt: '2026-12-14T11:00:00Z', endsAt: '2026-12-14T12:00:00Z' }))).toBe('APPOINTMENT_PROFESSIONAL_NOT_FOUND');
    await expect(f.create({ serviceOrderId: ORDER_TEC1 })).resolves.toMatchObject({ appointment: { serviceOrderId: ORDER_TEC1 } });
  });
});

describe('F5-E2: só os seus, unidade e isolamento', () => {
  it('técnico só vê a própria agenda: lista filtrada; agendamento alheio → o mesmo 404 do inexistente, antes de versão ou estado', async () => {
    const f = fixture();
    const mine = await f.create({ professionalMemberId: 'tecnico-1' });
    const other = await f.create({ professionalMemberId: 'tecnico-2' });
    const own = f.ctx('tecnico-1', { ownOnly: true });
    expect((await f.service.list(own, { from: '2026-12-14T00:00:00Z', to: '2026-12-15T00:00:00Z' })).map((a) => a.id)).toEqual([mine.appointment.id]);
    expect((await f.service.list(own, { from: '2026-12-14T00:00:00Z', to: '2026-12-15T00:00:00Z', professionalMemberId: 'tecnico-2' }))).toEqual([]);
    for (const id of [other.appointment.id, UNKNOWN]) {
      expect(await codeOf(f.service.get(own, id))).toBe('APPOINTMENT_NOT_FOUND');
      expect(await codeOf(f.service.reschedule(own, id, { startsAt: '2026-12-14T18:00:00.000Z', durationMin: 30 }, 999))).toBe('APPOINTMENT_NOT_FOUND');
      expect(await codeOf(f.service.setStatus(own, id, 'concluido'))).toBe('APPOINTMENT_NOT_FOUND');
    }
    await expect(f.service.setStatus(own, mine.appointment.id, 'concluido')).resolves.toMatchObject({ appointment: { status: 'concluido' } });
    expect(await codeOf(f.service.availability(own, { professionalMemberId: 'tecnico-2', date: '2026-12-14', durationMin: 30 }))).toBe('ACCESS_OWN_ONLY');
    expect(await codeOf(f.service.setWorkingHours(own, 'tecnico-2', { intervals: [] }))).toBe('ACCESS_OWN_ONLY');
    await expect(f.service.setWorkingHours(own, 'tecnico-1', { intervals: [{ weekday: 1, startMinute: 0, endMinute: 1440 }] })).resolves.toMatchObject({ configured: true });
  });

  it('vendedor ("só os seus") cria só na própria agenda; para outro profissional → 403 ACCESS_OWN_ONLY antes do conflito', async () => {
    const f = fixture();
    await f.create({ professionalMemberId: 'tecnico-1' });
    const own = { ownOnly: true };
    expect(await codeOf(f.create({ professionalMemberId: 'tecnico-1' }, 'vendedor-1', own))).toBe('ACCESS_OWN_ONLY');
    await expect(f.create({ professionalMemberId: 'vendedor-1', serviceOrderId: ORDER_TEC1 }, 'vendedor-1', own)).resolves.toMatchObject({ appointment: { professionalMemberId: 'vendedor-1' } });
    // OS em que a pessoa não é técnico nem vendedor: o mesmo "não encontrada".
    expect(await codeOf(f.create({ professionalMemberId: 'vendedor-2', serviceOrderId: ORDER_TEC1, startsAt: '2026-12-14T18:00:00.000Z' }, 'vendedor-2', own))).toBe('APPOINTMENT_SERVICE_ORDER_NOT_FOUND');
  });

  it('isolamento entre empresas: agendamento da empresa A é o mesmo 404 para a empresa B; a mesma hora na B não conflita', async () => {
    const f = fixture();
    const a = await f.create();
    const b = f.ctx('atendente-1', { scope: OTHER });
    expect(await codeOf(f.service.get(b, a.appointment.id))).toBe('APPOINTMENT_NOT_FOUND');
    expect(await codeOf(f.service.setStatus(b, a.appointment.id, 'cancelado'))).toBe('APPOINTMENT_NOT_FOUND');
    expect(await f.service.list(b, { from: '2026-12-14T00:00:00Z', to: '2026-12-15T00:00:00Z' })).toEqual([]);
    await expect(f.service.create(b, f.input(), f.key('outra-empresa'))).resolves.toMatchObject({ replayed: false });
  });

  it('unidade de negócio: fora das unidades da sessão → 403; sem unidade é da empresa inteira', async () => {
    const f = fixture();
    const unitB = await f.create({ businessUnitId: UNIT_B, professionalMemberId: 'tecnico-2' });
    const noUnit = await f.create({ professionalMemberId: 'tecnico-3' });
    const scoped = f.ctx('atendente-1', { unitIds: [UNIT_A] });
    expect(await codeOf(f.service.create(scoped, f.input({ businessUnitId: UNIT_B, professionalMemberId: 'tecnico-4' }), f.key('unidade')))).toBe('APPOINTMENT_BUSINESS_UNIT_DENIED');
    expect(await codeOf(f.service.get(scoped, unitB.appointment.id))).toBe('APPOINTMENT_NOT_FOUND');
    await expect(f.service.get(scoped, noUnit.appointment.id)).resolves.toMatchObject({ id: noUnit.appointment.id });
  });

  it('lista em ordem total (início, profissional, id): duas linhas no mesmo instante voltam sempre na mesma ordem', async () => {
    const f = fixture();
    for (const professionalMemberId of ['tecnico-3', 'tecnico-1', 'tecnico-2']) await f.create({ professionalMemberId });
    await f.create({ professionalMemberId: 'tecnico-1', startsAt: '2026-12-14T11:00:00.000Z' });
    const query = { from: '2026-12-14T00:00:00Z', to: '2026-12-15T00:00:00Z' };
    const first = await f.service.list(f.ctx(), query);
    expect(first.map((a) => [a.startsAt, a.professionalMemberId])).toEqual([
      ['2026-12-14T11:00:00.000Z', 'tecnico-1'],
      ['2026-12-14T12:00:00.000Z', 'tecnico-1'],
      ['2026-12-14T12:00:00.000Z', 'tecnico-2'],
      ['2026-12-14T12:00:00.000Z', 'tecnico-3'],
    ]);
    expect((await f.service.list(f.ctx(), query)).map((a) => a.id)).toEqual(first.map((a) => a.id));
    expect(await codeOf(f.service.list(f.ctx(), { from: '2026-12-14T00:00:00Z', to: '2027-03-14T00:00:00Z' }))).toBe('APPOINTMENT_RANGE_INVALID');
    expect(await codeOf(f.service.list(f.ctx(), { from: '2026-12-14T00:00:00', to: '2026-12-15T00:00:00Z' }))).toBe('APPOINTMENT_RANGE_INVALID');
  });
});

describe('FIX-F5-O2 (item 7): repetição da folga e do estado, releitura do conflito registrada', () => {
  it('incluir folga com idempotencyKey: reenviar não duplica (replayed); outro corpo → 409; chave fora do formato → 400', async () => {
    const f = fixture();
    const body = { professionalMemberId: 'tecnico-1', startsAt: '2026-12-14T14:00:00.000Z', endsAt: '2026-12-14T15:00:00.000Z', reason: 'Curso SINTETICO' };
    const first = await f.service.addTimeOff(f.ctx(), { ...body, idempotencyKey: 'chave-folga-fixo2-0001' });
    const again = await f.service.addTimeOff(f.ctx(), { ...body, idempotencyKey: 'chave-folga-fixo2-0001' });
    expect([first.replayed, again.replayed, again.timeOff.id]).toEqual([false, true, first.timeOff.id]);
    const listed = await f.service.listTimeOff(f.ctx(), 'tecnico-1', { from: '2026-12-14T00:00:00Z', to: '2026-12-15T00:00:00Z' });
    expect(listed.map((item) => item.id)).toEqual([first.timeOff.id]);
    const other = await errorOf(f.service.addTimeOff(f.ctx(), { ...body, reason: 'Outro SINTETICO', idempotencyKey: 'chave-folga-fixo2-0001' }));
    expect([other.code, other.statusCode]).toEqual(['APPOINTMENT_IDEMPOTENCY_CONFLICT', 409]);
    expect(await codeOf(f.service.addTimeOff(f.ctx(), { ...body, idempotencyKey: 'curta' }))).toBe('APPOINTMENT_IDEMPOTENCY_KEY_INVALID');
    // Sem chave continua valendo (cada pedido é uma folga nova), como antes.
    const loose = await f.service.addTimeOff(f.ctx(), { ...body, startsAt: '2026-12-14T16:00:00.000Z', endsAt: '2026-12-14T17:00:00.000Z' });
    expect(loose.replayed).toBe(false);
    // Removida a folga, a mesma chave não recria nada (a chave já foi usada) → 409.
    await f.service.removeTimeOff(f.ctx(), first.timeOff.id);
    expect(await codeOf(f.service.addTimeOff(f.ctx(), { ...body, idempotencyKey: 'chave-folga-fixo2-0001' }))).toBe('APPOINTMENT_IDEMPOTENCY_CONFLICT');
    expect(f.events.filter((event) => event.action === 'appointments.time_off_added')).toHaveLength(2);
  });

  it('mudar o estado com idempotencyKey: reenviar devolve o mesmo resultado (replayed) mesmo depois de outra mudança; outro corpo → 409', async () => {
    const f = fixture();
    const created = await f.create();
    const confirmed = await f.service.setStatus(f.ctx(), created.appointment.id, 'confirmado', { idempotencyKey: 'chave-estado-fixo2-0001', expectedVersion: 1 });
    const again = await f.service.setStatus(f.ctx(), created.appointment.id, 'confirmado', { idempotencyKey: 'chave-estado-fixo2-0001', expectedVersion: 1 });
    expect([confirmed.replayed, again.replayed, again.appointment.version]).toEqual([false, true, 2]);
    const other = await errorOf(f.service.setStatus(f.ctx(), created.appointment.id, 'cancelado', { idempotencyKey: 'chave-estado-fixo2-0001', expectedVersion: 1 }));
    expect(other.code).toBe('APPOINTMENT_IDEMPOTENCY_CONFLICT');
    expect(f.events.filter((event) => event.action === 'appointments.status_changed')).toHaveLength(1);
  });

  it('a releitura do horário em conflito que falha é registrada (sem dado pessoal) e o 409 sai sem o horário, nunca 500', async () => {
    const inner = inMemoryAppointmentBackend();
    inner.repository.addMember(SCOPE, 'tecnico-1');
    const clock = { now: () => new Date('2026-12-13T12:00:00.000Z') };
    let calls = 0;
    let failAt = Number.POSITIVE_INFINITY;
    const backend = {
      repository: inner.repository,
      transaction: <T>(scope: typeof SCOPE, work: (tx: Parameters<Parameters<typeof inner.transaction>[1]>[0]) => Promise<T>) => {
        calls += 1;
        if (calls === failAt) return Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
        return inner.transaction(scope, work);
      },
    };
    const warnings: Array<{ payload: Record<string, unknown>; message: string }> = [];
    const service = createAppointmentService({ backend, clock, log: { warn: (payload, message) => { warnings.push({ payload, message }); } } });
    const ctx: AppointmentContext = { ...SCOPE, actorId: 'atendente-1', requestId: 'req', ownOnly: false, unitIds: null, audit: async () => undefined };
    const base = { professionalMemberId: 'tecnico-1', durationMin: 60, type: 'servico' as const, title: 'Cliente Fulano SINTETICO', notes: 'Observação pessoal SINTETICA' };
    await service.create(ctx, { ...base, startsAt: '2026-12-14T12:00:00.000Z' }, 'chave-race-fixo2-0001');
    // Sem a conferência prévia (corrida): as 4 tentativas batem na exclusão do "banco"; a 5ª transação é a releitura, que falha.
    inner.repository.skipNextOverlapPrechecks = 4;
    failAt = calls + 5;
    const error = await errorOf(service.create(ctx, { ...base, startsAt: '2026-12-14T12:30:00.000Z' }, 'chave-race-fixo2-0002'));
    expect([error.code, error.statusCode, error.details]).toEqual(['APPOINTMENT_PROFESSIONAL_CONFLICT', 409, { conflictsWith: null }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.payload).toEqual({ event: 'appointments.race_conflict_reread_failed', errorCode: '57014', errorName: 'Error' });
    expect(JSON.stringify(warnings)).not.toMatch(/Fulano|pessoal|tecnico-1|statement timeout/u);
  });
});

describe('FIX-O19D (T-O18-01): a mesma chave de criação entra em fila antes de gravar o horário', () => {
  /** Repositório em memória que anota a ordem das chamadas que importam (e o que a trava da chave recebeu). */
  class RecordingRepository extends InMemoryAppointmentRepository {
    readonly calls: string[] = [];
    readonly locks: Array<{ tenantId: string; companyId: string; keyHash: string }> = [];
    readonly requestKeys: string[] = [];

    override async lockRequestKey(tx: InMemoryAppointmentTx, scope: AppointmentScope, keyHash: string): Promise<void> {
      this.calls.push('lockRequestKey');
      this.locks.push({ tenantId: scope.tenantId, companyId: scope.companyId, keyHash });
      return super.lockRequestKey(tx, scope, keyHash);
    }

    override async findRequest(tx: InMemoryAppointmentTx, scope: AppointmentScope, keyHash: string) {
      this.calls.push('findRequest');
      return super.findRequest(tx, scope, keyHash);
    }

    override async insertAppointment(tx: InMemoryAppointmentTx, scope: AppointmentScope, row: Parameters<InMemoryAppointmentRepository['insertAppointment']>[2]) {
      this.calls.push('insertAppointment');
      return super.insertAppointment(tx, scope, row);
    }

    override async insertRequest(tx: InMemoryAppointmentTx, scope: AppointmentScope, row: Parameters<InMemoryAppointmentRepository['insertRequest']>[2]) {
      this.calls.push('insertRequest');
      this.requestKeys.push(row.keyHash);
      return super.insertRequest(tx, scope, row);
    }
  }

  function recordingFixture() {
    const repository = new RecordingRepository();
    const backend = inMemoryAppointmentBackend(repository);
    repository.addMember(SCOPE, 'tecnico-1');
    repository.addServiceOrder(SCOPE, { id: ORDER_TEC1, technicianMemberId: 'tecnico-1', vendorMemberId: null });
    const service = createAppointmentService({ backend, clock: { now: () => new Date('2026-12-13T12:00:00.000Z') } });
    const ctx: AppointmentContext = { ...SCOPE, actorId: 'atendente-1', requestId: 'req-o19d', ownOnly: false, unitIds: null, audit: async () => undefined };
    const input: CreateAppointmentInput = { professionalMemberId: 'tecnico-1', startsAt: '2026-12-14T12:00:00.000Z', durationMin: 60, type: 'servico', title: 'Fila da chave SINTETICO' };
    return { repository, backend, service, ctx, input };
  }

  it('create trava a chave (inquilino + empresa + hash) antes de ler a chave e de gravar o horário; a repetição também passa pela fila', async () => {
    const f = recordingFixture();
    const first = await f.service.create(f.ctx, f.input, 'chave-o19d-fila-0001');
    // A trava é a PRIMEIRA chamada da transação: antes do replay, da conferência e da gravação do horário.
    expect(f.repository.calls[0]).toBe('lockRequestKey');
    expect(f.repository.calls.indexOf('lockRequestKey')).toBeLessThan(f.repository.calls.indexOf('findRequest'));
    expect(f.repository.calls.indexOf('lockRequestKey')).toBeLessThan(f.repository.calls.indexOf('insertAppointment'));
    // A trava usa o mesmo hash que a chave gravada (nunca a chave crua) e o escopo da sessão.
    expect(f.repository.locks).toEqual([{ ...SCOPE, keyHash: f.repository.requestKeys[0] }]);
    expect(f.repository.locks[0]!.keyHash).toMatch(/^[0-9a-f]{64}$/u);

    f.repository.calls.length = 0;
    const again = await f.service.create(f.ctx, f.input, 'chave-o19d-fila-0001');
    expect([again.replayed, again.appointment.id]).toEqual([true, first.appointment.id]);
    expect(f.repository.calls).toEqual(['lockRequestKey', 'findRequest']);
    expect(f.repository.locks).toHaveLength(2);
    expect(f.repository.locks[1]).toEqual(f.repository.locks[0]);
  });

  it('createWithin (porta da OS, na transação de quem chama) NÃO ganha trava nova', async () => {
    const f = recordingFixture();
    const result = await f.backend.transaction(SCOPE, (tx) => f.service.createWithin(tx, f.ctx, { ...f.input, serviceOrderId: ORDER_TEC1 }, 'chave-o19d-os-0001'));
    expect(result.replayed).toBe(false);
    expect(f.repository.calls).not.toContain('lockRequestKey');
    expect(f.repository.calls).toContain('insertAppointment');
  });
});