import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inventoryHoldsTransfersRouteAccess } from '../api/src/access-control/route-inventory/f5-reservas-transferencias.js';
import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import { InMemoryInventoryHoldRepository, InventoryReservationService, inMemoryHoldBackend } from '../api/src/inventory/reservations/index.js';
import { inMemoryTransferBackend } from '../api/src/inventory/transfers/index.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { InventoryReservationPluginDependencies } from '../api/src/plugins/inventory-reservations.js';
import type { InventoryTransferPluginDependencies } from '../api/src/plugins/inventory-transfers.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F5-B4: rotas de reserva, bloqueio e transferência no app de teste (em memória). Pipeline: sessão → empresa → RBAC →
 * perfil (403 ANTES do corpo) → zod (400) → unidade do usuário (depósito de unidade fora do acesso ou de outra empresa →
 * 404 igual ao inexistente; na transferência, os DOIS depósitos) → serviço com a trilha na mesma transação. Ações (F5-A1):
 * criar = reserva manual e transferência; excluir = libera reserva manual e cancela transferência; editar = bloquear;
 * aprovar = liberar bloqueio. Valor só para quem pode ver custo (R-F5-08). Antes da junção, o teste registra os dois
 * plugins à mão; depois dela, o `buildTestApp` recebe `inventoryReservations` e `inventoryTransfers`. Dados SINTETICOS.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const P = '10000000-0000-4000-8000-0000000000d1';
const MAIN = '20000000-0000-4000-8000-0000000000d1';
const BACK = '20000000-0000-4000-8000-0000000000d2';
const STORE = '20000000-0000-4000-8000-0000000000d3';
const HIDDEN = '20000000-0000-4000-8000-0000000000d4';
const FOREIGN = '20000000-0000-4000-8000-0000000000df';
const UNIT_1 = '11111111-1111-4111-8111-111111111111';
const UNIT_2 = '22222222-2222-4222-8222-222222222222';
const KEY = (label: string) => `chave-b4-rota-${label}-0123456789`;
const ROUTES: ReadonlyArray<readonly [HttpMethod, string]> = [
  ['GET', '/api/inventory/v2/reservations'], ['POST', '/api/inventory/v2/reservations'], ['POST', `/api/inventory/v2/reservations/${P}/release`],
  ['GET', '/api/inventory/v2/blocks'], ['POST', '/api/inventory/v2/blocks'], ['POST', `/api/inventory/v2/blocks/${P}/release`],
  ['GET', '/api/inventory/v2/transfers'], ['GET', `/api/inventory/v2/transfers/${P}`], ['POST', '/api/inventory/v2/transfers'],
  ['GET', `/api/inventory/v2/transfers/${P}/preview`], ['POST', `/api/inventory/v2/transfers/${P}/complete`], ['POST', `/api/inventory/v2/transfers/${P}/cancel`],
];

function preset(key: PresetProfileKey, id: string): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${id}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

type BuildOptions = NonNullable<Parameters<typeof buildTestApp>[1]>;

