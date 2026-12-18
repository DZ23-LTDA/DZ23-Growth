import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { ServiceOrderError, laborMinutes, laborTotalCents } from '../api/src/service-orders/index.js';
import { createExecucaoMemoria } from './helpers/service-order-execucao-memoria.js';

import type { ExecucaoMemoria } from './helpers/service-order-execucao-memoria.js';

/*
 * F5-E3 (REQ-F5-087): apontamento de mão de obra — cronômetro com o relógio do servidor ou lançamento manual; total =
 * minutos × valor hora ÷ 60 (NBR 5891) em centavos; valor hora pela tabela de preço; o total vira item `mao_de_obra` da OS
 * (gerado: não se edita à mão; cancelar o já lançado exige aprovar); sem sobreposição do mesmo técnico; OS fechada não aceita.
 * Conta à mão: 95 min a R$ 120,00/h = 95 × 12000 / 60 = 19000.
 */
const scope = { tenantId: 'inquilino-e3-mo', companyId: 'empresa-e3-mo' };
const customer = randomUUID();
const service = randomUUID();
let env: ExecucaoMemoria;
let seq = 0;
const key = (label: string) => `chave-e3-mao-de-obra-${label}-${String(++seq).padStart(4, '0')}`;
const MINUTE = 60_000;

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; status?: number }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ServiceOrderError) return { code: error.code, status: error.statusCode };
    throw error;
  }
  return { code: 'NO_ERROR' };
}

async function runningOrder(customerId = customer) {
  const { order } = await env.module.orders.open(env.ctx(), { customerPartyId: customerId, technicianMemberId: 'tecnico-1', reportedIssue: 'Revisão SINTETICO',
    items: [{ kind: 'servico', description: 'Diagnóstico SINTETICO', qtyMilli: 1000, unitPriceCents: 5000 }] }, key('abrir'));
  return (await env.module.orders.transition(env.ctx(), order.id, 'em_execucao')).order;
}

describe('F5-E3: conta da mão de obra (inteiros, NBR 5891)', () => {
  it('apontamento de 95 min a R$ 120,00/h = 19000', () => {
    expect(laborTotalCents(95, 12_000)).toBe(19_000);
  });

  it('minutos e total arredondam pela NBR 5891 (empate → par), sem float', () => {
    expect(laborMinutes(0, 90_000)).toBe(2); // 1,5 min → 2 (par)
    expect(laborMinutes(0, 150_000)).toBe(2); // 2,5 min → 2 (par)
    expect(laborMinutes(0, 89_999)).toBe(1);
    expect(laborTotalCents(1, 30)).toBe(0); // 0,5 → 0 (par)
    expect(laborTotalCents(1, 90)).toBe(2); // 1,5 → 2 (par)
    expect(laborTotalCents(7, 9_999)).toBe(1_167); // 69993 / 60 = 1166,55 → 1167
    expect(() => laborTotalCents(1, -1)).toThrow(RangeError);
  });
});

