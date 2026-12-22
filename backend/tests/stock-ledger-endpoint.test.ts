import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inventoryLedgerRouteAccess } from '../api/src/access-control/route-inventory/f5-estoque.js';
import { InMemoryStockLedgerRepository, canViewInventoryCost } from '../api/src/inventory/ledger/index.js';
import { inMemoryInventoryV2Backend } from '../api/src/plugins/inventory-v2.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, presetAllows, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F5-B2: API v2 do estoque (razão em memória) no app de teste. Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do
 * corpo) → zod (400) → unidade do usuário → razão com a trilha na mesma transação. Custo só para quem pode ver (R-F5-08).
 * Depois da junção da onda 2, o app de teste registra o plugin (opção `inventoryV2` do `buildTestApp`). Dados SINTETICOS.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const P = '10000000-0000-4000-8000-000000000001';
const MAIN = '20000000-0000-4000-8000-000000000001';
const STORE = '20000000-0000-4000-8000-000000000002';
const HIDDEN = '20000000-0000-4000-8000-000000000003';
const UNIT_1 = '11111111-1111-4111-8111-111111111111';
const UNIT_2 = '22222222-2222-4222-8222-222222222222';
const KEY = (label: string) => `chave-idempotencia-${label}-0123456789`;

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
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

async function buildFixture(options: { empty?: boolean; ownerUnits?: boolean } = {}) {
  const repository = new InMemoryStockLedgerRepository();
  repository.seedProduct(scope, { productId: P, name: 'Caneta azul' });
  repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  repository.seedLocation(scope, { id: STORE, code: 'UN-LOJA1', businessUnitId: UNIT_1, isDefaultForSales: true });
  repository.seedLocation(scope, { id: HIDDEN, code: 'UN-LOJA2', businessUnitId: UNIT_2, isDefaultForSales: true });
  repository.seedLocation({ tenantId: ACCESS_TEST_TENANT, companyId: 'outra-empresa' }, { id: '20000000-0000-4000-8000-0000000000ff', code: 'PRINCIPAL' });
  const backend = inMemoryInventoryV2Backend(repository);
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const members = accessTestMemberData();
  const businessUnitMemberships = [
    ...ACCESS_TEST_MEMBER_IDS.map((actorId) => ({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_1, actorId, status: 'ACTIVE' as const })),
    { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_2, actorId: 'dono-1', status: 'ACTIVE' as const },
  ].filter((row) => options.ownerUnits !== false || row.actorId !== 'dono-1'); // FIX-F5-O3 (M5): dono sem vínculo de unidade
  const context = await buildTestApp({}, { ...members, membershipFallbackData: { ...members.membershipFallbackData, businessUnitMemberships }, inventoryV2: { backend, audit } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, repository, events, send };
}

const entryBody = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: KEY('entrada'), kind: 'entry', productId: P, locationId: MAIN, qtyMilli: 10_000, valueCents: 12_000, reason: 'Compra SINTETICO', ...overrides,
});

