import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inventoryProductionRouteAccess } from '../api/src/access-control/route-inventory/f5-producao.js';
import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import { inMemoryProductionBackend } from '../api/src/inventory/production/index.js';
import { registerInventoryProductionRoutes } from '../api/src/plugins/inventory-production.js';
import { inMemoryInventoryV2Backend } from '../api/src/plugins/inventory-v2.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { InventoryProductionPluginDependencies } from '../api/src/plugins/inventory-production.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

type BuildOptions = NonNullable<Parameters<typeof buildTestApp>[1]>;

/*
 * F5-B6: rotas da ficha técnica e da produção no app de teste (em memória). Pipeline: sessão → empresa → RBAC → perfil
 * (403 ANTES do corpo) → zod (400) → unidade do usuário (depósito de unidade fora do acesso ou de outra empresa → 404 igual
 * ao inexistente; membro sem unidade só vê depósito sem unidade; o dono vê todas) → serviço com a trilha na mesma
 * transação. Ações (F5-A1): editar = ficha; criar = ordem (rascunho, prévia, conclusão); excluir = cancela rascunho;
 * aprovar = estorna. Custo só para quem pode ver custo (R-F5-08). Antes da junção, o teste registra o plugin à mão.
 * Dados SINTETICOS.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const ACABADO = '10000000-0000-4000-8000-0000000000b1';
const X = '10000000-0000-4000-8000-0000000000b2';
const Y = '10000000-0000-4000-8000-0000000000b3';
const MAIN = '20000000-0000-4000-8000-0000000000b1';
const STORE = '20000000-0000-4000-8000-0000000000b3';
const HIDDEN = '20000000-0000-4000-8000-0000000000b4';
const FOREIGN = '20000000-0000-4000-8000-0000000000bf';
const UNIT_1 = '11111111-1111-4111-8111-111111111111';
const UNIT_2 = '22222222-2222-4222-8222-222222222222';
const ID = '99999999-9999-4999-8999-999999999999';
const KEY = (label: string) => `chave-b6-rota-${label}-0123456789`;
const ROUTES: ReadonlyArray<readonly [HttpMethod, string]> = [
  ['GET', '/api/inventory/v2/boms'], ['GET', `/api/inventory/v2/boms/${ID}`], ['POST', '/api/inventory/v2/boms'],
  ['GET', '/api/inventory/v2/production-orders'], ['GET', `/api/inventory/v2/production-orders/${ID}`], ['POST', '/api/inventory/v2/production-orders'],
  ['GET', `/api/inventory/v2/production-orders/${ID}/preview`], ['POST', `/api/inventory/v2/production-orders/${ID}/complete`],
  ['POST', `/api/inventory/v2/production-orders/${ID}/cancel`], ['GET', `/api/inventory/v2/production-orders/${ID}/reverse-preview`],
  ['POST', `/api/inventory/v2/production-orders/${ID}/reverse`],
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

async function buildFixture(options: { empty?: boolean; as?: Partial<Record<AccessTestMember, PresetProfileKey>>; withoutUnit?: AccessTestMember[] } = {}) {
  const memory = new InMemoryStockLedgerRepository();
  for (const [productId, name] of [[ACABADO, 'Bolo'], [X, 'Farinha'], [Y, 'Leite']] as const) memory.seedProduct(scope, { productId, name: `${name} SINTETICO` });
  memory.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  memory.seedLocation(scope, { id: STORE, code: 'UN-LOJA1', businessUnitId: UNIT_1, isDefaultForSales: true });
  memory.seedLocation(scope, { id: HIDDEN, code: 'UN-LOJA2', businessUnitId: UNIT_2, isDefaultForSales: true });
  memory.seedLocation({ tenantId: ACCESS_TEST_TENANT, companyId: 'outra-empresa' }, { id: FOREIGN, code: 'PRINCIPAL' });
  const backend = inMemoryProductionBackend(memory, () => '2026-12-13');
  await backend.transaction(scope, (tx) => backend.ledger.post(tx, scope, 'semeio', [MAIN, STORE, HIDDEN].flatMap((locationId) => [
    { kind: 'purchase_receipt' as const, productId: X, locationId, lotId: null, qtyMilli: 100_000, valueCents: 40_000, origin: { kind: 'teste', id: `x-${locationId}` },
      effectKey: `semeio:x:${locationId}`, reason: 'Compra SINTETICO' },
    { kind: 'purchase_receipt' as const, productId: Y, locationId, lotId: null, qtyMilli: 50_000, valueCents: 5_000, origin: { kind: 'teste', id: `y-${locationId}` },
      effectKey: `semeio:y:${locationId}`, reason: 'Compra SINTETICO' },
  ])));
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const members = accessTestMemberData();
  const without = new Set(options.withoutUnit ?? []);
  const businessUnitMemberships = [
    ...ACCESS_TEST_MEMBER_IDS.map((actorId) => ({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_1, actorId, status: 'ACTIVE' as const })),
    { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_2, actorId: 'dono-1', status: 'ACTIVE' as const },
  ].filter((row) => !without.has(row.actorId as AccessTestMember));
  // Depois da junção, o app de teste recebe a opção `inventoryProduction` (com o MESMO backend semeado aqui); antes dela, a
  // opção é ignorada e o plugin é registrado logo abaixo, à mão.
  const deps: InventoryProductionPluginDependencies = { backend, audit };
  const buildOptions = { ...members, membershipFallbackData: { ...members.membershipFallbackData, businessUnitMemberships }, inventoryProduction: deps,
    // A rota genérica de estorno da B2 sobre o MESMO razão em memória (R-F5-17: ela continua recusando production_*).
    inventoryV2: { backend: inMemoryInventoryV2Backend(memory), audit } };
  const context = await buildTestApp({}, buildOptions as BuildOptions);
  if (!context.app.hasRoute({ method: 'GET', url: '/api/inventory/v2/boms' })) await registerInventoryProductionRoutes(context.app, deps);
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
  return { app: context.app, memory, backend, events, send };
}

const bomBody = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: KEY('ficha'), productId: ACABADO, validFrom: '2026-12-13', items: [{ productId: X, quantity: '0.2500' }, { productId: Y, quantity: '1' }], ...overrides,
});
const orderBody = (overrides: Record<string, unknown> = {}) => ({ idempotencyKey: KEY('ordem'), productId: ACABADO, locationId: MAIN, qtyMilli: 10_000, ...overrides });

async function withRecipe(fixture: Awaited<ReturnType<typeof buildFixture>>) {
  const created = await fixture.send('admin-1', 'POST', '/api/inventory/v2/boms', bomBody());
  expect(created.statusCode).toBe(201);
  return created.json().data.bom;
}

describe('F5-B6: /api/inventory/v2 ficha técnica e produção', () => {
  it('o fragmento de acesso cobre as 11 rotas com a ação certa (F5-A1)', () => {
    const routes = inventoryProductionRouteAccess.routes;
    expect(Object.keys(routes).sort()).toEqual(ROUTES.map(([method, url]) => `${method} ${url.replace(ID, ':id')}`).sort());
    expect(routes['POST /api/inventory/v2/boms']).toMatchObject({ checks: [['inventory', 'edit']] });
    expect(routes['POST /api/inventory/v2/production-orders']).toMatchObject({ checks: [['inventory', 'create']] });
    expect(routes['POST /api/inventory/v2/production-orders/:id/complete']).toMatchObject({ checks: [['inventory', 'create']] });
    expect(routes['POST /api/inventory/v2/production-orders/:id/cancel']).toMatchObject({ checks: [['inventory', 'delete']] });
    expect(routes['POST /api/inventory/v2/production-orders/:id/reverse']).toMatchObject({ checks: [['inventory', 'approve']] });
    expect(routes['GET /api/inventory/v2/production-orders/:id/reverse-preview']).toMatchObject({ checks: [['inventory', 'approve']] });
    expect(routes['GET /api/inventory/v2/boms']).toMatchObject({ kind: 'profile', probe: 'deny' });
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo (corpo inválido não vira 400) nas 11 rotas', async () => {
    const { send } = await buildFixture({ empty: true });
    for (const [method, url] of ROUTES) {
      const response = await send('admin-1', method, url, method === 'POST' ? { lixo: true } : undefined);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(errorCode(response.body)).toMatch(/^ACCESS_/u);
    }
  });

  it('ficha: editar cria (201, "0.2500" → fator 2500), repetição 200, outro corpo 409; quem só vê → 403; componente = produto → 422; campo desconhecido → 400', async () => {
    const fixture = await buildFixture({ as: { 'vendedor-1': 'estoquista' } });
    const { send, events } = fixture;
    expect((await send('leitura-1', 'POST', '/api/inventory/v2/boms', bomBody())).statusCode).toBe(403);
    const created = await send('vendedor-1', 'POST', '/api/inventory/v2/boms', bomBody());
    expect(created.statusCode).toBe(201);
    expect(created.json().data.bom).toMatchObject({ version: 1, items: [{ productId: X, factor4: 2_500 }, { productId: Y, factor4: 10_000 }] });
    expect((await send('vendedor-1', 'POST', '/api/inventory/v2/boms', bomBody({ notes: 'outro texto' }))).statusCode).toBe(200);
    const conflict = await send('vendedor-1', 'POST', '/api/inventory/v2/boms', bomBody({ items: [{ productId: X, quantity: '0.2501' }] }));
    expect([conflict.statusCode, errorCode(conflict.body)]).toEqual([409, 'BOM_IDEMPOTENCY_CONFLICT']);
    const self = await send('vendedor-1', 'POST', '/api/inventory/v2/boms', bomBody({ idempotencyKey: KEY('auto'), items: [{ productId: ACABADO, quantity: '1' }] }));
    expect([self.statusCode, errorCode(self.body)]).toEqual([422, 'BOM_SELF_REFERENCE']);
    expect((await send('vendedor-1', 'POST', '/api/inventory/v2/boms', { ...bomBody(), extra: 1 })).statusCode).toBe(400);
    expect((await send('vendedor-1', 'POST', '/api/inventory/v2/boms', bomBody({ idempotencyKey: KEY('cinco'), items: [{ productId: X, quantity: '0.12345' }] }))).statusCode).toBe(400);
    const listed = await send('leitura-1', 'GET', `/api/inventory/v2/boms?productId=${ACABADO}`);
    expect(listed.json().data.items.map((bom: { version: number }) => bom.version)).toEqual([1]);
    expect((await send('leitura-1', 'GET', `/api/inventory/v2/boms/${created.json().data.bom.id}`)).json().data.bom.id).toBe(created.json().data.bom.id);
    expect(events.map((event) => event.action)).toEqual(['inventory.bom.create']);
  });

  it('produção: rascunho 201 (repetição 200), prévia com custo ESTIMADO fora do hash, conclusão 201 (repetição 200); prévia velha → 409; cancelar exige excluir', async () => {
    const fixture = await buildFixture({ as: { 'vendedor-1': 'estoquista' } });
    const { send, memory, events } = fixture;
    await withRecipe(fixture);
    const created = await send('admin-1', 'POST', '/api/inventory/v2/production-orders', orderBody());
    expect(created.statusCode).toBe(201);
    const order = created.json().data.order;
    expect(order).toMatchObject({ status: 'rascunho', items: [{ qtyMilli: 2_500 }, { qtyMilli: 10_000 }] });
    expect((await send('admin-1', 'POST', '/api/inventory/v2/production-orders', orderBody({ reason: 'outro texto' }))).statusCode).toBe(200);
    const preview = (await send('admin-1', 'GET', `/api/inventory/v2/production-orders/${order.id}/preview?extraCostCents=500`)).json().data;
    expect(preview).toMatchObject({ estimated: true, costVisible: true, extraCostCents: 500, estimatedConsumedValueCents: 2_000, estimatedOutputValueCents: 2_500, sufficient: true });
    const stale = await send('admin-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/complete`, { idempotencyKey: KEY('conclui'), previewHash: '0'.repeat(64), extraCostCents: 500 });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'INVENTORY_PREVIEW_STALE']);
    const done = await send('vendedor-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/complete`, { idempotencyKey: KEY('conclui'), previewHash: preview.previewHash, extraCostCents: 500 });
    expect(done.statusCode).toBe(201);
    expect(done.json().data.order).toMatchObject({ status: 'concluida', consumedValueCents: 2_000, outputValueCents: 2_500 });
    expect(done.json().data.movements.map((movement: { kind: string; valueCents: number }) => [movement.kind, movement.valueCents]))
      .toEqual([['production_consume', 1_000], ['production_consume', 1_000], ['production_output', 2_500]]);
    expect((await send('vendedor-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/complete`, { idempotencyKey: KEY('conclui'), previewHash: preview.previewHash, extraCostCents: 500 })).statusCode).toBe(200);
    expect(memory.companyRow(scope, ACABADO)).toMatchObject({ qtyMilli: 10_000, valueCents: 2_500 });
    // Cancelar: estoquista não exclui (403); concluída não cancela (409).
    expect((await send('vendedor-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/cancel`, { reason: 'x' })).statusCode).toBe(403);
    const late = await send('admin-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/cancel`, { reason: 'Tarde' });
    expect([late.statusCode, errorCode(late.body)]).toEqual([409, 'PRODUCTION_ORDER_STATE']);
    expect(events.map((event) => event.action)).toEqual(['inventory.bom.create', 'inventory.production.create', 'inventory.production.complete']);
  });

  it('estorno: estoquista (sem aprovar) → 403; aprovar estorna pelo valor exato (201), repetição 200, de novo com outra chave → 409', async () => {
    const fixture = await buildFixture({ as: { 'vendedor-1': 'estoquista' } });
    const { send, memory } = fixture;
    await withRecipe(fixture);
    const order = (await send('admin-1', 'POST', '/api/inventory/v2/production-orders', orderBody())).json().data.order;
    const preview = (await send('admin-1', 'GET', `/api/inventory/v2/production-orders/${order.id}/preview?extraCostCents=500`)).json().data;
    await send('admin-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/complete`, { idempotencyKey: KEY('conclui'), previewHash: preview.previewHash, extraCostCents: 500 });
    expect((await send('vendedor-1', 'GET', `/api/inventory/v2/production-orders/${order.id}/reverse-preview`)).statusCode).toBe(403);
    const reversePreview = (await send('admin-1', 'GET', `/api/inventory/v2/production-orders/${order.id}/reverse-preview`)).json().data;
    expect(reversePreview).toMatchObject({ sufficient: true, outputAvailableQtyMilli: 10_000 });
    const body = { idempotencyKey: KEY('estorno'), previewHash: reversePreview.previewHash, reason: 'Produção errada SINTETICO' };
    const reversed = await send('admin-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/reverse`, body);
    expect(reversed.statusCode).toBe(201);
    expect(reversed.json().data.order).toMatchObject({ status: 'estornada', reversedOutputValueCents: 2_500, reversedConsumedValueCents: 2_000 });
    expect((await send('admin-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/reverse`, body)).statusCode).toBe(200);
    const again = await send('admin-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/reverse`, { ...body, idempotencyKey: KEY('estorno-2') });
    expect([again.statusCode, errorCode(again.body)]).toEqual([409, 'PRODUCTION_ORDER_STATE']);
    expect(memory.companyRow(scope, ACABADO)).toMatchObject({ qtyMilli: 0, valueCents: 0 });
    expect(memory.companyRow(scope, X)).toMatchObject({ qtyMilli: 300_000, valueCents: 120_000 });
  });

  it('R-F5-17: a rota genérica de estorno da B2 continua recusando production_consume e production_output (409 INVENTORY_MOVEMENT_NOT_REVERSIBLE)', async () => {
    const fixture = await buildFixture();
    const { send, memory } = fixture;
    await withRecipe(fixture);
    const order = (await send('admin-1', 'POST', '/api/inventory/v2/production-orders', orderBody())).json().data.order;
    const preview = (await send('admin-1', 'GET', `/api/inventory/v2/production-orders/${order.id}/preview`)).json().data;
    const done = await send('admin-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/complete`, { idempotencyKey: KEY('generica'), previewHash: preview.previewHash, extraCostCents: 0 });
    const movements = done.json().data.movements as Array<{ id: string; kind: string }>;
    expect(movements.map((movement) => movement.kind).sort()).toEqual(['production_consume', 'production_consume', 'production_output']);
    const before = memory.movements(scope).length;
    for (const movement of movements) {
      const reviewed = await send('admin-1', 'GET', `/api/inventory/v2/movements/${movement.id}/reverse-preview`);
      expect([reviewed.statusCode, errorCode(reviewed.body)], movement.kind).toEqual([409, 'INVENTORY_MOVEMENT_NOT_REVERSIBLE']);
      const reversed = await send('admin-1', 'POST', `/api/inventory/v2/movements/${movement.id}/reverse`, { idempotencyKey: KEY(`generica-${movement.id}`), previewHash: '0'.repeat(64), reason: 'Tentativa SINTETICO' });
      expect([reversed.statusCode, errorCode(reversed.body)], movement.kind).toEqual([409, 'INVENTORY_MOVEMENT_NOT_REVERSIBLE']);
    }
    expect(memory.movements(scope)).toHaveLength(before);
    expect((await send('admin-1', 'GET', `/api/inventory/v2/production-orders/${order.id}`)).json().data.order.status).toBe('concluida');
  });

  it('custo só para quem pode ver custo (R-F5-08): técnico vê a ordem sem os campos de valor; prévia exige criar', async () => {
    const fixture = await buildFixture({ as: { 'vendedor-1': 'tecnico' } });
    const { send } = fixture;
    await withRecipe(fixture);
    const order = (await send('admin-1', 'POST', '/api/inventory/v2/production-orders', orderBody())).json().data.order;
    const preview = (await send('admin-1', 'GET', `/api/inventory/v2/production-orders/${order.id}/preview?extraCostCents=0`)).json().data;
    await send('admin-1', 'POST', `/api/inventory/v2/production-orders/${order.id}/complete`, { idempotencyKey: KEY('custo'), previewHash: preview.previewHash, extraCostCents: 0 });
    const seen = (await send('vendedor-1', 'GET', `/api/inventory/v2/production-orders/${order.id}`)).json().data;
    expect(seen.costVisible).toBe(false);
    for (const field of ['extraCostCents', 'consumedValueCents', 'outputValueCents']) expect(seen.order).not.toHaveProperty(field);
    expect(seen.order).toMatchObject({ status: 'concluida', qtyMilli: 10_000 });
    expect((await send('vendedor-1', 'GET', `/api/inventory/v2/production-orders/${order.id}/preview`)).statusCode).toBe(403);
    expect((await send('admin-1', 'GET', `/api/inventory/v2/production-orders/${order.id}`)).json().data.order.outputValueCents).toBe(2_000);
  });

  it('depósito de unidade fora do acesso e de outra empresa → 404 igual ao inexistente (criar, ver, prévia, concluir, cancelar, estorno); some da lista', async () => {
    const fixture = await buildFixture();
    const { send } = fixture;
    await withRecipe(fixture);
    for (const locationId of [HIDDEN, FOREIGN]) {
      const response = await send('admin-1', 'POST', '/api/inventory/v2/production-orders', orderBody({ idempotencyKey: KEY(`fora-${locationId}`), locationId }));
      expect([response.statusCode, errorCode(response.body)], locationId).toEqual([404, 'INVENTORY_LOCATION_NOT_FOUND']);
    }
    const owned = (await send('dono-1', 'POST', '/api/inventory/v2/production-orders', orderBody({ idempotencyKey: KEY('dono'), locationId: HIDDEN }))).json().data.order;
    for (const [method, path, body] of [['GET', '', undefined], ['GET', '/preview', undefined], ['POST', '/complete', { idempotencyKey: KEY('x'), previewHash: '0'.repeat(64), extraCostCents: 0 }],
      ['POST', '/cancel', { reason: 'x' }], ['GET', '/reverse-preview', undefined], ['POST', '/reverse', { idempotencyKey: KEY('y'), previewHash: '0'.repeat(64), reason: 'x' }]] as const) {
      const hidden = await send('admin-1', method, `/api/inventory/v2/production-orders/${owned.id}${path}`, body);
      const missing = await send('admin-1', method, `/api/inventory/v2/production-orders/${ID}${path}`, body);
      expect([hidden.statusCode, errorCode(hidden.body)], path).toEqual([404, 'PRODUCTION_ORDER_NOT_FOUND']);
      expect(hidden.body.replace(/"requestId":"[^"]+"|"timestamp":"[^"]+"/gu, '')).toBe(missing.body.replace(/"requestId":"[^"]+"|"timestamp":"[^"]+"/gu, ''));
    }
    expect((await send('admin-1', 'GET', '/api/inventory/v2/production-orders')).json().data.items).toEqual([]);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/production-orders')).json().data.items.map((item: { id: string }) => item.id)).toEqual([owned.id]);
  });

  it('membro SEM unidade não vê ordem de depósito de unidade (lista vazia = só sem unidade, nunca "sem filtro"); o dono sem vínculo vê todas', async () => {
    const fixture = await buildFixture({ withoutUnit: ['admin-1', 'dono-1'] });
    const { send } = fixture;
    await withRecipe(fixture);
    const inStore = (await send('dono-1', 'POST', '/api/inventory/v2/production-orders', orderBody({ idempotencyKey: KEY('loja'), locationId: STORE }))).json().data.order;
    const inMain = (await send('admin-1', 'POST', '/api/inventory/v2/production-orders', orderBody({ idempotencyKey: KEY('principal'), locationId: MAIN }))).json().data.order;
    expect((await send('admin-1', 'GET', '/api/inventory/v2/production-orders')).json().data.items.map((item: { id: string }) => item.id)).toEqual([inMain.id]);
    expect((await send('admin-1', 'GET', `/api/inventory/v2/production-orders/${inStore.id}`)).statusCode).toBe(404);
    const store = await send('admin-1', 'POST', '/api/inventory/v2/production-orders', orderBody({ idempotencyKey: KEY('loja-admin'), locationId: STORE }));
    expect([store.statusCode, errorCode(store.body)]).toEqual([404, 'INVENTORY_LOCATION_NOT_FOUND']);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/production-orders')).json().data.items.map((item: { id: string }) => item.id).sort()).toEqual([inMain.id, inStore.id].sort());
  });
});
