import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inventoryCountsRouteAccess } from '../api/src/access-control/route-inventory/f5-inventario.js';
import { inMemoryCountBackend } from '../api/src/inventory/counts/index.js';
import { registerInventoryCountRoutes } from '../api/src/plugins/inventory-counts.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { InventoryCountPluginDependencies } from '../api/src/plugins/inventory-counts.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F5-B5: rotas do inventário no app de teste (em memória). Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do corpo)
 * → zod (400) → unidade do usuário (depósito de unidade fora do acesso ou de outra empresa → 404 igual ao inexistente; só o
 * DONO vê todas; lista vazia de unidades = só depósitos sem unidade) → serviço com a trilha na mesma transação. Ações
 * (F5-A1): ver = lista/leitura; editar = abrir, contar, encerrar; aprovar = revisar e aprovar (ajuste); excluir = cancelar.
 * Contagem cega: a leitura e a resposta de quem conta não trazem saldo esperado nem custo; valor (estimado e real) só para
 * quem pode ver custo (R-F5-08). Antes da junção o teste registra o plugin à mão. Dados SINTETICOS.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const P = '10000000-0000-4000-8000-0000000000e1';
const MAIN = '20000000-0000-4000-8000-0000000000e1';
const STORE = '20000000-0000-4000-8000-0000000000e2';
const HIDDEN = '20000000-0000-4000-8000-0000000000e3';
const FOREIGN = '20000000-0000-4000-8000-0000000000ef';
const MISSING = '99999999-9999-4999-8999-999999999999';
const UNIT_1 = '11111111-1111-4111-8111-111111111111';
const UNIT_2 = '22222222-2222-4222-8222-222222222222';
const ID = '30000000-0000-4000-8000-0000000000e1';
const KEY = (label: string) => `chave-b5-rota-${label}-0123456789`;
const ROUTES: ReadonlyArray<readonly [HttpMethod, string]> = [
  ['GET', '/api/inventory/v2/counts'], ['GET', `/api/inventory/v2/counts/${ID}`], ['POST', '/api/inventory/v2/counts'],
  ['POST', `/api/inventory/v2/counts/${ID}/items`], ['POST', `/api/inventory/v2/counts/${ID}/close`], ['GET', `/api/inventory/v2/counts/${ID}/review`],
  ['POST', `/api/inventory/v2/counts/${ID}/approve`], ['POST', `/api/inventory/v2/counts/${ID}/cancel`],
];

function preset(key: PresetProfileKey, id: string): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${id}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