describe('F5-B2: /api/inventory/v2 (razão)', () => {
  it('o fragmento de acesso cobre as seis rotas com a ação certa', () => {
    expect(Object.keys(inventoryLedgerRouteAccess.routes).sort()).toEqual([
      'GET /api/inventory/v2/balances', 'GET /api/inventory/v2/movements', 'GET /api/inventory/v2/movements/:id/reverse-preview',
      'POST /api/inventory/v2/movements', 'POST /api/inventory/v2/movements/:id/reverse', 'POST /api/inventory/v2/reconciliation',
    ]);
    expect(inventoryLedgerRouteAccess.routes['POST /api/inventory/v2/movements']).toMatchObject({ kind: 'profile', checks: [['inventory', 'create']], probe: 'deny' });
    expect(inventoryLedgerRouteAccess.routes['POST /api/inventory/v2/movements/:id/reverse']).toMatchObject({ checks: [['inventory', 'approve']] });
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo (corpo inválido não vira 400)', async () => {
    const { send } = await buildFixture({ empty: true });
    for (const [method, url] of [['GET', '/api/inventory/v2/balances'], ['GET', '/api/inventory/v2/movements'], ['POST', '/api/inventory/v2/movements'],
      ['GET', `/api/inventory/v2/movements/${P}/reverse-preview`], ['POST', `/api/inventory/v2/movements/${P}/reverse`], ['POST', '/api/inventory/v2/reconciliation']] as const) {
      const response = await send('admin-1', method, url, method === 'POST' ? { lixo: true } : undefined);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(errorCode(response.body)).toMatch(/^ACCESS_/u);
    }
  });

  it('entrada (custo obrigatório) → 201; mesma chave e corpo → 200 repetido; outro corpo → 409; trilha na mesma transação', async () => {
    const { send, events, repository } = await buildFixture();
    expect((await send('dono-1', 'POST', '/api/inventory/v2/movements', entryBody({ valueCents: undefined }))).statusCode).toBe(422);
    const created = await send('dono-1', 'POST', '/api/inventory/v2/movements', entryBody());
    expect(created.statusCode).toBe(201);
    expect(created.json().data.movements[0]).toMatchObject({ kind: 'entry', qtyMilli: 10_000, valueCents: 12_000, replayed: false });
    const again = await send('dono-1', 'POST', '/api/inventory/v2/movements', entryBody({ reason: 'outro texto' }));
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toMatchObject({ replayed: true });
    const conflict = await send('dono-1', 'POST', '/api/inventory/v2/movements', entryBody({ qtyMilli: 9_000 }));
    expect(conflict.statusCode).toBe(409);
    expect(errorCode(conflict.body)).toBe('INVENTORY_IDEMPOTENCY_CONFLICT');
    expect(events.filter((event) => event.action === 'inventory.movement.create')).toHaveLength(1);
    expect(repository.movements(scope)).toHaveLength(1);
    expect((await send('dono-1', 'POST', '/api/inventory/v2/movements', { ...entryBody(), extra: 1 })).statusCode).toBe(400);
  });

  it('saída acima do disponível → 409 em português, nada gravado; depósito de unidade fora do acesso ou de outra empresa → 404', async () => {
    const { send, repository } = await buildFixture();
    await send('dono-1', 'POST', '/api/inventory/v2/movements', entryBody({ qtyMilli: 3_000 }));
    const short = await send('admin-1', 'POST', '/api/inventory/v2/movements', { idempotencyKey: KEY('saida'), kind: 'output', productId: P, locationId: MAIN, qtyMilli: 5_000, reason: 'Perda' });
    expect(short.statusCode).toBe(409);
    expect(short.json().error).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    expect(short.json().error.message).toContain('disponível 3,000');
    expect(repository.movements(scope)).toHaveLength(1);
    for (const locationId of [HIDDEN, '20000000-0000-4000-8000-0000000000ff']) {
      const response = await send('admin-1', 'POST', '/api/inventory/v2/movements', entryBody({ idempotencyKey: KEY(`fora-${locationId.slice(-2)}`), locationId }));
      expect(response.statusCode, locationId).toBe(404);
      expect(errorCode(response.body)).toBe('INVENTORY_LOCATION_NOT_FOUND');
    }
  });

  it('FIX-F5-O3 (M5): dono SEM vínculo de unidade lança e vê o depósito de unidade (o dono vê todas as unidades)', async () => {
    const { send } = await buildFixture({ ownerUnits: false });
    const created = await send('dono-1', 'POST', '/api/inventory/v2/movements', entryBody({ idempotencyKey: KEY('dono-unidade'), locationId: HIDDEN }));
    expect(created.statusCode).toBe(201);
    const balances = await send('dono-1', 'GET', '/api/inventory/v2/balances');
    expect(balances.json().data.items.map((item: { locationId: string }) => item.locationId)).toContain(HIDDEN);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/movements')).json().data.items).toHaveLength(1);
    // Quem não é dono e não tem a unidade 2: o depósito dela continua 404.
    const denied = await send('admin-1', 'POST', '/api/inventory/v2/movements', entryBody({ idempotencyKey: KEY('admin-unidade'), locationId: HIDDEN }));
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([404, 'INVENTORY_LOCATION_NOT_FOUND']);
  });

  it('saldos e extrato: custo só para quem pode ver custo (R-F5-08); quantidade para todos com estoque: ver', async () => {
    const { send } = await buildFixture();
    await send('dono-1', 'POST', '/api/inventory/v2/movements', entryBody());
    for (const member of ACCESS_TEST_MEMBER_IDS) {
      const balances = await send(member, 'GET', '/api/inventory/v2/balances');
      if (!presetAllows(member, 'inventory', 'view')) {
        expect(balances.statusCode, member).toBe(403);
        continue;
      }
      expect(balances.statusCode, member).toBe(200);
      const canCost = canViewInventoryCost(preset(member));
      const data = balances.json().data;
      expect(data.costVisible, member).toBe(canCost);
      expect(data.items[0], member).toMatchObject({ locationCode: 'PRINCIPAL', onHandMilli: 10_000, availableMilli: 10_000 });
      expect('stockValueCents' in data.items[0], member).toBe(canCost);
      const kardex = (await send(member, 'GET', '/api/inventory/v2/movements')).json().data;
      expect('valueCents' in kardex.items[0], member).toBe(canCost);
      if (canCost) expect(kardex.items[0]).toMatchObject({ valueCents: 12_000, averageUnitCost: '12.0000' });
    }
  });

  it('extrato mais recente primeiro (instante e id) com cursor estável', async () => {
    const { send } = await buildFixture();
    for (let index = 0; index < 3; index += 1) await send('dono-1', 'POST', '/api/inventory/v2/movements', entryBody({ idempotencyKey: KEY(`e${index}`), qtyMilli: 1_000 + index }));
    const page1 = (await send('dono-1', 'GET', '/api/inventory/v2/movements?limit=2')).json().data;
    expect(page1.items.map((item: { inQtyMilli: number }) => item.inQtyMilli)).toEqual([1_002, 1_001]);
    const page2 = (await send('dono-1', 'GET', `/api/inventory/v2/movements?limit=2&cursor=${page1.nextCursor}`)).json().data;
    expect(page2.items.map((item: { inQtyMilli: number }) => item.inQtyMilli)).toEqual([1_000]);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/movements?cursor=lixo')).statusCode).toBe(422);
  });

  it('estorno manual: prévia (valor estimado fora do hash) → confirma; prévia velha → 409; repetir → 200; estorno de estorno → 409', async () => {
    const { send, events } = await buildFixture();
    const created = (await send('dono-1', 'POST', '/api/inventory/v2/movements', { idempotencyKey: KEY('s0'), kind: 'entry', productId: P, locationId: MAIN, qtyMilli: 4_000, valueCents: 4_000, reason: 'Compra' })).json();
    const out = (await send('dono-1', 'POST', '/api/inventory/v2/movements', { idempotencyKey: KEY('s1'), kind: 'output', productId: P, locationId: MAIN, qtyMilli: 1_000, reason: 'Perda' })).json();
    const id = out.data.movements[0].id;
    expect(created.data.movements[0].valueCents).toBe(4_000);
    const preview = (await send('dono-1', 'GET', `/api/inventory/v2/movements/${id}/reverse-preview`)).json().data;
    expect(preview).toMatchObject({ direction: 'in', qtyMilli: 1_000, estimatedValueCents: 1_000, estimated: true });
    expect((await send('dono-1', 'POST', `/api/inventory/v2/movements/${id}/reverse`, { idempotencyKey: KEY('r0'), previewHash: '0'.repeat(64), reason: 'Lançado errado' })).statusCode).toBe(409);
    const confirmed = await send('dono-1', 'POST', `/api/inventory/v2/movements/${id}/reverse`, { idempotencyKey: KEY('r1'), previewHash: preview.previewHash, reason: 'Lançado errado' });
    expect(confirmed.statusCode).toBe(201);
    expect(confirmed.json().data.movements[0]).toMatchObject({ kind: 'adjustment', qtyMilli: 1_000, valueCents: 1_000 });
    const repeat = await send('dono-1', 'POST', `/api/inventory/v2/movements/${id}/reverse`, { idempotencyKey: KEY('r1'), previewHash: preview.previewHash, reason: 'Lançado errado' });
    expect(repeat.statusCode).toBe(200);
    expect(events.filter((event) => event.action === 'inventory.movement.reverse')).toHaveLength(1);
    const reversalId = confirmed.json().data.movements[0].id;
    expect(errorCode((await send('dono-1', 'GET', `/api/inventory/v2/movements/${reversalId}/reverse-preview`)).body)).toBe('INVENTORY_MOVEMENT_NOT_REVERSIBLE');
  });

  it('conferência pela rota interna: sem divergência e sem corrigir', async () => {
    const { send } = await buildFixture();
    await send('dono-1', 'POST', '/api/inventory/v2/movements', entryBody());
    const response = await send('dono-1', 'POST', '/api/inventory/v2/reconciliation');
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({ divergences: [], corrected: false });
  });
});
