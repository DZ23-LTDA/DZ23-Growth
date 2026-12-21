import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import { inMemoryProductionBackend } from '../api/src/inventory/production/index.js';
import { InMemoryInventoryHoldRepository, inMemoryHoldBackend } from '../api/src/inventory/reservations/index.js';
import { inMemoryTransferBackend } from '../api/src/inventory/transfers/index.js';
import { blindScopeSourceOf } from '../api/src/plugins/inventory-blind-count.js';
import { inMemoryInventoryV2Backend } from '../api/src/plugins/inventory-v2.js';
import { registerServiceOrderExecutionRoutes } from '../api/src/plugins/service-orders-execution.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, accessTestToken, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { createExecucaoMemoria } from './helpers/service-order-execucao-memoria.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * FIX-O14B (REVISAO-INDEPENDENTE-3):
 *   R3-B-03 (Ruling R-O14B-01) — durante a contagem cega ativa de um produto num depósito, quem NÃO aprova inventário não
 *     reserva, não bloqueia, não lança movimento manual, não conclui transferência nem produção que mexa nele ali: 409
 *     INVENTORY_COUNT_IN_PROGRESS, ANTES de tentar (sem o "coube/não coube" das reservas sucessivas e sem o rateio FEFO por
 *     lote na resposta). Quem aprova (e o dono) escreve normalmente; outro produto e outro depósito seguem iguais.
 *   R3-B-02 — o 409 da peça da OS (reserva na execução) não traz o disponível para quem não aprova inventário: mesmo código e
 *     mensagem genérica da FIX-O13B. Quem aprova continua lendo o número. A OS continua funcionando (só o número some).
 * Dados SINTETICOS.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const P = '10000000-0000-4000-8000-000000014b01'; // em contagem cega no PRINCIPAL
const Q = '10000000-0000-4000-8000-000000014b02'; // fora da contagem
const BOLO = '10000000-0000-4000-8000-000000014b03';
const MAIN = '20000000-0000-4000-8000-000000014b01';
const BACK = '20000000-0000-4000-8000-000000014b02';
const NOWHERE = '20000000-0000-4000-8000-000000014b99';
const KEY = (label: string) => `chave-o14b-${label}-0123456789`;
type Blind = Array<{ locationId: string; productIds: string[] | null }>;
type ErrorBody = { error: { code: string; message: string; details?: Record<string, unknown> } };

