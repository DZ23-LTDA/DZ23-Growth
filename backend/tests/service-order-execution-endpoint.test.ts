import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { serviceOrderExecutionRouteAccess } from '../api/src/access-control/route-inventory/f5-os-execucao.js';
import { registerServiceOrderExecutionRoutes } from '../api/src/plugins/service-orders-execution.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestToken, errorCode } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { createExecucaoMemoria } from './helpers/service-order-execucao-memoria.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';

/*
 * F5-E3: rotas da execução da OS (agenda, peças, mão de obra) no app de teste sem banco. Ordem: sessão (401) → empresa →
 * RBAC → perfil `service_orders` (e `calendar: criar` no agendar) — 403 ACCESS_* ANTES de ler o corpo e de qualquer leitura
 * → zod (400) → serviço ("só os seus"; OS alheia, de outra empresa ou inexistente → o MESMO 404). O valor das peças só vai
 * para quem vê custo (R-F5-08); cancelar apontamento já lançado exige aprovar.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER_COMPANY = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const UNKNOWN = '44444444-4444-4444-8444-444444444444';

const MEMBERS = {
  'dono-1': { role: 'company_owner', preset: 'dono' },
  'admin-1': { role: 'manager', preset: 'administrador' },
  'financeiro-1': { role: 'financial', preset: 'financeiro' },
  'tecnico-1': { role: 'operator', preset: 'tecnico' },
  'tecnico-2': { role: 'operator', preset: 'tecnico' },
  'atendente-1': { role: 'operator', preset: 'atendente' },
} as const satisfies Record<string, { role: string; preset: PresetProfileKey }>;
type Member = keyof typeof MEMBERS;
const MEMBER_IDS = Object.keys(MEMBERS) as Member[];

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
  const env = createExecucaoMemoria(SCOPE);
  env.addCustomer(CUSTOMER);
  for (const member of MEMBER_IDS) {
    env.backend.repository.addMember(SCOPE, member);
    env.appointmentsRepository.addMember(SCOPE, member);
  }
  env.backend.repository.addParty(OTHER_COMPANY, CUSTOMER);
  env.backend.repository.addMember(OTHER_COMPANY, 'dono-1');
  const location = randomUUID();
  env.addLocation({ id: location, code: 'PRINCIPAL', isDefaultForSales: true });
  const product = randomUUID();
  env.addProduct({ productId: product, name: 'Peça SINTETICO' });
  await env.seedStock({ productId: product, locationId: location, qtyMilli: 10_000, valueCents: 10_000 });
  const service = randomUUID();
  env.repository.services.set(service, { name: 'Hora técnica SINTETICO', salePriceCents: 12_000 });
  env.backend.repository.addProduct(SCOPE, service);
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    usersFallbackData: {
      users: MEMBER_IDS.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z' })),
    },
    membershipFallbackData: {
      tenantMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, role: 'operator', status: 'active' as const })),
      companyMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, role: MEMBERS[id].role, status: 'active' as const })),
    },
    // As rotas da E1 (mudança de estado e itens) e as da E3 usam o MESMO backend em memória, com os ganchos de estoque.
    serviceOrders: { backend: env.backend, storage: new MemoryServiceOrderStorage(), clock: env.clock, audit },
    // Depois da junção (app.ts + helpers/app.ts), o app de teste registra o plugin com esta opção.
    serviceOrdersExecution: { backend: env.backend, execution: env.deps, clock: env.clock, audit },
  } as Parameters<typeof buildTestApp>[1]);
  // Antes da junção o app de teste ainda não registra a execução da OS: o teste registra com as MESMAS dependências.
  if (!context.app.hasRoute({ method: 'POST', url: '/api/service-orders/:id/schedule' })) {
    await registerServiceOrderExecutionRoutes(context.app, { backend: env.backend, execution: env.deps, clock: env.clock, audit });
  }
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as Member);
  });
  fixtures.push({ close: () => context.close() });
  const send = async (actor: Member, method: 'GET' | 'POST', url: string, payload?: unknown) => context.app.inject({
    method, url, headers: { authorization: `Bearer ${await accessTestToken(actor)}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  let seq = 0;
  const key = (label: string) => `chave-e3-http-${label}-${String(++seq).padStart(4, '0')}`;
  const open = async (technicianMemberId: string | null, items: ServiceOrderItemInput[] = [], scope = SCOPE) => {
    const { order } = await env.module.orders.open(serviceOrderContext(scope, 'dono-1'), {
      customerPartyId: CUSTOMER, technicianMemberId, reportedIssue: 'Defeito SINTETICO', items,
    }, key('abrir'));
    env.linkOrder(order);
    return order;
  };
  return { app: context.app, env, events, send, key, open, product, location, service };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const fill = (path: string) => path.replace(':entryId', UNKNOWN).replace(':id', UNKNOWN);

describe('F5-E3: rotas da execução da OS', () => {
  it('toda rota do plugin tem decisão no fragmento f5-os-execucao e vice-versa', async () => {
    const fixture = await buildFixture();
    const mine = new Set(Object.keys(serviceOrderExecutionRouteAccess.routes));
    const registered = fixture.app.routePolicyInventory.filter((route) => route.method !== 'HEAD').map((route) => `${route.method} ${route.path}`)
      .filter((route) => mine.has(route)).sort();
    expect(registered).toEqual([...mine].sort());
    expect(registered).toHaveLength(8);
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo (corpo inválido, id inexistente: sempre 403)', async () => {
    const fixture = await buildFixture({ empty: true });
    for (const route of Object.keys(serviceOrderExecutionRouteAccess.routes)) {
      const [method, path] = route.split(' ') as ['GET' | 'POST', string];
      const response = await fixture.send('admin-1', method, fill(path), method === 'GET' ? undefined : { lixo: true });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
  });

  it('agendar exige editar a OS E criar na agenda: técnico (agenda só editar) recebe 403; o dono agenda', async () => {
    const fixture = await buildFixture();
    const order = await fixture.open('tecnico-1');
    const body = { professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, idempotencyKey: fixture.key('agendar') };
    const refused = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/schedule`, body);
    expect(refused.statusCode).toBe(403);
    expect(errorCode(refused.body)).toMatch(/^ACCESS_/u);
    const created = await fixture.send('dono-1', 'POST', `/api/service-orders/${order.id}/schedule`, body);
    expect(created.statusCode).toBe(201);
    expect(data(created)).toMatchObject({ replayed: false, order: { status: 'agendada' }, appointment: { serviceOrderId: order.id } });
    expect((await fixture.send('dono-1', 'POST', `/api/service-orders/${order.id}/schedule`, body)).statusCode).toBe(200);
  });

  it('FIX-PEND-89: o atendente pronto agenda a OS para o técnico (editar a OS + criar na agenda); OS de outra empresa → o MESMO 404', async () => {
    const fixture = await buildFixture();
    const order = await fixture.open('tecnico-1');
    const body = { professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T14:00:00-03:00', durationMin: 60, idempotencyKey: fixture.key('agendar-atendente') };
    const created = await fixture.send('atendente-1', 'POST', `/api/service-orders/${order.id}/schedule`, body);
    expect(created.statusCode, created.body).toBe(201);
    expect(data(created)).toMatchObject({
      replayed: false, order: { status: 'agendada', technicianMemberId: 'tecnico-1' }, appointment: { serviceOrderId: order.id, professionalMemberId: 'tecnico-1' },
    });
    expect(fixture.events.map((event) => event.action)).toContain('service_orders.scheduled');
    expect((await fixture.send('atendente-1', 'POST', `/api/service-orders/${order.id}/schedule`, body)).statusCode).toBe(200);
    // O técnico continua sem agendar (agenda só editar, sem criar).
    const again = await fixture.open('tecnico-1');
    const refused = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${again.id}/schedule`, { ...body, idempotencyKey: fixture.key('agendar-tecnico') });
    expect(refused.statusCode).toBe(403);
    expect(errorCode(refused.body)).toMatch(/^ACCESS_/u);
    // OS de outra empresa e inexistente: o mesmo 404, nada agendado.
    const foreign = await fixture.open(null, [], OTHER_COMPANY);
    const responses = await Promise.all([foreign.id, UNKNOWN].map((id) => fixture.send('atendente-1', 'POST', `/api/service-orders/${id}/schedule`, {
      ...body, idempotencyKey: fixture.key('agendar-alheia'),
    })));
    expect(responses.map((response) => response.statusCode)).toEqual([404, 404]);
    expect(new Set(responses.map((response) => JSON.parse(response.body).error.message)).size).toBe(1);
  });

  it('OS alheia ("só os seus"), de outra empresa e inexistente → o MESMO 404', async () => {
    const fixture = await buildFixture();
    const others = await fixture.open('tecnico-2');
    const foreign = await fixture.open(null, [], OTHER_COMPANY);
    const bodies = { labor: { serviceProductId: fixture.service, idempotencyKey: fixture.key('alheia') } };
    const responses = await Promise.all([others.id, foreign.id, UNKNOWN].map((id) => fixture.send('tecnico-1', 'POST', `/api/service-orders/${id}/labor/start`, bodies.labor)));
    expect(responses.map((response) => response.statusCode)).toEqual([404, 404, 404]);
    expect(new Set(responses.map((response) => JSON.parse(response.body).error.message)).size).toBe(1);
    expect((await fixture.send('tecnico-1', 'GET', `/api/service-orders/${others.id}/parts`)).statusCode).toBe(404);
  });

  it('peças pelo HTTP: a transição da E1 reserva e conclui; o valor só vai para quem vê custo (técnico vê só a quantidade)', async () => {
    const fixture = await buildFixture();
    await fixture.env.module.orders.updateSettings(serviceOrderContext(SCOPE, 'dono-1'), { acceptanceRequired: false });
    const order = await fixture.open('tecnico-1', [{ kind: 'peca', productId: fixture.product, description: 'Peça SINTETICO', qtyMilli: 2000, unitPriceCents: 3000, locationId: fixture.location }]);
    expect((await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/transition`, { to: 'em_execucao' })).statusCode).toBe(200);
    const reserved = data(await fixture.send('tecnico-1', 'GET', `/api/service-orders/${order.id}/parts`));
    expect(reserved.parts.reservations).toEqual([expect.objectContaining({ itemId: order.items[0]!.id, qtyMilli: 2000 })]);
    for (const to of ['aguardando_aceite', 'concluida']) expect((await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/transition`, { to })).statusCode).toBe(200);
    const technician = data(await fixture.send('tecnico-1', 'GET', `/api/service-orders/${order.id}/parts`)).parts.movements;
    expect(technician).toEqual([expect.objectContaining({ kind: 'consumo', qtyMilli: 2000 })]);
    expect(technician[0]).not.toHaveProperty('valueCents');
    expect(data(await fixture.send('dono-1', 'GET', `/api/service-orders/${order.id}/parts`)).parts.movements[0]).toMatchObject({ valueCents: 2000 });
    const returned = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/parts/returns`, {
      itemId: order.items[0]!.id, qtyMilli: 500, reason: 'Sobrou SINTETICO', idempotencyKey: fixture.key('devolve'),
    });
    expect(returned.statusCode).toBe(201);
    expect(data(returned).movement).not.toHaveProperty('valueCents');
  });

  it('mão de obra pelo HTTP: 95 min = 19000; cancelar o lançado sem aprovar → 403; o financeiro (aprovar, sem editar) não chega à rota', async () => {
    const fixture = await buildFixture();
    const order = await fixture.open('tecnico-1');
    await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/transition`, { to: 'em_execucao' });
    const posted = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/labor/manual`, {
      serviceProductId: fixture.service, startedAt: '2026-12-14T08:00:00-03:00', endedAt: '2026-12-14T09:35:00-03:00', idempotencyKey: fixture.key('manual'),
    });
    expect(posted.statusCode).toBe(201);
    expect(data(posted).entry).toMatchObject({ minutes: 95, totalCents: 19_000, status: 'lancado' });
    const entryId = data(posted).entry.id as string;
    const denied = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/labor/${entryId}/cancel`, { reason: 'Errado SINTETICO' });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toBe('SERVICE_ORDER_LABOR_APPROVAL_REQUIRED');
    expect((await fixture.send('financeiro-1', 'POST', `/api/service-orders/${order.id}/labor/${entryId}/cancel`, { reason: 'Errado SINTETICO' })).statusCode).toBe(403);
    const cancelled = await fixture.send('dono-1', 'POST', `/api/service-orders/${order.id}/labor/${entryId}/cancel`, { reason: 'Errado SINTETICO' });
    expect(cancelled.statusCode).toBe(200);
    expect(data(cancelled).entry).toMatchObject({ status: 'cancelado', approvedBy: 'dono-1' });
    expect(data(await fixture.send('tecnico-1', 'GET', `/api/service-orders/${order.id}/labor`)).entries).toHaveLength(1);
  });

  it('corpo fora do formato → 400 VALIDATION_ERROR em português', async () => {
    const fixture = await buildFixture();
    const order = await fixture.open('tecnico-1');
    const response = await fixture.send('dono-1', 'POST', `/api/service-orders/${order.id}/labor/manual`, { serviceProductId: 'x' });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringMatching(/Pedido fora do formato/u) });
  });

  it('o plugin não usa as never nem catch vazio (F-01)', () => {
    const source = readFileSync(new URL('../api/src/plugins/service-orders-execution.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/as never|catch\s*\{\s*(\/\/[^\n]*)?\s*\}/u);
  });
});