async function buildFixture(options: { empty?: boolean; as?: Partial<Record<AccessTestMember, PresetProfileKey>>; ownerUnits?: boolean } = {}) {
  const holdsMemory = new InMemoryInventoryHoldRepository();
  const ledgerMemory = new InMemoryStockLedgerRepository();
  for (const repository of [holdsMemory, ledgerMemory]) {
    repository.seedProduct(scope, { productId: P, name: 'Caneta azul' });
    repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    repository.seedLocation(scope, { id: BACK, code: 'FUNDOS' });
    repository.seedLocation(scope, { id: STORE, code: 'UN-LOJA1', businessUnitId: UNIT_1, isDefaultForSales: true });
    repository.seedLocation(scope, { id: HIDDEN, code: 'UN-LOJA2', businessUnitId: UNIT_2, isDefaultForSales: true });
    repository.seedLocation({ tenantId: ACCESS_TEST_TENANT, companyId: 'outra-empresa' }, { id: FOREIGN, code: 'PRINCIPAL' });
  }
  for (const location of [MAIN, STORE, HIDDEN]) holdsMemory.seedOnHand(scope, { locationId: location, productId: P, lotId: null }, 10_000);
  const holds = inMemoryHoldBackend(holdsMemory);
  const transfers = inMemoryTransferBackend(ledgerMemory);
  await transfers.transaction(scope, (tx) => transfers.ledger.post(tx, scope, 'semeio', [MAIN, STORE, HIDDEN].map((locationId) => ({
    kind: 'purchase_receipt' as const, productId: P, locationId, lotId: null, qtyMilli: 10_000, valueCents: 12_000, origin: { kind: 'teste', id: locationId },
    effectKey: `semeio:${locationId}`, reason: 'Compra SINTETICO',
  }))));
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const members = accessTestMemberData();
  const businessUnitMemberships = [
    ...ACCESS_TEST_MEMBER_IDS.map((actorId) => ({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_1, actorId, status: 'ACTIVE' as const })),
    { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_2, actorId: 'dono-1', status: 'ACTIVE' as const },
  ].filter((row) => options.ownerUnits !== false || row.actorId !== 'dono-1'); // FIX-F5-O3 (M5): dono sem vínculo de unidade
  const reservationDeps: InventoryReservationPluginDependencies = { backend: holds, audit };
  const transferDeps: InventoryTransferPluginDependencies = { backend: transfers, audit };
  // Depois da junção, o app de teste recebe as duas opções; antes dela, as rotas são registradas aqui.
  // Junção O3: o app de teste registra as rotas da B4 pelas opções inventoryReservations/inventoryTransfers.
  const buildOptions: BuildOptions = {
    ...members, membershipFallbackData: { ...members.membershipFallbackData, businessUnitMemberships }, inventoryReservations: reservationDeps, inventoryTransfers: transferDeps,
  };
  const context = await buildTestApp({}, buildOptions);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = (request.actor?.id ?? '') as AccessTestMember;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(options.as?.[id] ?? ACCESS_TEST_MEMBERS[id].preset, id);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, holdsMemory, ledgerMemory, events, send };
}

const reserveBody = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: KEY('reserva'), productId: P, locationId: MAIN, qtyMilli: 2_000, reason: 'Separado para cliente SINTETICO', ...overrides,
});
const blockBody = (overrides: Record<string, unknown> = {}) => ({ idempotencyKey: KEY('bloqueio'), productId: P, locationId: MAIN, qtyMilli: 3_000, reason: 'Avaria SINTETICO', ...overrides });
const transferBody = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: KEY('transferencia'), fromLocationId: MAIN, toLocationId: STORE, items: [{ productId: P, qtyMilli: 4_000 }], ...overrides,
});