const grant = (actions: Array<'view' | 'create' | 'edit' | 'delete' | 'approve'>): EffectiveAccess => ({
  profileId: 'test:estoque', profileName: 'Estoque', isOwner: false, grants: [{ resource: 'inventory', actions, ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER: EffectiveAccess = { profileId: 'test:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildInventory(blind: Blind, options: { withoutPort?: boolean } = {}) {
  const memory = new InMemoryStockLedgerRepository({ now: () => '2026-12-20T12:00:00.000Z' });
  const holdsMemory = new InMemoryInventoryHoldRepository();
  for (const repository of [memory, holdsMemory]) {
    for (const [productId, name] of [[P, 'Leite'], [Q, 'Queijo'], [BOLO, 'Bolo']] as const) repository.seedProduct(scope, { productId, name: `${name} SINTETICO` });
    repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    repository.seedLocation(scope, { id: BACK, code: 'FUNDOS' });
  }
  holdsMemory.seedOnHand(scope, { locationId: MAIN, productId: P, lotId: null }, 37_000);
  holdsMemory.seedOnHand(scope, { locationId: MAIN, productId: Q, lotId: null }, 5_000);
  const v2 = inMemoryInventoryV2Backend(memory);
  const transfers = inMemoryTransferBackend(memory);
  const production = inMemoryProductionBackend(memory, () => '2026-12-20');
  const holds = inMemoryHoldBackend(holdsMemory);
  await transfers.transaction(scope, (tx) => transfers.ledger.post(tx, scope, 'semeio', [[P, 37_000], [Q, 5_000]].map(([productId, qtyMilli]) => ({
    kind: 'purchase_receipt' as const, productId: productId as string, locationId: MAIN, lotId: null, qtyMilli: qtyMilli as number, valueCents: 37_000,
    origin: { kind: 'teste', id: `o14b-${productId as string}` }, effectKey: `o14b:semeio:${productId as string}`, reason: 'Compra SINTETICO',
  }))));
  const blindCounts = async () => blind;
  for (const backend of [v2, transfers, production, holds]) {
    if (options.withoutPort) Reflect.deleteProperty(backend, 'blindCounts');
    else Object.assign(backend, { blindCounts });
  }
  const audit: AuditSink = { record: async () => undefined };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    inventoryV2: { backend: v2, audit }, inventoryTransfers: { backend: transfers, audit }, inventoryProduction: { backend: production, audit },
    inventoryReservations: { backend: holds, audit },
  });
  await context.app.ready();
  // Quem conta: ver, criar, editar e excluir, sem aprovar (o Estoquista pronto). Quem aprova inventário e o dono escrevem.
  const accessOf: Partial<Record<string, EffectiveAccess>> = {
    'atendente-1': grant(['view', 'create', 'edit', 'delete']), 'admin-1': grant(['view', 'create', 'edit', 'delete', 'approve']), 'dono-1': OWNER,
  };
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => accessOf[request.actor?.id ?? ''] ?? grant([]));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { send };
}

/** O 409 da escrita recusada: código próprio, mensagem pt-BR e nenhum número do saldo (37 un. de P no PRINCIPAL). */
function expectCountInProgress(response: { statusCode: number; body: string }, productIds: string[] = [P], locationId = MAIN) {
  expect(response.statusCode, response.body).toBe(409);
  const body = JSON.parse(response.body) as ErrorBody;
  expect(body.error.code).toBe('INVENTORY_COUNT_IN_PROGRESS');
  expect(body.error.message).toMatch(/contagem cega/u);
  expect(body.error.message).toMatch(/quem aprova o inventário/u);
  expect(body.error.details).toEqual({ locationId, productIds, blindCount: true });
  expect(JSON.stringify(body.error)).not.toMatch(/37000|37,0|37\.0|availableQtyMilli/u);
}

const movement = (kind: 'output' | 'entry', productId: string, qtyMilli: number, label: string, locationId = MAIN) => ({
  idempotencyKey: KEY(label), kind, productId, locationId, qtyMilli, reason: 'Movimento SINTETICO', ...(kind === 'entry' ? { valueCents: 1_000 } : {}),
});
const reserve = (productId: string, qtyMilli: number, label: string, locationId = MAIN) => ({ idempotencyKey: KEY(label), productId, locationId, qtyMilli, reason: 'Separado SINTETICO' });

describe('FIX-O14B (R3-B-03, Ruling R-O14B-01): escrita manual recusada durante a contagem cega para quem não aprova', () => {
  it('reserva manual: quem conta recebe 409 INVENTORY_COUNT_IN_PROGRESS em qualquer quantidade (sem busca pelo saldo); outro produto reserva; quem aprova e o dono reservam', async () => {
    const { send } = await buildInventory([{ locationId: MAIN, productIds: [P] }]);
    // Reservas sucessivas decrescentes não acham mais o disponível: grande e pequena dão a MESMA resposta, e nada é gravado.
    for (const [qty, label] of [[999_999_000, 'grande'], [16_000, 'media'], [1, 'minima']] as const) expectCountInProgress(await send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserve(P, qty, `res-p-${label}`)));
    const listed = await send('admin-1', 'GET', `/api/inventory/v2/reservations?productId=${P}`);
    expect((listed.json() as { data: { total: number } }).data.total).toBe(0);
    expect((await send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserve(Q, 1_000, 'res-q'))).statusCode).toBe(201);
    for (const actor of ['admin-1', 'dono-1'] as const) {
      const done = await send(actor, 'POST', '/api/inventory/v2/reservations', reserve(P, 1_000, `res-p-${actor}`));
      expect(done.statusCode, done.body).toBe(201);
    }
  });

  it('bloqueio: quem conta recebe 409 INVENTORY_COUNT_IN_PROGRESS; quem aprova bloqueia', async () => {
    const { send } = await buildInventory([{ locationId: MAIN, productIds: [P] }]);
    expectCountInProgress(await send('atendente-1', 'POST', '/api/inventory/v2/blocks', reserve(P, 1_000, 'blq-p')));
    expect((await send('atendente-1', 'POST', '/api/inventory/v2/blocks', reserve(Q, 1_000, 'blq-q'))).statusCode).toBe(201);
    expect((await send('admin-1', 'POST', '/api/inventory/v2/blocks', reserve(P, 1_000, 'blq-admin'))).statusCode).toBe(201);
  });

  it('movimento manual (saída e entrada): quem conta recebe 409 antes de gravar; outro produto e outro depósito seguem; quem aprova lança e lê a quantidade do movimento', async () => {
    const { send } = await buildInventory([{ locationId: MAIN, productIds: [P] }]);
    expectCountInProgress(await send('atendente-1', 'POST', '/api/inventory/v2/movements', movement('output', P, 1_000, 'mov-p-saida')));
    expectCountInProgress(await send('atendente-1', 'POST', '/api/inventory/v2/movements', movement('output', P, 999_999_000, 'mov-p-grande')));
    expectCountInProgress(await send('atendente-1', 'POST', '/api/inventory/v2/movements', movement('entry', P, 1_000, 'mov-p-entrada')));
    const other = await send('atendente-1', 'POST', '/api/inventory/v2/movements', movement('output', Q, 1_000, 'mov-q'));
    expect(other.statusCode, other.body).toBe(201);
    expect((other.json() as { data: { movements: Array<Record<string, unknown>> } }).data.movements[0]).toMatchObject({ qtyMilli: 1_000, resultingLocationOnHandMilli: 4_000 });
    expect((await send('atendente-1', 'POST', '/api/inventory/v2/movements', movement('entry', P, 1_000, 'mov-p-fundos', BACK))).statusCode).toBe(201);
    const approver = await send('admin-1', 'POST', '/api/inventory/v2/movements', movement('output', P, 1_000, 'mov-p-admin'));
    expect(approver.statusCode, approver.body).toBe(201);
    expect((approver.json() as { data: { movements: Array<Record<string, unknown>> } }).data.movements[0]).toMatchObject({ productId: P, qtyMilli: 1_000, resultingLocationOnHandMilli: 36_000 });
  });

  it('depósito inexistente continua 404 (o 409 da contagem não diz nada de depósito fora do alcance)', async () => {
    const { send } = await buildInventory([{ locationId: MAIN, productIds: null }]);
    const missing = await send('atendente-1', 'POST', '/api/inventory/v2/movements', movement('output', P, 1_000, 'mov-sem-deposito', NOWHERE));
    expect(missing.statusCode, missing.body).toBe(404);
    const reserved = await send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserve(P, 1_000, 'res-sem-deposito', NOWHERE));
    expect(reserved.statusCode, reserved.body).toBe(404);
  });

  it('transferência: concluir com produto em contagem na origem é recusado a quem conta; o outro produto transfere; quem aprova conclui', async () => {
    const { send } = await buildInventory([{ locationId: MAIN, productIds: [P] }]);
    const createAndPreview = async (actor: AccessTestMember, productId: string, label: string) => {
      const created = await send(actor, 'POST', '/api/inventory/v2/transfers', { idempotencyKey: KEY(`transf-${label}`), fromLocationId: MAIN, toLocationId: BACK, items: [{ productId, qtyMilli: 1_000 }] });
      expect(created.statusCode, created.body).toBe(201);
      const id = (created.json() as { data: { transfer: { id: string } } }).data.transfer.id;
      const hash = ((await send(actor, 'GET', `/api/inventory/v2/transfers/${id}/preview`)).json() as { data: { previewHash: string } }).data.previewHash;
      return send(actor, 'POST', `/api/inventory/v2/transfers/${id}/complete`, { idempotencyKey: KEY(`transf-${label}-ok`), previewHash: hash });
    };
    expectCountInProgress(await createAndPreview('atendente-1', P, 'p'));
    expect((await createAndPreview('atendente-1', Q, 'q')).statusCode).toBe(201);
    expect((await createAndPreview('admin-1', P, 'admin')).statusCode).toBe(201);
  });

  it('transferência PARA o depósito em contagem também é recusada (mexeria no saldo contado)', async () => {
    const { send } = await buildInventory([{ locationId: BACK, productIds: [Q] }]);
    const created = await send('atendente-1', 'POST', '/api/inventory/v2/transfers', { idempotencyKey: KEY('transf-destino'), fromLocationId: MAIN, toLocationId: BACK, items: [{ productId: Q, qtyMilli: 1_000 }] });
    const id = (created.json() as { data: { transfer: { id: string } } }).data.transfer.id;
    const hash = ((await send('atendente-1', 'GET', `/api/inventory/v2/transfers/${id}/preview`)).json() as { data: { previewHash: string } }).data.previewHash;
    expectCountInProgress(await send('atendente-1', 'POST', `/api/inventory/v2/transfers/${id}/complete`, { idempotencyKey: KEY('transf-destino-ok'), previewHash: hash }), [Q], BACK);
  });

  it('produção: componente em contagem no depósito da ordem → 409 a quem conta (sem o rateio por lote); quem aprova produz', async () => {
    const { send } = await buildInventory([{ locationId: MAIN, productIds: [P] }]);
    const bom = await send('admin-1', 'POST', '/api/inventory/v2/boms', { idempotencyKey: KEY('ficha'), productId: BOLO, validFrom: '2026-12-20', items: [{ productId: P, quantity: '0.5' }, { productId: Q, quantity: '1' }] });
    expect(bom.statusCode, bom.body).toBe(201);
    const produce = async (actor: AccessTestMember, label: string) => {
      const order = await send(actor, 'POST', '/api/inventory/v2/production-orders', { idempotencyKey: KEY(`ordem-${label}`), productId: BOLO, locationId: MAIN, qtyMilli: 1_000 });
      expect(order.statusCode, order.body).toBe(201);
      const orderId = (order.json() as { data: { order: { id: string } } }).data.order.id;
      const hash = ((await send(actor, 'GET', `/api/inventory/v2/production-orders/${orderId}/preview`)).json() as { data: { previewHash: string } }).data.previewHash;
      return send(actor, 'POST', `/api/inventory/v2/production-orders/${orderId}/complete`, { idempotencyKey: KEY(`ordem-${label}-ok`), previewHash: hash, extraCostCents: 0 });
    };
    expectCountInProgress(await produce('atendente-1', 'atendente'));
    const done = await produce('admin-1', 'admin');
    expect(done.statusCode, done.body).toBe(201);
  });

  it('sem contagem nada muda para quem conta (reserva, movimento e o 409 de falta com o disponível)', async () => {
    const { send } = await buildInventory([]);
    expect((await send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserve(P, 1_000, 'res-livre'))).statusCode).toBe(201);
    const short = await send('atendente-1', 'POST', '/api/inventory/v2/movements', movement('output', P, 999_999_000, 'mov-livre-grande'));
    expect(short.statusCode).toBe(409);
    expect((short.json() as ErrorBody).error).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 37_000 } });
    expect((await send('atendente-1', 'POST', '/api/inventory/v2/movements', movement('output', P, 1_000, 'mov-livre'))).statusCode).toBe(201);
  });

  it('falha fechada: backend sem a porta das contagens cegas recusa a escrita de quem não aprova; quem aprova escreve', async () => {
    const { send } = await buildInventory([], { withoutPort: true });
    expectCountInProgress(await send('atendente-1', 'POST', '/api/inventory/v2/movements', movement('output', Q, 1_000, 'mov-sem-porta')), [Q]);
    expectCountInProgress(await send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserve(Q, 1_000, 'res-sem-porta')), [Q]);
    expect((await send('admin-1', 'POST', '/api/inventory/v2/movements', movement('output', Q, 1_000, 'mov-sem-porta-admin'))).statusCode).toBe(201);
  });
});