describe('F5-E3: apontamento de mão de obra na OS', () => {
  beforeEach(() => {
    env = createExecucaoMemoria(scope);
    env.addCustomer(customer);
    env.repository.services.set(service, { name: 'Hora técnica SINTETICO', salePriceCents: 12_000 });
    // O serviço é do catálogo da empresa (a edição da OS confere o produto de cada item).
    env.backend.repository.addProduct(scope, service);
  });

  it('cronômetro: 95 min pelo relógio do servidor = 19000, item mao_de_obra gerado e somado ao total da OS', async () => {
    const order = await runningOrder();
    const started = await env.execution.labor.start(env.ctx('tecnico-1'), order.id, { serviceProductId: service, idempotencyKey: key('liga') });
    expect(started.entry).toMatchObject({ status: 'em_andamento', technicianMemberId: 'tecnico-1', hourlyRateCents: 12_000, startedAt: '2026-12-14T13:00:00.000Z' });
    env.clock.at = new Date(env.clock.at.getTime() + 95 * MINUTE);
    const stopped = await env.execution.labor.stop(env.ctx('tecnico-1'), order.id, started.entry.id);
    expect(stopped.entry).toMatchObject({ status: 'lancado', minutes: 95, totalCents: 19_000, endedAt: '2026-12-14T14:35:00.000Z' });
    const detail = await env.module.orders.get(env.ctx(), order.id);
    const item = detail.items.find((candidate) => candidate.id === stopped.entry.itemId);
    expect(item).toMatchObject({ kind: 'mao_de_obra', productId: service, qtyMilli: 1000, unitPriceCents: 19_000, totalCents: 19_000 });
    expect(detail.totalCents).toBe(5000 + 19_000);
    expect(env.audits.map((audit) => audit.event.action)).toEqual(expect.arrayContaining(['service_orders.labor_started', 'service_orders.labor_posted']));
  });

  it('lançamento manual: 95 min = 19000; mesma chave e mesmo corpo → o mesmo apontamento (replayed); outro corpo → 409', async () => {
    const order = await runningOrder();
    const body = { serviceProductId: service, startedAt: '2026-12-14T08:00:00-03:00', endedAt: '2026-12-14T09:35:00-03:00', idempotencyKey: key('manual') };
    const first = await env.execution.labor.manual(env.ctx('tecnico-1'), order.id, body);
    expect(first.entry).toMatchObject({ source: 'manual', status: 'lancado', minutes: 95, totalCents: 19_000 });
    const again = await env.execution.labor.manual(env.ctx('tecnico-1'), order.id, body);
    expect(again).toMatchObject({ replayed: true, entry: { id: first.entry.id } });
    expect((await errorOf(env.execution.labor.manual(env.ctx('tecnico-1'), order.id, { ...body, endedAt: '2026-12-14T09:40:00-03:00' }))).code).toBe('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
    expect((await env.module.orders.get(env.ctx(), order.id)).items.filter((item) => item.kind === 'mao_de_obra')).toHaveLength(1);
  });

  it('valor hora pela tabela de preço do cliente (lista de serviços) e, sem ela, pelo preço do serviço no catálogo', async () => {
    const vip = randomUUID();
    env.addCustomer(vip);
    env.repository.partyLists.set(vip, { id: randomUUID(), name: 'Tabela VIP SINTETICO', kind: 'fixa', appliesTo: 'servicos', active: true, items: [{ itemId: service, priceCents: 9_000 }] });
    const order = await runningOrder(vip);
    const entry = (await env.execution.labor.manual(env.ctx(), order.id, {
      serviceProductId: service, startedAt: '2026-12-14T10:00:00Z', endedAt: '2026-12-14T11:00:00Z', idempotencyKey: key('vip'),
    })).entry;
    expect(entry).toMatchObject({ hourlyRateCents: 9_000, totalCents: 9_000 });
    const plain = await runningOrder();
    expect((await env.execution.labor.manual(env.ctx(), plain.id, {
      serviceProductId: service, startedAt: '2026-12-14T11:00:00Z', endedAt: '2026-12-14T12:00:00Z', idempotencyKey: key('catalogo'),
    })).entry.hourlyRateCents).toBe(12_000);
    expect((await errorOf(env.execution.labor.start(env.ctx(), plain.id, { serviceProductId: randomUUID(), idempotencyKey: key('sem-servico') }))).code).toBe('SERVICE_ORDER_LABOR_SERVICE_INVALID');
  });

  it('dois apontamentos abertos do mesmo técnico na mesma OS → 409; e o período que se sobrepõe noutra OS também', async () => {
    const order = await runningOrder();
    await env.execution.labor.start(env.ctx(), order.id, { technicianMemberId: 'tecnico-1', serviceProductId: service, idempotencyKey: key('a') });
    expect(await errorOf(env.execution.labor.start(env.ctx(), order.id, { technicianMemberId: 'tecnico-1', serviceProductId: service, idempotencyKey: key('b') })))
      .toMatchObject({ code: 'SERVICE_ORDER_LABOR_OVERLAP', status: 409 });
    const other = await runningOrder();
    expect((await errorOf(env.execution.labor.manual(env.ctx(), other.id, {
      technicianMemberId: 'tecnico-1', serviceProductId: service, startedAt: '2026-12-14T13:30:00Z', endedAt: '2026-12-14T13:30:00Z', idempotencyKey: key('c'),
    }))).code).toBe('SERVICE_ORDER_LABOR_INVALID');
    env.clock.at = new Date(env.clock.at.getTime() + 60 * MINUTE);
    expect((await errorOf(env.execution.labor.manual(env.ctx(), other.id, {
      technicianMemberId: 'tecnico-1', serviceProductId: service, startedAt: '2026-12-14T13:30:00Z', endedAt: '2026-12-14T13:45:00Z', idempotencyKey: key('d'),
    }))).code).toBe('SERVICE_ORDER_LABOR_OVERLAP');
    // Outro técnico no mesmo horário passa.
    expect((await env.execution.labor.manual(env.ctx(), other.id, {
      technicianMemberId: 'tecnico-2', serviceProductId: service, startedAt: '2026-12-14T13:30:00Z', endedAt: '2026-12-14T13:45:00Z', idempotencyKey: key('e'),
    })).entry.totalCents).toBe(3_000);
  });

  it('cronômetro correndo impede mandar a OS para o aceite; OS fechada não aceita apontamento', async () => {
    const order = await runningOrder();
    const started = await env.execution.labor.start(env.ctx(), order.id, { serviceProductId: service, idempotencyKey: key('corre') });
    expect((await errorOf(env.module.orders.transition(env.ctx(), order.id, 'aguardando_aceite'))).code).toBe('SERVICE_ORDER_LABOR_RUNNING');
    env.clock.at = new Date(env.clock.at.getTime() + 30 * MINUTE);
    await env.execution.labor.stop(env.ctx(), order.id, started.entry.id);
    await env.module.orders.transition(env.ctx(), order.id, 'aguardando_aceite');
    expect((await errorOf(env.execution.labor.start(env.ctx(), order.id, { serviceProductId: service, idempotencyKey: key('fechada') }))).code).toBe('SERVICE_ORDER_LABOR_NOT_IN_EXECUTION');
    expect((await errorOf(env.execution.labor.manual(env.ctx(), order.id, {
      serviceProductId: service, startedAt: '2026-12-14T10:00:00Z', endedAt: '2026-12-14T10:30:00Z', idempotencyKey: key('fechada-manual'),
    }))).code).toBe('SERVICE_ORDER_LABOR_NOT_IN_EXECUTION');
  });

  it('o item gerado não se edita à mão; cancelar o lançado exige aprovar e tira o item e o valor da OS', async () => {
    const order = await runningOrder();
    const entry = (await env.execution.labor.manual(env.ctx(), order.id, {
      serviceProductId: service, startedAt: '2026-12-14T10:00:00Z', endedAt: '2026-12-14T11:35:00Z', idempotencyKey: key('gerado'),
    })).entry;
    const detail = await env.module.orders.get(env.ctx(), order.id);
    const edited = detail.items.map((item) => ({ id: item.id, kind: item.kind, productId: item.productId, description: item.description, qtyMilli: item.qtyMilli,
      unitPriceCents: item.id === entry.itemId ? 1 : item.unitPriceCents, discountCents: item.discountCents, locationId: item.locationId }));
    expect((await errorOf(env.module.orders.update(env.ctx(), order.id, { items: edited }, detail.version))).code).toBe('SERVICE_ORDER_LABOR_ITEM_LOCKED');
    const removed = detail.items.filter((item) => item.id !== entry.itemId).map(({ totalCents: _total, ...item }) => item);
    expect((await errorOf(env.module.orders.update(env.ctx(), order.id, { items: removed }, detail.version))).code).toBe('SERVICE_ORDER_LABOR_ITEM_LOCKED');
    expect(await errorOf(env.execution.labor.cancel(env.ctx(), order.id, entry.id, { reason: 'Lançado errado SINTETICO' }, false)))
      .toMatchObject({ code: 'SERVICE_ORDER_LABOR_APPROVAL_REQUIRED', status: 403 });
    const cancelled = await env.execution.labor.cancel(env.ctx(), order.id, entry.id, { reason: 'Lançado errado SINTETICO' }, true);
    expect(cancelled.entry).toMatchObject({ status: 'cancelado', itemId: null, approvedBy: 'dono-1' });
    const after = await env.module.orders.get(env.ctx(), order.id);
    expect(after.items.some((item) => item.id === entry.itemId)).toBe(false);
    expect(after.totalCents).toBe(5000);
  });

  it('parar o cronômetro funciona mesmo com o serviço desativado depois do início (E-04)', async () => {
    const order = await runningOrder();
    const started = await env.execution.labor.start(env.ctx('tecnico-1'), order.id, { serviceProductId: service, idempotencyKey: key('desativa') });
    // O administrador desativa o serviço no catálogo com o cronômetro correndo (a leitura do valor hora passa a devolver null).
    env.repository.services.delete(service);
    env.clock.at = new Date(env.clock.at.getTime() + 120 * MINUTE);
    const stopped = await env.execution.labor.stop(env.ctx('tecnico-1'), order.id, started.entry.id);
    expect(stopped.entry).toMatchObject({ status: 'lancado', minutes: 120, hourlyRateCents: 12_000, totalCents: laborTotalCents(120, 12_000) });
    const item = (await env.module.orders.get(env.ctx(), order.id)).items.find((candidate) => candidate.id === stopped.entry.itemId);
    expect(item).toMatchObject({ kind: 'mao_de_obra', totalCents: 24_000 });
    expect(item?.description).toContain('120 min');
  });

  it('cancelar o apontamento já lançado registra o evento "atualizada" na linha do tempo da OS (E-11)', async () => {
    const order = await runningOrder();
    const entry = (await env.execution.labor.manual(env.ctx(), order.id, {
      serviceProductId: service, startedAt: '2026-12-14T10:00:00Z', endedAt: '2026-12-14T11:00:00Z', idempotencyKey: key('evento'),
    })).entry;
    env.clock.at = new Date(env.clock.at.getTime() + 7 * MINUTE);
    const cancelledAt = env.clock.now().toISOString();
    const before = (await env.module.orders.events(env.ctx(), order.id)).length;
    await env.execution.labor.cancel(env.ctx(), order.id, entry.id, { reason: 'Lançado errado SINTETICO' }, true);
    const events = await env.module.orders.events(env.ctx(), order.id);
    expect(events).toHaveLength(before + 1);
    expect(events.at(-1)).toMatchObject({ kind: 'atualizada', actorId: 'dono-1', occurredAt: cancelledAt });
  });

  it('"só os seus": o técnico aponta só a própria mão de obra; apontamento de outra OS → 404', async () => {
    const order = await runningOrder();
    expect((await errorOf(env.execution.labor.start(env.ctx('tecnico-1', { ownOnly: true }), order.id, { technicianMemberId: 'tecnico-2', serviceProductId: service, idempotencyKey: key('alheio') }))).code)
      .toBe('ACCESS_OWN_ONLY');
    const mine = await env.execution.labor.start(env.ctx('tecnico-1', { ownOnly: true }), order.id, { serviceProductId: service, idempotencyKey: key('meu') });
    const other = await runningOrder();
    expect((await errorOf(env.execution.labor.stop(env.ctx(), other.id, mine.entry.id))).code).toBe('SERVICE_ORDER_LABOR_NOT_FOUND');
  });

  it('cancelar a OS encerra o cronômetro correndo sem lançar mão de obra', async () => {
    const order = await runningOrder();
    const started = await env.execution.labor.start(env.ctx(), order.id, { serviceProductId: service, idempotencyKey: key('cancela-os') });
    await env.module.orders.cancel(env.ctx(), order.id, { reason: 'Cliente desistiu SINTETICO' });
    expect((await env.execution.labor.list(env.ctx(), order.id)).find((entry) => entry.id === started.entry.id)).toMatchObject({ status: 'cancelado', itemId: null });
  });
});