describe('F5-B4: /api/inventory/v2 reservas, bloqueios e transferências', () => {
  it('o fragmento de acesso cobre as 12 rotas com a ação certa (F5-A1)', () => {
    expect(Object.keys(inventoryHoldsTransfersRouteAccess.routes).sort()).toEqual(ROUTES.map(([method, url]) => `${method} ${url.replace(P, ':id')}`).sort());
    const routes = inventoryHoldsTransfersRouteAccess.routes;
    expect(routes['POST /api/inventory/v2/reservations']).toMatchObject({ checks: [['inventory', 'create']] });
    expect(routes['POST /api/inventory/v2/reservations/:id/release']).toMatchObject({ checks: [['inventory', 'delete']] });
    expect(routes['POST /api/inventory/v2/blocks']).toMatchObject({ checks: [['inventory', 'edit']] });
    expect(routes['POST /api/inventory/v2/blocks/:id/release']).toMatchObject({ checks: [['inventory', 'approve']] });
    expect(routes['POST /api/inventory/v2/transfers/:id/complete']).toMatchObject({ checks: [['inventory', 'create']] });
    expect(routes['POST /api/inventory/v2/transfers/:id/cancel']).toMatchObject({ checks: [['inventory', 'delete']] });
    expect(inventoryHoldsTransfersRouteAccess.routes['GET /api/inventory/v2/transfers']).toMatchObject({ kind: 'profile', probe: 'deny' });
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo (corpo inválido não vira 400) nas 12 rotas', async () => {
    const { send } = await buildFixture({ empty: true });
    for (const [method, url] of ROUTES) {
      const response = await send('admin-1', method, url, method === 'POST' ? { lixo: true } : undefined);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(errorCode(response.body)).toMatch(/^ACCESS_/u);
    }
  });

  it('reserva manual: 201; mesma chave e corpo → 200 repetida; outro corpo → 409; liberar (excluir) → 201 e de novo → 200 sem devolver em dobro', async () => {
    const { send, holdsMemory, events } = await buildFixture();
    expect((await send('leitura-1', 'POST', '/api/inventory/v2/reservations', reserveBody())).statusCode).toBe(403);
    const created = await send('admin-1', 'POST', '/api/inventory/v2/reservations', reserveBody());
    expect(created.statusCode).toBe(201);
    const reservation = created.json().data.reservation;
    expect(reservation).toMatchObject({ status: 'ativa', qtyMilli: 2_000, owner: { kind: 'manual' } });
    expect((await send('admin-1', 'POST', '/api/inventory/v2/reservations', reserveBody({ reason: 'outro texto' }))).json().data).toMatchObject({ replayed: true, reservation: { id: reservation.id } });
    const conflict = await send('admin-1', 'POST', '/api/inventory/v2/reservations', reserveBody({ qtyMilli: 1_000 }));
    expect([conflict.statusCode, errorCode(conflict.body)]).toEqual([409, 'INVENTORY_IDEMPOTENCY_CONFLICT']);
    const short = await send('admin-1', 'POST', '/api/inventory/v2/reservations', reserveBody({ idempotencyKey: KEY('muito'), qtyMilli: 9_000 }));
    expect([short.statusCode, errorCode(short.body)]).toEqual([409, 'INVENTORY_INSUFFICIENT_STOCK']);
    expect(short.json().error.message).toMatch(/^Disponível insuficiente para reservar Caneta azul no depósito PRINCIPAL: disponível 8,000/u);
    const listed = await send('leitura-1', 'GET', '/api/inventory/v2/reservations?status=ativa');
    expect(listed.json().data.items.map((item: { id: string }) => item.id)).toEqual([reservation.id]);
    const released = await send('admin-1', 'POST', `/api/inventory/v2/reservations/${reservation.id}/release`, { reason: 'Cliente desistiu' });
    expect([released.statusCode, released.json().data.reservation.status]).toEqual([201, 'liberada']);
    expect((await send('admin-1', 'POST', `/api/inventory/v2/reservations/${reservation.id}/release`, { reason: 'Cliente desistiu' })).statusCode).toBe(200);
    expect(holdsMemory.balanceRows(scope).find((row) => row.locationId === MAIN)!.reservedMilli).toBe(0);
    // Mesma chave depois de liberada: a mesma reserva (não cria outra).
    expect((await send('admin-1', 'POST', '/api/inventory/v2/reservations', reserveBody())).json().data).toMatchObject({ replayed: true, reservation: { id: reservation.id, status: 'liberada' } });
    expect(events.map((event) => event.action)).toEqual(['inventory.reservation.create', 'inventory.reservation.release']);
  });

  it('reserva de venda não se libera pela rota (409); depósito de unidade fora do acesso e de outra empresa → 404, e some da lista', async () => {
    const { send, holdsMemory } = await buildFixture();
    const service = new InventoryReservationService<unknown>(holdsMemory, { now: () => new Date('2026-12-13T12:00:00Z') });
    const { reservationId } = await holdsMemory.transaction((tx) => service.reserve(tx, scope, 'vendedor-1', {
      owner: { kind: 'venda', id: 'venda-1', lineId: '1' }, productId: P, locationId: HIDDEN, lotId: null, qtyMilli: 1_000, expiresAt: null,
    }));
    const { reservationId: own } = await holdsMemory.transaction((tx) => service.reserve(tx, scope, 'vendedor-1', {
      owner: { kind: 'venda', id: 'venda-2', lineId: '1' }, productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, expiresAt: null,
    }));
    const document = await send('admin-1', 'POST', `/api/inventory/v2/reservations/${own}/release`, { reason: 'Tentativa' });
    expect([document.statusCode, errorCode(document.body)]).toEqual([409, 'INVENTORY_RESERVATION_OWNED_BY_DOCUMENT']);
    const hidden = await send('admin-1', 'POST', `/api/inventory/v2/reservations/${reservationId}/release`, { reason: 'Tentativa' });
    const missing = await send('admin-1', 'POST', '/api/inventory/v2/reservations/99999999-9999-4999-8999-999999999999/release', { reason: 'Tentativa' });
    expect([hidden.statusCode, errorCode(hidden.body)]).toEqual([404, 'INVENTORY_RESERVATION_NOT_FOUND']);
    expect(hidden.json().error.message).toBe(missing.json().error.message);
    for (const locationId of [HIDDEN, FOREIGN]) {
      const response = await send('admin-1', 'POST', '/api/inventory/v2/reservations', reserveBody({ idempotencyKey: KEY(`fora-${locationId}`), locationId }));
      expect([response.statusCode, errorCode(response.body)], locationId).toEqual([404, 'INVENTORY_LOCATION_NOT_FOUND']);
    }
    const adminList = (await send('admin-1', 'GET', '/api/inventory/v2/reservations')).json().data.items.map((item: { id: string }) => item.id);
    const ownerList = (await send('dono-1', 'GET', '/api/inventory/v2/reservations')).json().data.items.map((item: { id: string }) => item.id);
    expect(adminList).toEqual([own]);
    expect([...ownerList].sort()).toEqual([own, reservationId].sort());
  });

  it('bloqueio: editar bloqueia (201, repetição 200); liberar exige estoque: aprovar (estoquista → 403); aprovar libera uma vez', async () => {
    const { send, holdsMemory } = await buildFixture({ as: { 'vendedor-1': 'estoquista' } });
    expect((await send('leitura-1', 'POST', '/api/inventory/v2/blocks', blockBody())).statusCode).toBe(403);
    const created = await send('vendedor-1', 'POST', '/api/inventory/v2/blocks', blockBody());
    expect(created.statusCode).toBe(201);
    const block = created.json().data.block;
    expect((await send('vendedor-1', 'POST', '/api/inventory/v2/blocks', blockBody())).statusCode).toBe(200);
    expect(holdsMemory.balanceRows(scope).find((row) => row.locationId === MAIN)!.blockedMilli).toBe(3_000);
    const denied = await send('vendedor-1', 'POST', `/api/inventory/v2/blocks/${block.id}/release`, { idempotencyKey: KEY('libera'), reason: 'Conferido' });
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    const released = await send('admin-1', 'POST', `/api/inventory/v2/blocks/${block.id}/release`, { idempotencyKey: KEY('libera'), reason: 'Conferido' });
    expect([released.statusCode, released.json().data.block.release.reason]).toEqual([201, 'Conferido']);
    expect((await send('admin-1', 'POST', `/api/inventory/v2/blocks/${block.id}/release`, { idempotencyKey: KEY('libera'), reason: 'Conferido' })).statusCode).toBe(200);
    const again = await send('admin-1', 'POST', `/api/inventory/v2/blocks/${block.id}/release`, { idempotencyKey: KEY('outra'), reason: 'De novo' });
    expect([again.statusCode, errorCode(again.body)]).toEqual([409, 'INVENTORY_BLOCK_ALREADY_RELEASED']);
    expect(holdsMemory.balanceRows(scope).find((row) => row.locationId === MAIN)!.blockedMilli).toBe(0);
    const listed = (await send('leitura-1', 'GET', '/api/inventory/v2/blocks?open=false')).json().data.items;
    expect(listed).toHaveLength(1);
    expect((await send('leitura-1', 'GET', '/api/inventory/v2/blocks?open=true')).json().data.items).toHaveLength(0);
    expect((await send('admin-1', 'POST', '/api/inventory/v2/blocks', { ...blockBody(), extra: 1 })).statusCode).toBe(400);
  });

  it('transferência: rascunho 201 (repetição 200), prévia com valor ESTIMADO fora do hash, conclusão 201 (repetição 200) com saída e entrada; prévia velha → 409', async () => {
    const { send, ledgerMemory, events } = await buildFixture();
    const created = await send('admin-1', 'POST', '/api/inventory/v2/transfers', transferBody());
    expect(created.statusCode).toBe(201);
    const transfer = created.json().data.transfer;
    expect((await send('admin-1', 'POST', '/api/inventory/v2/transfers', transferBody({ reason: 'outro texto' }))).statusCode).toBe(200);
    const preview = (await send('admin-1', 'GET', `/api/inventory/v2/transfers/${transfer.id}/preview`)).json().data;
    expect(preview).toMatchObject({ estimated: true, estimatedValueCents: 4_800, costVisible: true, lines: [{ qtyMilli: 4_000, availableQtyMilli: 10_000, sufficient: true }] });
    const stale = await send('admin-1', 'POST', `/api/inventory/v2/transfers/${transfer.id}/complete`, { idempotencyKey: KEY('conclui'), previewHash: '0'.repeat(64) });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'INVENTORY_PREVIEW_STALE']);
    const done = await send('admin-1', 'POST', `/api/inventory/v2/transfers/${transfer.id}/complete`, { idempotencyKey: KEY('conclui'), previewHash: preview.previewHash });
    expect(done.statusCode).toBe(201);
    expect(done.json().data.transfer).toMatchObject({ status: 'concluida', completedValueCents: 4_800 });
    expect(done.json().data.movements.map((movement: { kind: string; valueCents: number }) => [movement.kind, movement.valueCents])).toEqual([['transfer_out', 4_800], ['transfer_in', 4_800]]);
    expect((await send('admin-1', 'POST', `/api/inventory/v2/transfers/${transfer.id}/complete`, { idempotencyKey: KEY('conclui'), previewHash: preview.previewHash })).statusCode).toBe(200);
    expect(ledgerMemory.companyRow(scope, P)).toMatchObject({ qtyMilli: 30_000, valueCents: 36_000 });
    expect(events.map((event) => event.action)).toEqual(['inventory.transfer.create', 'inventory.transfer.complete']);
    const same = await send('admin-1', 'POST', '/api/inventory/v2/transfers', transferBody({ idempotencyKey: KEY('igual'), toLocationId: MAIN }));
    expect([same.statusCode, errorCode(same.body)]).toEqual([422, 'INVENTORY_TRANSFER_SAME_LOCATION']);
  });

  it('valor da transferência só para quem pode ver custo (R-F5-08): sem custo, a resposta omite os campos de valor', async () => {
    const { send } = await buildFixture({ as: { 'vendedor-1': 'tecnico' } });
    const created = (await send('admin-1', 'POST', '/api/inventory/v2/transfers', transferBody())).json().data.transfer;
    const preview = (await send('admin-1', 'GET', `/api/inventory/v2/transfers/${created.id}/preview`)).json().data;
    await send('admin-1', 'POST', `/api/inventory/v2/transfers/${created.id}/complete`, { idempotencyKey: KEY('custo'), previewHash: preview.previewHash });
    const seen = (await send('vendedor-1', 'GET', `/api/inventory/v2/transfers/${created.id}`)).json().data;
    expect(seen.costVisible).toBe(false);
    expect(seen.transfer).not.toHaveProperty('completedValueCents');
    expect((await send('admin-1', 'GET', `/api/inventory/v2/transfers/${created.id}`)).json().data.transfer.completedValueCents).toBe(4_800);
  });

  it('transferência entre unidades que a pessoa não alcança → 404 igual ao inexistente (criar, ver, prévia, concluir, cancelar); some da lista', async () => {
    const { send } = await buildFixture();
    const denied = await send('admin-1', 'POST', '/api/inventory/v2/transfers', transferBody({ idempotencyKey: KEY('fora'), toLocationId: HIDDEN }));
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([404, 'INVENTORY_LOCATION_NOT_FOUND']);
    const foreign = await send('admin-1', 'POST', '/api/inventory/v2/transfers', transferBody({ idempotencyKey: KEY('outra-empresa'), toLocationId: FOREIGN }));
    expect([foreign.statusCode, errorCode(foreign.body)]).toEqual([404, 'INVENTORY_LOCATION_NOT_FOUND']);
    const owned = (await send('dono-1', 'POST', '/api/inventory/v2/transfers', transferBody({ idempotencyKey: KEY('dono'), toLocationId: HIDDEN }))).json().data.transfer;
    const missingId = '99999999-9999-4999-8999-999999999999';
    for (const [method, path, body] of [['GET', '', undefined], ['GET', '/preview', undefined], ['POST', '/complete', { idempotencyKey: KEY('x'), previewHash: '0'.repeat(64) }],
      ['POST', '/cancel', { reason: 'x' }]] as const) {
      const hidden = await send('admin-1', method, `/api/inventory/v2/transfers/${owned.id}${path}`, body);
      const missing = await send('admin-1', method, `/api/inventory/v2/transfers/${missingId}${path}`, body);
      expect([hidden.statusCode, errorCode(hidden.body)], path).toEqual([404, 'INVENTORY_TRANSFER_NOT_FOUND']);
      expect(hidden.body.replace(/"requestId":"[^"]+"|"timestamp":"[^"]+"/gu, '')).toBe(missing.body.replace(/"requestId":"[^"]+"|"timestamp":"[^"]+"/gu, ''));
    }
    expect((await send('admin-1', 'GET', '/api/inventory/v2/transfers')).json().data.items).toEqual([]);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/transfers')).json().data.items.map((item: { id: string }) => item.id)).toEqual([owned.id]);
    // Cancelar exige estoque: excluir; o dono cancela o rascunho dele.
    expect((await send('dono-1', 'POST', `/api/inventory/v2/transfers/${owned.id}/cancel`, { reason: 'Errado' })).statusCode).toBe(201);
  });

  it('FIX-F5-O3 (M5): dono SEM vínculo de unidade reserva, lista e transfere no depósito de unidade (o dono vê todas as unidades)', async () => {
    const { send } = await buildFixture({ ownerUnits: false });
    const reserved = await send('dono-1', 'POST', '/api/inventory/v2/reservations', reserveBody({ idempotencyKey: KEY('dono-unidade'), locationId: HIDDEN }));
    expect(reserved.statusCode).toBe(201);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/reservations')).json().data.items.map((item: { id: string }) => item.id)).toEqual([reserved.json().data.reservation.id]);
    const blocked = await send('dono-1', 'POST', '/api/inventory/v2/blocks', blockBody({ idempotencyKey: KEY('dono-bloqueio'), locationId: HIDDEN }));
    expect(blocked.statusCode).toBe(201);
    const transfer = await send('dono-1', 'POST', '/api/inventory/v2/transfers', transferBody({ idempotencyKey: KEY('dono-transfere'), toLocationId: HIDDEN }));
    expect(transfer.statusCode).toBe(201);
    expect((await send('dono-1', 'GET', `/api/inventory/v2/transfers/${transfer.json().data.transfer.id}/preview`)).statusCode).toBe(200);
    // Quem não é dono e não tem a unidade 2 continua sem ver (falha fechada).
    expect((await send('admin-1', 'GET', '/api/inventory/v2/reservations')).json().data.items).toEqual([]);
  });

  it('FIX-F5-O3 (B3): liberar reserva não aceita mais idempotencyKey (era ignorada; a liberação já é idempotente pelo estado)', async () => {
    const { send } = await buildFixture();
    const reservation = (await send('admin-1', 'POST', '/api/inventory/v2/reservations', reserveBody())).json().data.reservation;
    const withKey = await send('admin-1', 'POST', `/api/inventory/v2/reservations/${reservation.id}/release`, { reason: 'Cliente desistiu', idempotencyKey: KEY('libera-reserva') });
    expect([withKey.statusCode, errorCode(withKey.body)]).toEqual([400, 'VALIDATION_ERROR']);
    expect((await send('admin-1', 'POST', `/api/inventory/v2/reservations/${reservation.id}/release`, { reason: 'Cliente desistiu' })).statusCode).toBe(201);
  });

  it('FIX-F5-O3 (B5): repetir a conclusão com a MESMA chave e OUTRO previewHash → 409 (não "repetida")', async () => {
    const { send } = await buildFixture();
    const transfer = (await send('admin-1', 'POST', '/api/inventory/v2/transfers', transferBody())).json().data.transfer;
    const preview = (await send('admin-1', 'GET', `/api/inventory/v2/transfers/${transfer.id}/preview`)).json().data;
    expect((await send('admin-1', 'POST', `/api/inventory/v2/transfers/${transfer.id}/complete`, { idempotencyKey: KEY('b5'), previewHash: preview.previewHash })).statusCode).toBe(201);
    const other = await send('admin-1', 'POST', `/api/inventory/v2/transfers/${transfer.id}/complete`, { idempotencyKey: KEY('b5'), previewHash: '1'.repeat(64) });
    expect([other.statusCode, errorCode(other.body)]).toEqual([409, 'INVENTORY_TRANSFER_IDEMPOTENCY_CONFLICT']);
    expect((await send('admin-1', 'POST', `/api/inventory/v2/transfers/${transfer.id}/complete`, { idempotencyKey: KEY('b5'), previewHash: preview.previewHash })).statusCode).toBe(200);
  });
});