/* ------------------------------------------------------------------------------------------------
 * R3-B-02: a peça da OS durante a contagem cega
 * ---------------------------------------------------------------------------------------------- */

const MEMBERS = {
  'dono-1': { role: 'company_owner', preset: 'dono' },
  'admin-1': { role: 'manager', preset: 'administrador' },
  'tecnico-1': { role: 'operator', preset: 'tecnico' },
} as const satisfies Record<string, { role: string; preset: PresetProfileKey }>;
type Member = keyof typeof MEMBERS;
const MEMBER_IDS = Object.keys(MEMBERS) as Member[];
const CUSTOMER = '11111111-1111-4111-8111-111111111111';

function preset(member: Member): EffectiveAccess {
  const profile = PRESET_PROFILES[MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((item) => ({ resource: item.resource, actions: [...item.actions], ownOnly: item.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

async function buildServiceOrders(blind: Blind | 'sem-porta') {
  const env = createExecucaoMemoria(scope);
  env.addCustomer(CUSTOMER);
  for (const member of MEMBER_IDS) {
    env.backend.repository.addMember(scope, member);
    env.appointmentsRepository.addMember(scope, member);
  }
  const location = randomUUID();
  env.addLocation({ id: location, code: 'PRINCIPAL', isDefaultForSales: true });
  const product = randomUUID();
  env.addProduct({ productId: product, name: 'Peça SINTETICO' });
  await env.seedStock({ productId: product, locationId: location, qtyMilli: 10_000, valueCents: 10_000 });
  const counts = blind === 'sem-porta' ? undefined : blind.map((count) => ({ locationId: count.locationId === MAIN ? location : count.locationId, productIds: count.productIds === null ? null : [product] }));
  const blindScope = counts === undefined ? undefined
    : blindScopeSourceOf<undefined>({ transaction: (_scope, work) => work(undefined), allLocationIds: async () => [location], blindCounts: async () => counts });
  const audit: AuditSink = { record: async () => undefined };
  const context = await buildTestApp({}, {
    usersFallbackData: {
      users: MEMBER_IDS.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' })),
    },
    membershipFallbackData: {
      tenantMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, role: 'operator', status: 'active' as const })),
      companyMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, role: MEMBERS[id].role, status: 'active' as const })),
    },
    serviceOrders: { backend: env.backend, storage: new MemoryServiceOrderStorage(), clock: env.clock, audit, ...(blindScope ? { blindScope } : {}) },
    serviceOrdersExecution: { backend: env.backend, execution: env.deps, clock: env.clock, audit, ...(blindScope ? { blindScope } : {}) },
  } as Parameters<typeof buildTestApp>[1]);
  if (!context.app.hasRoute({ method: 'POST', url: '/api/service-orders/:id/schedule' })) {
    await registerServiceOrderExecutionRoutes(context.app, { backend: env.backend, execution: env.deps, clock: env.clock, audit, ...(blindScope ? { blindScope } : {}) });
  }
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as Member));
  fixtures.push({ close: () => context.close() });
  const send = async (actor: Member, url: string, payload: unknown) => context.app.inject({
    method: 'POST', url, headers: { authorization: `Bearer ${await accessTestToken(actor)}` }, payload: payload as Record<string, unknown>,
  });
  let seq = 0;
  const open = async (qtyMilli: number) => {
    const { order } = await env.module.orders.open(serviceOrderContext(scope, 'dono-1'), {
      customerPartyId: CUSTOMER, technicianMemberId: 'tecnico-1', reportedIssue: 'Defeito SINTETICO',
      items: [{ kind: 'peca', productId: product, description: 'Peça SINTETICO', qtyMilli, unitPriceCents: 3_000, locationId: location }],
    }, `chave-o14b-os-abrir-${String(++seq).padStart(4, '0')}`);
    env.linkOrder(order);
    return order;
  };
  return { send, open };
}

