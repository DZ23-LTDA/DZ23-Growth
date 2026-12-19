import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { appointmentsRouteAccess } from '../api/src/access-control/route-inventory/f5-agenda.js';
import { createAppointmentService, inMemoryAppointmentBackend } from '../api/src/appointments/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestToken, errorCode } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AppointmentContext } from '../api/src/appointments/index.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';

/*
 * F5-E2: rotas da agenda tipada (`/api/appointments`) no app de teste sem banco (repositório em memória). Desde a junção
 * da onda 2, o app de teste registra o plugin (opção `appointments` do `buildTestApp`).
 *   sessão (401) → empresa da sessão → RBAC → perfil `calendar` (403 ACCESS_* ANTES de ler o corpo e de qualquer
 *   leitura) → zod (400, em português) → serviço ("só os seus" pelo profissional; alheio, de outra empresa ou inexistente
 *   → o MESMO 404).
 * A1 + R-F5-05: atendente vê/cria/edita a empresa inteira; vendedor vê/cria/edita só os seus; técnico vê/edita só os seus.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER_COMPANY = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const UNKNOWN = '44444444-4444-4444-8444-444444444444';
const PORTUGUESE_ONLY = /\b(the|is|was|not|already|required|invalid)\b/iu;

const MEMBERS = {
  'dono-1': { role: 'company_owner', preset: 'dono' },
  'vendedor-1': { role: 'sales', preset: 'vendedor' },
  'tecnico-1': { role: 'operator', preset: 'tecnico' },
  'tecnico-2': { role: 'operator', preset: 'tecnico' },
  'atendente-1': { role: 'operator', preset: 'atendente' },
  'comprador-1': { role: 'operator', preset: 'comprador' },
  'leitura-1': { role: 'viewer', preset: 'somente_leitura' },
} as const satisfies Record<string, { role: string; preset: PresetProfileKey }>;
type Member = keyof typeof MEMBERS;
const MEMBER_IDS = Object.keys(MEMBERS) as Member[];

function memberData() {
  return {
    usersFallbackData: {
      users: MEMBER_IDS.map((id) => ({
        id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id },
        createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z',
      })),
    },
    membershipFallbackData: {
      tenantMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, role: 'operator', status: 'active' as const })),
      companyMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, role: MEMBERS[id].role, status: 'active' as const })),
    },
  };
}

function preset(member: Member): EffectiveAccess {
  const profile = PRESET_PROFILES[MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean } = {}) {
  const clock = { now: () => new Date('2026-12-13T12:00:00.000Z') };
  const backend = inMemoryAppointmentBackend();
  for (const scope of [SCOPE, OTHER_COMPANY]) {
    backend.repository.addParty(scope, CUSTOMER);
    for (const member of ['tecnico-1', 'tecnico-2', 'vendedor-1']) backend.repository.addMember(scope, member);
  }
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  // Junção da onda 2 (app.ts + helpers/app.ts): o app de teste registra o plugin com a opção `appointments` (o MESMO
  // backend, relógio e trilha deste teste).
  const context = await buildTestApp({}, { ...memberData(), appointments: { backend, clock, audit } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as Member);
  });
  fixtures.push({ close: () => context.close() });
  const service = createAppointmentService({ backend, clock });
  const ctx = (scope = SCOPE): AppointmentContext => ({ ...scope, actorId: 'dono-1', requestId: 'req', ownOnly: false, unitIds: null, audit: async () => undefined });
  const send = async (actor: Member, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => context.app.inject({
    method, url, headers: { authorization: `Bearer ${await accessTestToken(actor)}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  let seq = 0;
  const createDirect = async (professionalMemberId: string, startsAt: string, scope = SCOPE) => (await service.create(ctx(scope), {
    professionalMemberId, startsAt, durationMin: 60, type: 'servico', title: 'Atendimento SINTETICO',
  }, `chave-e2-direto-${String(++seq).padStart(4, '0')}`)).appointment;
  return { app: context.app, backend, events, send, service, createDirect };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const fill = (path: string) => path.replace(':id', UNKNOWN).replace(':memberId', 'tecnico-1');
const body = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: 'chave-http-agenda-0001-sintetico', professionalMemberId: 'tecnico-1', customerPartyId: CUSTOMER,
  startsAt: '2026-12-14T12:00:00.000Z', durationMin: 60, type: 'servico', title: 'Instalação SINTETICO', ...overrides,
});

describe('F5-E2: rotas da agenda', () => {
  it('toda rota do plugin tem decisão no fragmento f5-agenda e vice-versa', async () => {
    const fixture = await buildFixture();
    const registered = fixture.app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/appointments'))
      .map((route) => `${route.method} ${route.path}`).sort();
    expect(registered).toEqual(Object.keys(appointmentsRouteAccess.routes).sort());
    // Correção O8: + GET /api/appointments/professionals (P-E6-a) e POST /api/appointments/:id/opportunity (P-E6-b).
    expect(registered).toHaveLength(13);
    for (const decision of Object.values(appointmentsRouteAccess.routes)) {
      expect(decision.kind).toBe('profile');
      if (decision.kind === 'profile') expect(decision.checks.every(([resource]) => resource === 'calendar')).toBe(true);
    }
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo (corpo inválido, id inexistente: sempre 403)', async () => {
    const fixture = await buildFixture({ empty: true });
    for (const route of Object.keys(appointmentsRouteAccess.routes)) {
      const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PUT' | 'DELETE', string];
      const response = await fixture.send('dono-1', method, fill(path), method === 'GET' || method === 'DELETE' ? undefined : { lixo: true });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
  });

  it('cada perfil pronto só faz o que o A1 deu: técnico não cria; comprador não vê; leitura só vê', async () => {
    const fixture = await buildFixture();
    const expectations: Array<[Member, 'GET' | 'POST', string, unknown, number]> = [
      ['tecnico-1', 'POST', '/api/appointments', { lixo: true }, 403],
      ['comprador-1', 'GET', '/api/appointments?from=2026-12-14T00:00:00Z&to=2026-12-15T00:00:00Z', undefined, 403],
      ['leitura-1', 'GET', '/api/appointments?from=2026-12-14T00:00:00Z&to=2026-12-15T00:00:00Z', undefined, 200],
      ['leitura-1', 'POST', '/api/appointments', { lixo: true }, 403],
      ['vendedor-1', 'POST', '/api/appointments', body({ professionalMemberId: 'tecnico-1' }), 403],
    ];
    for (const [member, method, url, payload, status] of expectations) {
      const response = await fixture.send(member, method, url, payload);
      expect(response.statusCode, `${member} ${method} ${url}: ${response.body}`).toBe(status);
    }
    const own = await fixture.send('vendedor-1', 'POST', '/api/appointments', body({ professionalMemberId: 'tecnico-1' }));
    expect(errorCode(own.body)).toBe('ACCESS_OWN_ONLY');
  });

  it('cria, repete, conflita, remarca e muda o estado pelo HTTP; erros em português com a próxima ação', async () => {
    const fixture = await buildFixture();
    const created = await fixture.send('atendente-1', 'POST', '/api/appointments', body());
    expect(created.statusCode, created.body).toBe(201);
    const appointment = data(created).appointment;
    expect(appointment).toMatchObject({ professionalMemberId: 'tecnico-1', status: 'agendado', endsAt: '2026-12-14T13:00:00.000Z', version: 1 });
    const replay = await fixture.send('atendente-1', 'POST', '/api/appointments', body());
    expect([replay.statusCode, data(replay).replayed, data(replay).appointment.id]).toEqual([200, true, appointment.id]);
    const otherBody = await fixture.send('atendente-1', 'POST', '/api/appointments', body({ title: 'Outro SINTETICO' }));
    expect([otherBody.statusCode, errorCode(otherBody.body)]).toEqual([409, 'APPOINTMENT_IDEMPOTENCY_CONFLICT']);

    const conflict = await fixture.send('atendente-1', 'POST', '/api/appointments', body({ idempotencyKey: 'chave-http-agenda-0002-sintetico', startsAt: '2026-12-14T12:30:00.000Z' }));
    expect([conflict.statusCode, errorCode(conflict.body)]).toEqual([409, 'APPOINTMENT_PROFESSIONAL_CONFLICT']);
    const conflictError = JSON.parse(conflict.body).error;
    expect(conflictError.details).toEqual({ conflictsWith: { startsAt: '2026-12-14T12:00:00.000Z', endsAt: '2026-12-14T13:00:00.000Z' } });
    expect(conflictError.message).not.toMatch(PORTUGUESE_ONLY);

    const invalid = await fixture.send('atendente-1', 'POST', '/api/appointments', body({ idempotencyKey: 'chave-http-agenda-0003-sintetico', durationMin: 'muito' }));
    expect([invalid.statusCode, errorCode(invalid.body)]).toEqual([400, 'VALIDATION_ERROR']);
    expect(JSON.parse(invalid.body).error.message).not.toMatch(PORTUGUESE_ONLY);

    const moved = await fixture.send('tecnico-1', 'POST', `/api/appointments/${appointment.id}/reschedule`, { startsAt: '2026-12-14T12:00:00.000Z', durationMin: 90, expectedVersion: 1 });
    expect([moved.statusCode, data(moved).appointment.version, data(moved).appointment.endsAt]).toEqual([200, 2, '2026-12-14T13:30:00.000Z']);
    const stale = await fixture.send('tecnico-1', 'POST', `/api/appointments/${appointment.id}/reschedule`, { startsAt: '2026-12-14T15:00:00.000Z', durationMin: 60, expectedVersion: 1 });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'APPOINTMENT_CONCURRENT_UPDATE']);
    const done = await fixture.send('tecnico-1', 'POST', `/api/appointments/${appointment.id}/status`, { status: 'concluido' });
    expect([done.statusCode, data(done).appointment.status]).toEqual([200, 'concluido']);
    expect(fixture.events.map((event) => event.action)).toEqual(['appointments.created', 'appointments.rescheduled', 'appointments.status_changed']);
  });

  it('técnico: agendamento alheio, de outra empresa ou inexistente → o mesmo 404; a lista só traz os seus', async () => {
    const fixture = await buildFixture();
    const mine = await fixture.createDirect('tecnico-1', '2026-12-14T12:00:00.000Z');
    const theirs = await fixture.createDirect('tecnico-2', '2026-12-14T12:00:00.000Z');
    const otherCompany = await fixture.createDirect('tecnico-1', '2026-12-14T15:00:00.000Z', OTHER_COMPANY);
    for (const id of [theirs.id, otherCompany.id, UNKNOWN]) {
      const read = await fixture.send('tecnico-1', 'GET', `/api/appointments/${id}`);
      expect([read.statusCode, errorCode(read.body)], id).toEqual([404, 'APPOINTMENT_NOT_FOUND']);
      const status = await fixture.send('tecnico-1', 'POST', `/api/appointments/${id}/status`, { status: 'cancelado', expectedVersion: 99 });
      expect([status.statusCode, errorCode(status.body)], id).toEqual([404, 'APPOINTMENT_NOT_FOUND']);
    }
    const list = await fixture.send('tecnico-1', 'GET', '/api/appointments?from=2026-12-14T00:00:00Z&to=2026-12-15T00:00:00Z');
    expect(data(list).appointments.map((item: { id: string }) => item.id)).toEqual([mine.id]);
    const all = await fixture.send('atendente-1', 'GET', '/api/appointments?from=2026-12-14T00:00:00Z&to=2026-12-15T00:00:00Z');
    expect(data(all).appointments).toHaveLength(2);
  });

  it('expediente, folga e horários livres pelo HTTP; fora do expediente → 422 e confirmação reenvia', async () => {
    const fixture = await buildFixture();
    const hours = await fixture.send('atendente-1', 'PUT', '/api/appointments/professionals/tecnico-1/working-hours', {
      timeZone: 'America/Sao_Paulo', intervals: [{ weekday: 1, startMinute: 480, endMinute: 720 }],
    });
    expect([hours.statusCode, data(hours).workingHours.configured]).toEqual([200, true]);
    const read = await fixture.send('tecnico-1', 'GET', '/api/appointments/professionals/tecnico-1/working-hours');
    expect(data(read).workingHours).toEqual({ professionalMemberId: 'tecnico-1', timeZone: 'America/Sao_Paulo', configured: true, intervals: [{ weekday: 1, startMinute: 480, endMinute: 720 }] });
    const foreign = await fixture.send('tecnico-1', 'PUT', '/api/appointments/professionals/tecnico-2/working-hours', { intervals: [] });
    expect([foreign.statusCode, errorCode(foreign.body)]).toEqual([403, 'ACCESS_OWN_ONLY']);

    const off = await fixture.send('atendente-1', 'POST', '/api/appointments/professionals/tecnico-1/time-off', { startsAt: '2026-12-14T14:00:00.000Z', endsAt: '2026-12-14T15:00:00.000Z', reason: 'Curso SINTETICO' });
    expect(off.statusCode, off.body).toBe(201);
    const listedOff = await fixture.send('tecnico-1', 'GET', '/api/appointments/professionals/tecnico-1/time-off?from=2026-12-14T00:00:00Z&to=2026-12-15T00:00:00Z');
    expect(data(listedOff).timeOff).toHaveLength(1);

    await fixture.send('atendente-1', 'POST', '/api/appointments', body());
    const free = await fixture.send('tecnico-1', 'GET', '/api/appointments/availability?professionalMemberId=tecnico-1&date=2026-12-14&durationMin=60');
    expect(free.statusCode, free.body).toBe(200);
    expect(data(free).availability.slots.map((slot: { startsAt: string }) => slot.startsAt)).toEqual(['2026-12-14T11:00:00.000Z', '2026-12-14T13:00:00.000Z']);

    const outside = await fixture.send('atendente-1', 'POST', '/api/appointments', body({ idempotencyKey: 'chave-http-agenda-0010-sintetico', startsAt: '2026-12-14T18:00:00.000Z' }));
    expect([outside.statusCode, errorCode(outside.body)]).toEqual([422, 'APPOINTMENT_OUTSIDE_WORKING_HOURS']);
    const confirmed = await fixture.send('atendente-1', 'POST', '/api/appointments', body({ idempotencyKey: 'chave-http-agenda-0011-sintetico', startsAt: '2026-12-14T18:00:00.000Z', allowOutsideHours: true }));
    expect([confirmed.statusCode, data(confirmed).appointment.outsideWorkingHours]).toEqual([201, true]);

    const removed = await fixture.send('tecnico-1', 'DELETE', `/api/appointments/time-off/${data(off).timeOff.id}`);
    expect(removed.statusCode, removed.body).toBe(200);
    const gone = await fixture.send('tecnico-1', 'DELETE', `/api/appointments/time-off/${data(off).timeOff.id}`);
    expect([gone.statusCode, errorCode(gone.body)]).toEqual([404, 'APPOINTMENT_TIME_OFF_NOT_FOUND']);
  });

  it('FIX-F5-O2 (item 1): membro SEM unidade não vê nem mexe no agendamento de unidade (lista sem ele; 404 no detalhe, remarcar e estado); o dono vê tudo', async () => {
    const fixture = await buildFixture();
    const UNIT_1 = '33333333-3333-4333-8333-333333333331';
    fixture.backend.repository.addBusinessUnit(SCOPE, UNIT_1);
    const owner: AppointmentContext = { ...SCOPE, actorId: 'dono-1', requestId: 'req', ownOnly: false, unitIds: null, audit: async () => undefined };
    const create = async (professionalMemberId: string, startsAt: string, businessUnitId: string | null, label: string) => (await fixture.service.create(owner, {
      professionalMemberId, startsAt, durationMin: 60, type: 'servico', title: 'Atendimento SINTETICO', businessUnitId,
    }, `chave-fixo2-unidade-${label}-sintetico`)).appointment;
    const inUnit = await create('tecnico-1', '2026-12-14T12:00:00.000Z', UNIT_1, 'com');
    const noUnit = await create('tecnico-1', '2026-12-14T15:00:00.000Z', null, 'sem');
    const window = '/api/appointments?from=2026-12-14T00:00:00Z&to=2026-12-15T00:00:00Z';

    // atendente (empresa inteira, sem unidade) e técnico ("só os seus", sem unidade): o agendamento da unidade some e
    // toda tentativa sobre ele recebe o MESMO 404 do inexistente.
    for (const member of ['atendente-1', 'tecnico-1'] as const) {
      const listed = data(await fixture.send(member, 'GET', window)).appointments.map((item: { id: string }) => item.id);
      expect(listed, member).toEqual([noUnit.id]);
      const attempts: Array<['GET' | 'POST', string, unknown]> = [
        ['GET', `/api/appointments/${inUnit.id}`, undefined],
        ['POST', `/api/appointments/${inUnit.id}/reschedule`, { startsAt: '2026-12-14T18:00:00.000Z', durationMin: 60, expectedVersion: 1 }],
        ['POST', `/api/appointments/${inUnit.id}/status`, { status: 'cancelado', expectedVersion: 1 }],
        ['POST', `/api/appointments/${inUnit.id}/status`, { status: 'confirmado' }],
      ];
      for (const [method, url, payload] of attempts) {
        const response = await fixture.send(member, method, url, payload);
        expect([response.statusCode, errorCode(response.body)], `${member} ${method} ${url}`).toEqual([404, 'APPOINTMENT_NOT_FOUND']);
      }
    }
    // Criar pedindo a unidade fora do alcance é recusado (o mesmo tratamento da OS); sem pedir, nasce sem unidade.
    const denied = await fixture.send('atendente-1', 'POST', '/api/appointments', body({ idempotencyKey: 'chave-fixo2-unidade-negada-sintetico', businessUnitId: UNIT_1, startsAt: '2026-12-15T12:00:00.000Z' }));
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([403, 'APPOINTMENT_BUSINESS_UNIT_DENIED']);
    const free = await fixture.send('atendente-1', 'POST', '/api/appointments', body({ idempotencyKey: 'chave-fixo2-unidade-livre-sintetico', startsAt: '2026-12-15T12:00:00.000Z' }));
    expect([free.statusCode, data(free).appointment.businessUnitId]).toEqual([201, null]);

    // Nada mudou no agendamento da unidade; o dono (empresa inteira) vê os dois e cria na unidade.
    const ownerList = data(await fixture.send('dono-1', 'GET', window)).appointments.map((item: { id: string }) => item.id);
    expect(ownerList).toEqual([inUnit.id, noUnit.id]);
    expect(data(await fixture.send('dono-1', 'GET', `/api/appointments/${inUnit.id}`)).appointment).toMatchObject({ version: 1, status: 'agendado', businessUnitId: UNIT_1 });
    const ownerCreate = await fixture.send('dono-1', 'POST', '/api/appointments', body({ idempotencyKey: 'chave-fixo2-unidade-dono-sintetico', businessUnitId: UNIT_1, startsAt: '2026-12-16T12:00:00.000Z' }));
    expect([ownerCreate.statusCode, data(ownerCreate).appointment.businessUnitId]).toEqual([201, UNIT_1]);
  });

  it('FIX-F5-O2 (item 7): folga pelo HTTP com idempotencyKey — reenviar não duplica (200, replayed); outro corpo → 409', async () => {
    const fixture = await buildFixture();
    const off = { startsAt: '2026-12-14T14:00:00.000Z', endsAt: '2026-12-14T15:00:00.000Z', reason: 'Curso SINTETICO', idempotencyKey: 'chave-http-folga-fixo2-0001' };
    const first = await fixture.send('atendente-1', 'POST', '/api/appointments/professionals/tecnico-1/time-off', off);
    const again = await fixture.send('atendente-1', 'POST', '/api/appointments/professionals/tecnico-1/time-off', off);
    expect([first.statusCode, data(first).replayed, again.statusCode, data(again).replayed]).toEqual([201, false, 200, true]);
    expect(data(again).timeOff.id).toBe(data(first).timeOff.id);
    const listed = await fixture.send('atendente-1', 'GET', '/api/appointments/professionals/tecnico-1/time-off?from=2026-12-14T00:00:00Z&to=2026-12-15T00:00:00Z');
    expect(data(listed).timeOff).toHaveLength(1);
    const other = await fixture.send('atendente-1', 'POST', '/api/appointments/professionals/tecnico-1/time-off', { ...off, reason: 'Outro SINTETICO' });
    expect([other.statusCode, errorCode(other.body)]).toEqual([409, 'APPOINTMENT_IDEMPOTENCY_CONFLICT']);
  });
});

describe('Correção O8 (P-E6-a): GET /api/appointments/professionals — equipe da agenda com a permissão da agenda', () => {
  const UNIT_1 = '33333333-3333-4333-8333-333333333331';
  const UNIT_2 = '33333333-3333-4333-8333-333333333332';
  const CALENDAR_ONLY: EffectiveAccess = {
    profileId: 'test:so-agenda', profileName: 'Só agenda', isOwner: false, grants: [{ resource: 'calendar', actions: ['view'], ownOnly: false }],
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };

  async function team() {
    const fixture = await buildFixture();
    // Nomes e unidades dos membros (o Postgres lê o nome do cadastro de usuários e as unidades do vínculo ATIVO da pessoa).
    fixture.backend.repository.addMember(SCOPE, 'tecnico-1', { name: 'Bruna Técnica SINTETICO' });
    fixture.backend.repository.addMember(SCOPE, 'tecnico-2', { name: 'Ana Técnica SINTETICO', businessUnitIds: [UNIT_1] });
    fixture.backend.repository.addMember(SCOPE, 'vendedor-1', { name: 'Carlos Vendedor SINTETICO', businessUnitIds: [UNIT_2] });
    fixture.backend.repository.addMember(SCOPE, 'sem-nome-1');
    fixture.backend.repository.addMember(OTHER_COMPANY, 'outra-empresa-1', { name: 'Pessoa de outra empresa SINTETICO' });
    return fixture;
  }

  it('a rota está no fragmento f5-agenda (calendar: ver) e no escopo "cadastro"', async () => {
    const decision = appointmentsRouteAccess.routes['GET /api/appointments/professionals'];
    expect(decision && decision.kind === 'profile' ? decision.checks : null).toEqual([['calendar', 'view']]);
    const { F5_OWN_SCOPE } = await import('../api/src/access-control/route-inventory/f5-own-scope.js');
    expect(F5_OWN_SCOPE['GET /api/appointments/professionals']).toBe('cadastro');
  });

  it('perfil só com a agenda (sem ordens de serviço) lê a equipe: só id e nome, por nome e id, só da empresa; nunca e-mail', async () => {
    const fixture = await team();
    vi.spyOn(fixture.app.access, 'forRequest').mockResolvedValue(CALENDAR_ONLY);
    const response = await fixture.send('atendente-1', 'GET', '/api/appointments/professionals');
    expect(response.statusCode, response.body).toBe(200);
    // Sem unidade na sessão (quem não é dono): "lista vazia = só sem unidade" → só quem não tem unidade.
    expect(data(response)).toEqual({ items: [{ id: 'tecnico-1', name: 'Bruna Técnica SINTETICO' }, { id: 'sem-nome-1', name: 'Pessoa sem nome cadastrado' }] });
    expect(response.body).not.toMatch(/@|email/iu);
    // A rota dos técnicos da OS continua exigindo ordens de serviço (o perfil só de agenda não passa por lá).
    expect((await fixture.send('atendente-1', 'GET', '/api/service-orders/technicians')).statusCode).toBe(403);
  });

  it('unidades: o dono vê todos; com unidades na sessão, os sem unidade e os das unidades; lista vazia = só os sem unidade', async () => {
    const fixture = await team();
    const owner = await fixture.send('dono-1', 'GET', '/api/appointments/professionals');
    expect(data(owner).items.map((item: { id: string }) => item.id)).toEqual(['tecnico-2', 'tecnico-1', 'vendedor-1', 'sem-nome-1']);
    const ctx = (unitIds: string[] | null): AppointmentContext => ({ ...SCOPE, actorId: 'atendente-1', requestId: 'req', ownOnly: true, unitIds, audit: async () => undefined });
    expect((await fixture.service.professionals(ctx([UNIT_1]))).map((item) => item.id)).toEqual(['tecnico-2', 'tecnico-1', 'sem-nome-1']);
    expect((await fixture.service.professionals(ctx([]))).map((item) => item.id)).toEqual(['tecnico-1', 'sem-nome-1']);
    expect((await fixture.service.professionals(ctx(null))).map((item) => item.id)).toEqual(['tecnico-2', 'tecnico-1', 'vendedor-1', 'sem-nome-1']);
  });

  it('403 antes de qualquer leitura sem calendar: ver (comprador e perfil vazio)', async () => {
    const fixture = await team();
    const response = await fixture.send('comprador-1', 'GET', '/api/appointments/professionals');
    expect([response.statusCode, errorCode(response.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
  });
});

describe('Correção O8 (P-E6-b): POST /api/appointments/:id/opportunity — vínculo com a oportunidade do funil', () => {
  const OPPORTUNITY = '55555555-5555-4555-8555-555555555551';
  const OPPORTUNITY_2 = '55555555-5555-4555-8555-555555555552';
  const FOREIGN_OPPORTUNITY = '55555555-5555-4555-8555-555555555559';

  async function linked() {
    const fixture = await buildFixture();
    fixture.backend.repository.addOpportunity(SCOPE, OPPORTUNITY);
    fixture.backend.repository.addOpportunity(SCOPE, OPPORTUNITY_2);
    fixture.backend.repository.addOpportunity(OTHER_COMPANY, FOREIGN_OPPORTUNITY);
    return fixture;
  }
  const link = (opportunityId: string, expectedVersion: number, key = 'chave-o8-oportunidade-0001') => ({ opportunityId, expectedVersion, idempotencyKey: key });

  it('grava o vínculo (versão + 1, trilha), aparece em opportunityId; repetir igual devolve o mesmo; outra oportunidade → 409', async () => {
    const fixture = await linked();
    const appointment = await fixture.createDirect('tecnico-1', '2026-12-14T12:00:00.000Z');
    expect(data(await fixture.send('atendente-1', 'GET', `/api/appointments/${appointment.id}`)).appointment.opportunityId).toBeNull();
    const first = await fixture.send('atendente-1', 'POST', `/api/appointments/${appointment.id}/opportunity`, link(OPPORTUNITY, 1));
    expect(first.statusCode, first.body).toBe(200);
    expect(data(first)).toMatchObject({ replayed: false, appointment: { id: appointment.id, opportunityId: OPPORTUNITY, version: 2 } });
    expect(fixture.events.map((event) => event.action)).toContain('appointments.opportunity_linked');
    // Mesma chave e mesmo corpo → o mesmo resultado; a mesma oportunidade com outra chave (versão já velha) também.
    const again = await fixture.send('atendente-1', 'POST', `/api/appointments/${appointment.id}/opportunity`, link(OPPORTUNITY, 1));
    const sameOther = await fixture.send('atendente-1', 'POST', `/api/appointments/${appointment.id}/opportunity`, link(OPPORTUNITY, 1, 'chave-o8-oportunidade-0002'));
    for (const response of [again, sameOther]) {
      expect(response.statusCode, response.body).toBe(200);
      expect(data(response)).toMatchObject({ replayed: true, appointment: { opportunityId: OPPORTUNITY, version: 2 } });
    }
    const otherOpportunity = await fixture.send('atendente-1', 'POST', `/api/appointments/${appointment.id}/opportunity`, link(OPPORTUNITY_2, 2, 'chave-o8-oportunidade-0003'));
    expect([otherOpportunity.statusCode, errorCode(otherOpportunity.body)]).toEqual([409, 'APPOINTMENT_OPPORTUNITY_LINKED']);
    expect(JSON.parse(otherOpportunity.body).error.message).not.toMatch(PORTUGUESE_ONLY);
    expect(data(await fixture.send('atendente-1', 'GET', `/api/appointments/${appointment.id}`)).appointment).toMatchObject({ opportunityId: OPPORTUNITY, version: 2 });
    expect(fixture.events.filter((event) => event.action === 'appointments.opportunity_linked')).toHaveLength(1);
  });

  it('expectedVersion velho → 409; oportunidade de outra empresa ou inexistente → 404 igual; nada muda', async () => {
    const fixture = await linked();
    const appointment = await fixture.createDirect('tecnico-1', '2026-12-14T12:00:00.000Z');
    const stale = await fixture.send('atendente-1', 'POST', `/api/appointments/${appointment.id}/opportunity`, link(OPPORTUNITY, 7));
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'APPOINTMENT_CONCURRENT_UPDATE']);
    const foreign = await fixture.send('atendente-1', 'POST', `/api/appointments/${appointment.id}/opportunity`, link(FOREIGN_OPPORTUNITY, 1, 'chave-o8-oportunidade-0004'));
    const unknown = await fixture.send('atendente-1', 'POST', `/api/appointments/${appointment.id}/opportunity`, link(UNKNOWN, 1, 'chave-o8-oportunidade-0005'));
    expect([foreign.statusCode, errorCode(foreign.body)]).toEqual([404, 'APPOINTMENT_OPPORTUNITY_NOT_FOUND']);
    expect(JSON.parse(foreign.body).error.message).toBe(JSON.parse(unknown.body).error.message);
    expect(data(await fixture.send('atendente-1', 'GET', `/api/appointments/${appointment.id}`)).appointment).toMatchObject({ opportunityId: null, version: 1 });
  });

  it('agendamento alheio ("só os seus") ou de outra empresa → 404; sem calendar: editar → 403 antes do corpo; corpo estrito', async () => {
    const fixture = await linked();
    const ofTecnico2 = await fixture.createDirect('tecnico-2', '2026-12-14T12:00:00.000Z');
    const otherCompany = await fixture.createDirect('tecnico-1', '2026-12-14T12:00:00.000Z', OTHER_COMPANY);
    const own = await fixture.send('tecnico-1', 'POST', `/api/appointments/${ofTecnico2.id}/opportunity`, link(OPPORTUNITY, 1));
    expect([own.statusCode, errorCode(own.body)]).toEqual([404, 'APPOINTMENT_NOT_FOUND']);
    const foreign = await fixture.send('dono-1', 'POST', `/api/appointments/${otherCompany.id}/opportunity`, link(OPPORTUNITY, 1));
    expect([foreign.statusCode, errorCode(foreign.body)]).toEqual([404, 'APPOINTMENT_NOT_FOUND']);
    // Somente leitura: recusado no RBAC (sem escrita) ou no perfil, sempre 403 antes do corpo.
    const reader = await fixture.send('leitura-1', 'POST', `/api/appointments/${ofTecnico2.id}/opportunity`, { lixo: true });
    expect(reader.statusCode).toBe(403);
    expect(errorCode(reader.body)).toMatch(/^(ACCESS_ACTION_DENIED|AUTH_PERMISSION_DENIED)$/u);
    const buyer = await fixture.send('comprador-1', 'POST', `/api/appointments/${ofTecnico2.id}/opportunity`, { lixo: true });
    expect([buyer.statusCode, errorCode(buyer.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    const extra = await fixture.send('atendente-1', 'POST', `/api/appointments/${ofTecnico2.id}/opportunity`, { ...link(OPPORTUNITY, 1), dealId: OPPORTUNITY });
    expect(extra.statusCode).toBe(400);
  });
});