/** Só vê o estoque (sem inventory.edit, purchases.view nem leitura do financeiro): nunca recebe custo. */
const INVENTORY_VIEW_ONLY: EffectiveAccess = {
  profileId: 'test:so-estoque', profileName: 'Só estoque', isOwner: false,
  grants: [{ resource: 'inventory', actions: ['view'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

/** Aprova inventário mas não vê custo (sem inventory.edit, purchases.view nem leitura do financeiro). */
const APPROVE_WITHOUT_COST: EffectiveAccess = {
  profileId: 'test:aprova-sem-custo', profileName: 'Aprova sem custo', isOwner: false,
  grants: [{ resource: 'inventory', actions: ['view', 'approve'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

type BuildOptions = NonNullable<Parameters<typeof buildTestApp>[1]>;

async function buildFixture(options: { empty?: boolean; as?: Partial<Record<AccessTestMember, PresetProfileKey | EffectiveAccess>>; approvers?: number; withoutUnit?: AccessTestMember[] } = {}) {
  const backend = inMemoryCountBackend();
  const memory = backend.memory;
  memory.seedProduct(scope, { productId: P, name: 'Caneta azul' });
  memory.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  memory.seedLocation(scope, { id: STORE, code: 'UN-LOJA1', businessUnitId: UNIT_1, isDefaultForSales: true });
  memory.seedLocation(scope, { id: HIDDEN, code: 'UN-LOJA2', businessUnitId: UNIT_2, isDefaultForSales: true });
  memory.seedLocation({ tenantId: ACCESS_TEST_TENANT, companyId: 'outra-empresa' }, { id: FOREIGN, code: 'PRINCIPAL' });
  await backend.transaction(scope, (tx) => backend.ledger.post(tx, scope, 'semeio', [MAIN, STORE, HIDDEN].map((locationId) => ({
    kind: 'purchase_receipt' as const, productId: P, locationId, lotId: null, qtyMilli: 10_000, valueCents: 12_000, origin: { kind: 'teste', id: locationId },
    effectKey: `semeio:${locationId}`, reason: 'Compra SINTETICO',
  }))));
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const members = accessTestMemberData();
  // Vínculo de unidade: todos na LOJA1, menos os listados em `withoutUnit`; ninguém na LOJA2 (o dono vê todas sem vínculo).
  const businessUnitMemberships = ACCESS_TEST_MEMBER_IDS.filter((actorId) => !(options.withoutUnit ?? []).includes(actorId))
    .map((actorId) => ({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_1, actorId, status: 'ACTIVE' as const }));
  const approverUnits: Array<string | null> = [];
  const deps: InventoryCountPluginDependencies = {
    backend, audit, approverCount: async (_request, _scope, businessUnitId) => { approverUnits.push(businessUnitId); return options.approvers ?? 2; },
  };
  // Depois da junção, `buildTestApp` recebe `inventoryCounts` e registra as rotas; antes dela, o plugin é registrado aqui
  // (as mesmas dependências nos dois caminhos; nenhuma asserção muda).
  const buildOptions: BuildOptions & { inventoryCounts?: InventoryCountPluginDependencies } = {
    ...members, membershipFallbackData: { ...members.membershipFallbackData, businessUnitMemberships }, inventoryCounts: deps,
  };
  const context = await buildTestApp({}, buildOptions);
  if (!context.app.hasRoute({ method: 'GET', url: '/api/inventory/v2/counts' })) await registerInventoryCountRoutes(context.app, deps);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = (request.actor?.id ?? '') as AccessTestMember;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    const chosen = options.as?.[id] ?? ACCESS_TEST_MEMBERS[id].preset;
    return typeof chosen === 'string' ? preset(chosen, id) : chosen;
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, memory, events, send, approverUnits };
}

const COUNTER: AccessTestMember = 'atendente-1';
const COUNTER_2: AccessTestMember = 'vendedor-1';
const asCounters = { [COUNTER]: 'estoquista', [COUNTER_2]: 'estoquista' } as const;

describe('F5-B5: /api/inventory/v2/counts', () => {
  it('o fragmento de acesso cobre as 8 rotas com a ação certa (F5-A1: editar conta; aprovar revisa e aprova; excluir cancela)', () => {
    const routes = inventoryCountsRouteAccess.routes;
    expect(Object.keys(routes).sort()).toEqual(ROUTES.map(([method, url]) => `${method} ${url.replace(ID, ':id')}`).sort());
    expect(routes['GET /api/inventory/v2/counts']).toMatchObject({ kind: 'profile', probe: 'deny', checks: [['inventory', 'view']] });
    expect(routes['GET /api/inventory/v2/counts/:id']).toMatchObject({ checks: [['inventory', 'view']] });
    for (const route of ['POST /api/inventory/v2/counts', 'POST /api/inventory/v2/counts/:id/items', 'POST /api/inventory/v2/counts/:id/close']) {
      expect(routes[route], route).toMatchObject({ checks: [['inventory', 'edit']] });
    }
    expect(routes['GET /api/inventory/v2/counts/:id/review']).toMatchObject({ checks: [['inventory', 'approve']] });
    expect(routes['POST /api/inventory/v2/counts/:id/approve']).toMatchObject({ checks: [['inventory', 'approve']] });
    expect(routes['POST /api/inventory/v2/counts/:id/cancel']).toMatchObject({ checks: [['inventory', 'delete']] });
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo (corpo inválido não vira 400) nas 8 rotas', async () => {
    const { send } = await buildFixture({ empty: true });
    for (const [method, url] of ROUTES) {
      const response = await send('admin-1', method, url, method === 'POST' ? { lixo: true } : undefined);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(errorCode(response.body)).toMatch(/^ACCESS_/u);
    }
  });

  it('estoquista sem approve recebe 403 na revisão e na aprovação (antes do corpo); somente leitura não abre nem conta', async () => {
    const { send } = await buildFixture({ as: asCounters });
    const opened = await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('abre'), locationId: MAIN, blind: true });
    expect(opened.statusCode).toBe(201);
    const id = opened.json().data.count.id;
    const review = await send(COUNTER, 'GET', `/api/inventory/v2/counts/${id}/review`);
    expect([review.statusCode, errorCode(review.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    const approve = await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/approve`, { lixo: true });
    expect([approve.statusCode, errorCode(approve.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    expect((await send('leitura-1', 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('leitura'), locationId: STORE, blind: true })).statusCode).toBe(403);
    expect((await send('leitura-1', 'POST', `/api/inventory/v2/counts/${id}/items`, { items: [{ productId: P, qtyMilli: 1 }] })).statusCode).toBe(403);
    expect((await send('leitura-1', 'GET', `/api/inventory/v2/counts/${id}`)).statusCode).toBe(200);
  });

  it('contagem cega: abrir, contar e ler (inclusive como quem pode aprovar) não devolvem saldo esperado nem custo; sem cegueira mostra o snapshot, sem custo', async () => {
    const { send } = await buildFixture({ as: asCounters });
    const opened = await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('cega'), locationId: MAIN, blind: true });
    const id = opened.json().data.count.id;
    const recorded = await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/items`, { items: [{ productId: P, lotId: null, qtyMilli: 9_000 }] });
    expect(recorded.statusCode).toBe(201);
    for (const response of [opened, recorded, await send(COUNTER, 'GET', `/api/inventory/v2/counts/${id}`), await send('admin-1', 'GET', `/api/inventory/v2/counts/${id}`)]) {
      expect(response.body).not.toMatch(/snapshot|expected|esperado|Cents|"cost"/iu);
    }
    expect(recorded.json().data.count.lines[0]).toMatchObject({ productId: P, counted: true, countedQtyMilli: 9_000 });
    const visible = await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('aberta'), locationId: STORE, blind: false });
    expect(visible.json().data.count.lines[0]).toMatchObject({ productId: P, snapshotQtyMilli: 10_000 });
    expect(visible.body).not.toMatch(/Cents|"cost"/iu);
    // Segunda pessoa no mesmo item: 409 sem o número contado.
    const second = await send(COUNTER_2, 'POST', `/api/inventory/v2/counts/${id}/items`, { items: [{ productId: P, qtyMilli: 8_000 }] });
    expect([second.statusCode, errorCode(second.body)]).toEqual([409, 'INVENTORY_COUNT_LINE_ALREADY_COUNTED']);
    expect(second.body).not.toContain('9000');
  });

  it('fluxo inteiro: encerrar → revisar (valor ESTIMADO fora do hash, rótulo estimado) → aprovar (valor real) → repetir a mesma chave = 200 sem ajustar de novo', async () => {
    const { send, memory, events } = await buildFixture({ as: { ...asCounters, 'leitura-1': INVENTORY_VIEW_ONLY } });
    const id = (await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('fluxo'), locationId: MAIN, blind: true })).json().data.count.id;
    await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/items`, { items: [{ productId: P, qtyMilli: 8_000 }] });
    const closed = await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/close`, {});
    expect([closed.statusCode, closed.json().data.count.status]).toEqual([201, 'em_revisao']);
    const review = await send('admin-1', 'GET', `/api/inventory/v2/counts/${id}/review`);
    expect(review.statusCode).toBe(200);
    expect(review.json().data).toMatchObject({
      estimated: true, costVisible: true, estimatedShortageCents: 2_400,
      lines: [{ productId: P, expectedQtyMilli: 10_000, countedQtyMilli: 8_000, differenceMilli: -2_000, direction: 'out', estimatedValueCents: 2_400 }],
    });
    const previewHash = review.json().data.previewHash;
    const body = { idempotencyKey: KEY('aprova'), previewHash };
    const approved = await send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/approve`, body);
    expect(approved.statusCode).toBe(201);
    expect(approved.json().data).toMatchObject({ replayed: false, shortageCents: 2_400, count: { status: 'aprovada' }, movements: [{ kind: 'count_adjustment', direction: 'out', qtyMilli: 2_000, valueCents: 2_400 }] });
    const again = await send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/approve`, body);
    expect([again.statusCode, again.json().data.replayed]).toEqual([200, true]);
    expect(memory.movements(scope).filter((movement) => movement.kind === 'count_adjustment')).toHaveLength(1);
    // Depois de aprovado, a leitura mostra o resultado (snapshot), ainda sem custo para quem lê sem permissão de custo.
    const after = await send('leitura-1', 'GET', `/api/inventory/v2/counts/${id}`);
    expect(after.json().data.count.lines[0]).toMatchObject({ snapshotQtyMilli: 10_000, countedQtyMilli: 8_000 });
    expect(after.body).not.toMatch(/Cents/u);
    expect((await send('admin-1', 'GET', `/api/inventory/v2/counts/${id}`)).json().data.count).toMatchObject({ approvedShortageCents: 2_400, approvedSurplusCents: 0 });
    expect(events.map((event) => event.action)).toEqual(['inventory.count.open', 'inventory.count.record', 'inventory.count.close', 'inventory.count.approve']);
    // Prévia velha (outro hash) depois de aprovado com outra chave: estado, não ajusta.
    const late = await send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/approve`, { idempotencyKey: KEY('tarde'), previewHash });
    expect([late.statusCode, errorCode(late.body)]).toEqual([409, 'INVENTORY_COUNT_STATE']);
  });

  it('quem aprova sem permissão de custo recebe só quantidades ("custo: sem permissão"); prévia velha → 409 INVENTORY_PREVIEW_STALE', async () => {
    const { send } = await buildFixture({ as: { ...asCounters, 'financeiro-1': APPROVE_WITHOUT_COST } });
    const id = (await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('sem-custo'), locationId: MAIN, blind: true })).json().data.count.id;
    const recorded = await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/items`, { items: [{ productId: P, qtyMilli: 11_000 }] });
    await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/close`, {});
    const review = await send('financeiro-1', 'GET', `/api/inventory/v2/counts/${id}/review`);
    expect(review.statusCode).toBe(200);
    expect(review.json().data).toMatchObject({ costVisible: false, cost: 'custo: sem permissão', lines: [{ differenceMilli: 1_000, direction: 'in' }] });
    expect(review.body).not.toMatch(/Cents/u);
    // Recontagem depois da revisão: a prévia fica velha.
    await send(COUNTER_2, 'POST', `/api/inventory/v2/counts/${id}/items`, { items: [{ productId: P, qtyMilli: 12_000, recountOf: recorded.json().data.count.lines[0].lineId }] });
    const stale = await send('financeiro-1', 'POST', `/api/inventory/v2/counts/${id}/approve`, { idempotencyKey: KEY('velha'), previewHash: review.json().data.previewHash });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'INVENTORY_PREVIEW_STALE']);
    const fresh = await send('financeiro-1', 'GET', `/api/inventory/v2/counts/${id}/review`);
    const approved = await send('financeiro-1', 'POST', `/api/inventory/v2/counts/${id}/approve`, { idempotencyKey: KEY('nova'), previewHash: fresh.json().data.previewHash });
    expect(approved.statusCode).toBe(201);
    expect(approved.json().data).toMatchObject({ costVisible: false, movements: [{ direction: 'in', qtyMilli: 2_000 }] });
    expect(approved.body).not.toMatch(/Cents/u);
  });

  it('aprovador que também contou → 403 INVENTORY_COUNT_SELF_APPROVAL_FORBIDDEN quando há outro aprovador; com um só aprovador passa', async () => {
    const twoApprovers = await buildFixture({ approvers: 2 });
    const id = (await twoApprovers.send('admin-1', 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('auto'), locationId: MAIN, blind: false })).json().data.count.id;
    await twoApprovers.send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/items`, { items: [{ productId: P, qtyMilli: 9_000 }] });
    await twoApprovers.send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/close`, {});
    const hash = (await twoApprovers.send('admin-1', 'GET', `/api/inventory/v2/counts/${id}/review`)).json().data.previewHash;
    const denied = await twoApprovers.send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/approve`, { idempotencyKey: KEY('auto-1'), previewHash: hash });
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([403, 'INVENTORY_COUNT_SELF_APPROVAL_FORBIDDEN']);
    expect((await twoApprovers.send('dono-1', 'POST', `/api/inventory/v2/counts/${id}/approve`, { idempotencyKey: KEY('auto-2'), previewHash: hash })).statusCode).toBe(201);
    const single = await buildFixture({ approvers: 1 });
    const id2 = (await single.send('admin-1', 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('unico'), locationId: MAIN, blind: false })).json().data.count.id;
    await single.send('admin-1', 'POST', `/api/inventory/v2/counts/${id2}/items`, { items: [{ productId: P, qtyMilli: 9_000 }] });
    await single.send('admin-1', 'POST', `/api/inventory/v2/counts/${id2}/close`, {});
    const hash2 = (await single.send('admin-1', 'GET', `/api/inventory/v2/counts/${id2}/review`)).json().data.previewHash;
    const ok = await single.send('admin-1', 'POST', `/api/inventory/v2/counts/${id2}/approve`, { idempotencyKey: KEY('unico-1'), previewHash: hash2 });
    expect([ok.statusCode, ok.json().data.count.selfApproved]).toEqual([201, true]);
  });

  it('FIX-F5-O4 B5: encerrar e cancelar NÃO aceitam chave de envio (antes aceita e ignorada) → 400; sem chave, repetir é seguro pelo estado', async () => {
    const { send } = await buildFixture({ as: asCounters });
    const id = (await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('b5-chave'), locationId: MAIN, blind: true })).json().data.count.id;
    await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/items`, { items: [{ productId: P, qtyMilli: 9_000 }] });
    const closeWithKey = await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/close`, { idempotencyKey: KEY('b5-fecha') });
    expect([closeWithKey.statusCode, errorCode(closeWithKey.body)]).toEqual([400, 'VALIDATION_ERROR']);
    expect((await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/close`, {})).json().data).toMatchObject({ replayed: false, count: { status: 'em_revisao' } });
    expect((await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/close`, {})).json().data).toMatchObject({ replayed: true });
    const cancelWithKey = await send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/cancel`, { reason: 'Engano SINTETICO', idempotencyKey: KEY('b5-cancela') });
    expect([cancelWithKey.statusCode, errorCode(cancelWithKey.body)]).toEqual([400, 'VALIDATION_ERROR']);
    expect((await send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/cancel`, { reason: 'Engano SINTETICO' })).json().data).toMatchObject({ replayed: false, count: { status: 'cancelada' } });
    expect((await send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/cancel`, { reason: 'Engano SINTETICO' })).json().data).toMatchObject({ replayed: true });
  });

  it('FIX-F5-O4 M1: a rota conta os aprovadores da UNIDADE do depósito do inventário (depósito da empresa → null; da loja → a unidade)', async () => {
    const fixture = await buildFixture({ approvers: 1 });
    const approveAt = async (locationId: string, label: string) => {
      const id = (await fixture.send('admin-1', 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY(`un-${label}`), locationId, blind: false })).json().data.count.id;
      await fixture.send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/items`, { items: [{ productId: P, qtyMilli: 9_000 }] });
      await fixture.send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/close`, {});
      const hash = (await fixture.send('admin-1', 'GET', `/api/inventory/v2/counts/${id}/review`)).json().data.previewHash;
      return fixture.send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/approve`, { idempotencyKey: KEY(`un-${label}-a`), previewHash: hash });
    };
    expect((await approveAt(MAIN, 'empresa')).statusCode).toBe(201);
    expect((await approveAt(STORE, 'loja')).statusCode).toBe(201);
    expect(fixture.approverUnits).toEqual([null, UNIT_1]);
  });

  it('depósito de unidade fora do acesso e de outra empresa → 404 igual ao inexistente; some da lista; o dono vê todas sem vínculo de unidade', async () => {
    const { send } = await buildFixture({ as: asCounters });
    const missing = await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('m1'), locationId: MISSING, blind: true });
    const hidden = await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('m2'), locationId: HIDDEN, blind: true });
    const foreign = await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('m3'), locationId: FOREIGN, blind: true });
    expect([missing.statusCode, errorCode(missing.body)]).toEqual([404, 'INVENTORY_LOCATION_NOT_FOUND']);
    expect(hidden.json().error).toEqual(missing.json().error);
    expect(foreign.json().error).toEqual(missing.json().error);
    // O dono (sem vínculo com a LOJA2) abre no depósito da LOJA2; para o estoquista ele não existe.
    const owned = await send('dono-1', 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('dono'), locationId: HIDDEN, blind: true });
    expect(owned.statusCode).toBe(201);
    const ownedId = owned.json().data.count.id;
    const notFound = await send(COUNTER, 'GET', `/api/inventory/v2/counts/${MISSING}`);
    expect([notFound.statusCode, errorCode(notFound.body)]).toEqual([404, 'INVENTORY_COUNT_NOT_FOUND']);
    for (const [method, url, payload] of [
      ['GET', `/api/inventory/v2/counts/${ownedId}`, undefined], ['POST', `/api/inventory/v2/counts/${ownedId}/items`, { items: [{ productId: P, qtyMilli: 1 }] }],
      ['POST', `/api/inventory/v2/counts/${ownedId}/close`, {}],
    ] as const) {
      const response = await send(COUNTER, method, url, payload);
      expect([response.statusCode, response.json().error], `${method} ${url}`).toEqual([404, notFound.json().error]);
    }
    expect((await send('admin-1', 'GET', `/api/inventory/v2/counts/${ownedId}/review`)).statusCode).toBe(404);
    expect((await send(COUNTER, 'GET', '/api/inventory/v2/counts')).json().data.items).toEqual([]);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/counts')).json().data.items.map((item: { id: string }) => item.id)).toEqual([ownedId]);
  });

  it('membro sem unidade não vê registro de unidade: lista só os inventários de depósitos sem unidade; o de unidade → 404', async () => {
    const { send } = await buildFixture({ as: asCounters, withoutUnit: ['contador-1'] });
    const store = (await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('loja'), locationId: STORE, blind: true })).json().data.count.id;
    const main = (await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('principal'), locationId: MAIN, blind: true })).json().data.count.id;
    const listed = await send('contador-1', 'GET', '/api/inventory/v2/counts');
    expect(listed.json().data.items.map((item: { id: string }) => item.id)).toEqual([main]);
    expect((await send('contador-1', 'GET', `/api/inventory/v2/counts/${store}`)).statusCode).toBe(404);
    expect((await send(COUNTER, 'GET', '/api/inventory/v2/counts')).json().data.items.map((item: { id: string }) => item.id).sort()).toEqual([main, store].sort());
  });

  it('corpo fora do formato → 400 depois do acesso; cancelar exige excluir e libera o depósito', async () => {
    const { send } = await buildFixture({ as: asCounters });
    expect((await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('x'), locationId: MAIN, blind: true, extra: 1 })).statusCode).toBe(400);
    expect((await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: 'curta', locationId: MAIN, blind: true })).statusCode).toBe(400);
    const id = (await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('cancela'), locationId: MAIN, blind: true })).json().data.count.id;
    expect((await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/items`, { items: [{ productId: P, qtyMilli: 1.5 }] })).statusCode).toBe(400);
    expect((await send(COUNTER, 'POST', `/api/inventory/v2/counts/${id}/cancel`, { reason: 'Engano' })).statusCode).toBe(403);
    const cancelled = await send('admin-1', 'POST', `/api/inventory/v2/counts/${id}/cancel`, { reason: 'Abrimos por engano' });
    expect([cancelled.statusCode, cancelled.json().data.count.status]).toEqual([201, 'cancelada']);
    expect((await send(COUNTER, 'POST', '/api/inventory/v2/counts', { idempotencyKey: KEY('de-novo'), locationId: MAIN, blind: true })).statusCode).toBe(201);
  });
});