describe('FIX-O14B (R3-B-02): a peça da OS durante a contagem cega', () => {
  it('o técnico (sem aprovar inventário) recebe o 409 sem o disponível; quem aprova e o dono leem o número; a OS que cabe segue', async () => {
    const os = await buildServiceOrders([{ locationId: MAIN, productIds: ['peça'] }]);
    const greedy = await os.open(999_000);
    const refused = await os.send('tecnico-1', `/api/service-orders/${greedy.id}/transition`, { to: 'em_execucao' });
    expect(refused.statusCode, refused.body).toBe(409);
    const body = JSON.parse(refused.body) as ErrorBody;
    expect(body.error.code).toBe('INVENTORY_INSUFFICIENT_STOCK');
    expect(body.error.message).toMatch(/contagem cega/u);
    expect(body.error.details?.availableQtyMilli).toBeUndefined();
    expect(body.error.details?.blindCount).toBe(true);
    expect(JSON.stringify(body.error)).not.toMatch(/10000|10,000|10\.000|disponível 10/u);

    for (const actor of ['admin-1', 'dono-1'] as const) {
      const seen = await os.send(actor, `/api/service-orders/${greedy.id}/transition`, { to: 'em_execucao' });
      expect(seen.statusCode, `${actor} ${seen.body}`).toBe(409);
      expect((JSON.parse(seen.body) as ErrorBody).error.details?.availableQtyMilli).toBe(10_000);
    }

    // Ruling R-O10C (OS fora da recusa do R-O14B-01): a peça que cabe reserva normalmente durante a contagem.
    const fits = await os.open(2_000);
    expect((await os.send('tecnico-1', `/api/service-orders/${fits.id}/transition`, { to: 'em_execucao' })).statusCode).toBe(200);
  });

  it('sem contagem o técnico continua lendo o disponível; sem a porta da contagem, quem não aprova recebe o 409 genérico (falha fechada)', async () => {
    const free = await buildServiceOrders([]);
    const order = await free.open(999_000);
    const plain = await free.send('tecnico-1', `/api/service-orders/${order.id}/transition`, { to: 'em_execucao' });
    expect(plain.statusCode).toBe(409);
    expect((JSON.parse(plain.body) as ErrorBody).error.details?.availableQtyMilli).toBe(10_000);

    const closed = await buildServiceOrders('sem-porta');
    const other = await closed.open(999_000);
    const hidden = await closed.send('tecnico-1', `/api/service-orders/${other.id}/transition`, { to: 'em_execucao' });
    expect(hidden.statusCode).toBe(409);
    expect((JSON.parse(hidden.body) as ErrorBody).error.details).toMatchObject({ blindCount: true });
    expect((JSON.parse(hidden.body) as ErrorBody).error.details?.availableQtyMilli).toBeUndefined();
    const owner = await closed.send('dono-1', `/api/service-orders/${other.id}/transition`, { to: 'em_execucao' });
    expect((JSON.parse(owner.body) as ErrorBody).error.details?.availableQtyMilli).toBe(10_000);
  });
});
