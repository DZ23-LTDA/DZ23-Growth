import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inventoryLotsRouteAccess } from '../api/src/access-control/route-inventory/f5-lotes.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { InMemoryLotRepository, runExpiryAlerts } from '../api/src/inventory/lots/index.js';
import { inMemoryInventoryLotsBackend } from '../api/src/plugins/inventory-lots.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, presetAllows, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F5-B3: rotas dos lotes (/api/inventory/v2/lots) no app de teste, com o razão e os lotes em memória. Pipeline: sessão →
 * empresa → RBAC → perfil (403 ANTES do corpo) → zod (400) → unidade do usuário → serviço com a trilha na mesma transação.
 * Até a junção, o teste registra o plugin à mão (o `buildTestApp` ganha a opção na junção). Dados SINTETICOS.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const other = { tenantId: ACCESS_TEST_TENANT, companyId: 'outra-empresa' };
const P = '10000000-0000-4000-8000-0000000000d3';
const MAIN = '20000000-0000-4000-8000-0000000000d3';
const HIDDEN = '20000000-0000-4000-8000-0000000000d4';
const UNIT_1 = '11111111-1111-4111-8111-111111111111';
const UNIT_2 = '22222222-2222-4222-8222-222222222222';
const TODAY = '2027-01-11';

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
  const ledgerRepository = new InMemoryStockLedgerRepository();
  for (const each of [scope, other]) {
    ledgerRepository.seedProduct(each, { productId: P, name: 'Iogurte natural', tracksLots: true, tracksExpiry: true });
    ledgerRepository.seedLocation(each, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  }
  ledgerRepository.seedLocation(scope, { id: HIDDEN, code: 'UN-LOJA2', businessUnitId: UNIT_2, isDefaultForSales: true });
  const ledger = new StockLedgerService<unknown>(ledgerRepository, { today: () => TODAY });
  const lots = new InMemoryLotRepository(ledgerRepository);
  let key = 0;
  const entry = async (where: typeof scope, locationId: string, code: string, expiresOn: string, qtyMilli: number) => ledgerRepository.transaction((tx) => ledger.post(tx, where, 'teste', [{
    kind: 'entry', productId: P, locationId, lotId: null, newLot: { code, expiresOn }, qtyMilli, valueCents: qtyMilli,
    origin: { kind: 'estoque_manual', id: `e-${key += 1}` }, effectKey: `teste-b3-rota:${key}`, reason: 'Entrada SINTETICO',
  }]));
  await entry(scope, MAIN, 'L-FEV', '2027-02-01', 2_000);
  await entry(scope, HIDDEN, 'L-JAN', '2027-01-15', 1_000);
  await entry(other, MAIN, 'L-OUTRA', '2027-01-15', 1_000);
  await runExpiryAlerts({ repository: lots, transaction: (_s, work) => lots.transaction(work), audit: async () => undefined }, scope, TODAY);
  const backend = inMemoryInventoryLotsBackend(lots);
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const members = accessTestMemberData();
  // FIX-F5-O3 (M5): `ownerUnits: false` tira TODA linha de vínculo de unidade do dono (ele vê as unidades por ser dono).
  const businessUnitMemberships = [
    ...ACCESS_TEST_MEMBER_IDS.map((actorId) => ({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_1, actorId, status: 'ACTIVE' as const })),
    { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_2, actorId: 'dono-1', status: 'ACTIVE' as const },
  ].filter((row) => options.ownerUnits !== false || row.actorId !== 'dono-1');
  // Junção O3: o app de teste registra as rotas da B3 pela opção `inventoryLots`.
  const context = await buildTestApp({}, { ...members, membershipFallbackData: { ...members.membershipFallbackData, businessUnitMemberships }, inventoryLots: { backend, audit, today: () => TODAY } });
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
  const lotIdOf = (where: typeof scope, code: string) => ledgerRepository.lotRows(where).find((lot) => lot.code === code)!.id;
  return { send, events, lotIdOf, lots };
}

describe('F5-B3: /api/inventory/v2/lots', () => {
  it('o fragmento de acesso cobre as três rotas com a ação certa', () => {
    expect(Object.keys(inventoryLotsRouteAccess.routes).sort()).toEqual([
      'GET /api/inventory/v2/lots', 'GET /api/inventory/v2/lots/expiry-alerts', 'PATCH /api/inventory/v2/lots/:id',
    ]);
    expect(inventoryLotsRouteAccess.name).toBe('f5-lotes');
    expect(inventoryLotsRouteAccess.routes['GET /api/inventory/v2/lots']).toMatchObject({ kind: 'profile', checks: [['inventory', 'view']], probe: 'deny' });
    expect(inventoryLotsRouteAccess.routes['PATCH /api/inventory/v2/lots/:id']).toMatchObject({ checks: [['inventory', 'edit']] });
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo (corpo inválido não vira 400) e antes de revelar existência', async () => {
    const { send } = await buildFixture({ empty: true });
    for (const [method, url, body] of [['GET', '/api/inventory/v2/lots?lixo=1', undefined], ['GET', '/api/inventory/v2/lots/expiry-alerts', undefined],
      ['PATCH', `/api/inventory/v2/lots/${P}`, { lixo: true }], ['PATCH', '/api/inventory/v2/lots/nao-e-uuid', { lixo: true }]] as const) {
      const response = await send('admin-1', method, url, body);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(errorCode(response.body)).toMatch(/^ACCESS_/u);
    }
  });

  it('lista em ordem de validade só com depósitos visíveis; quem não tem estoque: ver recebe 403', async () => {
    const { send } = await buildFixture();
    const owner = await send('dono-1', 'GET', '/api/inventory/v2/lots');
    expect(owner.statusCode).toBe(200);
    expect(owner.json().data.items.map((item: { code: string; locationId: string; expired: boolean }) => [item.code, item.locationId, item.expired]))
      .toEqual([['L-JAN', HIDDEN, false], ['L-FEV', MAIN, false]]);
    expect(owner.json().data).toMatchObject({ total: 2, page: 1, pageSize: 50 });
    expect(JSON.stringify(owner.json().data)).not.toMatch(/value|cost|Cents/iu);
    for (const member of ACCESS_TEST_MEMBER_IDS.filter((id) => id !== 'dono-1')) {
      const response = await send(member, 'GET', '/api/inventory/v2/lots');
      if (!presetAllows(member, 'inventory', 'view')) {
        expect(response.statusCode, member).toBe(403);
        continue;
      }
      expect(response.statusCode, member).toBe(200);
      // Unidade 2 fora do acesso: o lote dela some.
      expect(response.json().data.items.map((item: { code: string }) => item.code), member).toEqual(['L-FEV']);
    }
    expect((await send('dono-1', 'GET', '/api/inventory/v2/lots?expiringBefore=2027-01-31')).json().data.items).toHaveLength(1);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/lots?expiringBefore=31/01/2027')).statusCode).toBe(400);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/lots?extra=1')).statusCode).toBe(400);
  });

  it('sino: alerta de validade do lote visível; depósito fora do acesso não aparece', async () => {
    const { send } = await buildFixture();
    const owner = await send('dono-1', 'GET', '/api/inventory/v2/lots/expiry-alerts');
    expect(owner.statusCode).toBe(200);
    expect(owner.json().data.count).toBe(2);
    expect(owner.json().data.alerts.map((alert: { lotCode: string; thresholdDays: number }) => [alert.lotCode, alert.thresholdDays])).toEqual([['L-JAN', 7], ['L-FEV', 30]]);
    expect(owner.json().data.alerts[0]).toMatchObject({ thresholdDays: 7, daysLeft: 4, title: 'Lote L-JAN de Iogurte natural vence em 4 dias', onHandMilli: 1_000 });
    // Unidade 2 fora do acesso: o L-JAN (só no depósito dela) some do sino.
    const admin = await send('admin-1', 'GET', '/api/inventory/v2/lots/expiry-alerts?limit=5');
    expect(admin.statusCode).toBe(200);
    expect(admin.json().data.count).toBe(1);
    expect(admin.json().data.alerts.map((alert: { lotCode: string }) => alert.lotCode)).toEqual(['L-FEV']);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/lots/expiry-alerts?limit=0')).statusCode).toBe(400);
  });

  it('corrige o lote (estoque: editar) com a trilha; validade travada → 409; lote de outra empresa → 404 igual ao inexistente', async () => {
    const { send, events, lotIdOf } = await buildFixture();
    const id = lotIdOf(scope, 'L-FEV');
    const ok = await send('dono-1', 'PATCH', `/api/inventory/v2/lots/${id}`, { manufacturedOn: '2026-12-01' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.lot).toMatchObject({ id, code: 'L-FEV', manufacturedOn: '2026-12-01', expiresOn: '2027-02-01' });
    expect(events).toEqual([expect.objectContaining({ action: 'inventory.lot.update', resource: 'inventory_lots', recordId: id })]);
    const locked = await send('dono-1', 'PATCH', `/api/inventory/v2/lots/${id}`, { expiresOn: '2027-03-01' });
    expect(locked.statusCode).toBe(409);
    expect(locked.json().error.code).toBe('INVENTORY_LOT_EXPIRY_LOCKED');
    expect(locked.json().error.message).toContain('não muda depois do primeiro movimento');
    for (const target of [lotIdOf(other, 'L-OUTRA'), '40000000-0000-4000-8000-0000000000ff']) {
      const response = await send('dono-1', 'PATCH', `/api/inventory/v2/lots/${target}`, { manufacturedOn: '2026-12-01' });
      expect(response.statusCode, target).toBe(404);
      expect(errorCode(response.body)).toBe('INVENTORY_LOT_NOT_FOUND');
    }
    expect((await send('dono-1', 'PATCH', `/api/inventory/v2/lots/${id}`, {})).statusCode).toBe(400);
    expect((await send('dono-1', 'PATCH', `/api/inventory/v2/lots/${id}`, { code: 'L-X' })).statusCode).toBe(400);
    const denied = ACCESS_TEST_MEMBER_IDS.filter((member) => !presetAllows(member, 'inventory', 'edit'));
    expect(denied.length).toBeGreaterThan(0);
    for (const member of denied) expect((await send(member, 'PATCH', `/api/inventory/v2/lots/${id}`, { manufacturedOn: '2026-12-02' })).statusCode, member).toBe(403);
    expect(events).toHaveLength(1);
  });

  it('FIX-F5-O3 (M4): lote com saldo só em depósito de unidade fora do acesso → 404 igual ao inexistente, sem trilha; o visível corrige', async () => {
    const { send, events, lotIdOf } = await buildFixture();
    expect(presetAllows('admin-1', 'inventory', 'edit')).toBe(true);
    const hidden = await send('admin-1', 'PATCH', `/api/inventory/v2/lots/${lotIdOf(scope, 'L-JAN')}`, { manufacturedOn: '2026-12-01' });
    expect(hidden.statusCode).toBe(404);
    expect(errorCode(hidden.body)).toBe('INVENTORY_LOT_NOT_FOUND');
    expect(hidden.json().error.message).toBe((await send('admin-1', 'PATCH', '/api/inventory/v2/lots/40000000-0000-4000-8000-0000000000ff', { manufacturedOn: '2026-12-01' })).json().error.message);
    expect(events).toEqual([]);
    const visible = await send('admin-1', 'PATCH', `/api/inventory/v2/lots/${lotIdOf(scope, 'L-FEV')}`, { manufacturedOn: '2026-12-01' });
    expect(visible.statusCode).toBe(200);
    // O dono corrige o lote da unidade 2 (vê todas as unidades).
    expect((await send('dono-1', 'PATCH', `/api/inventory/v2/lots/${lotIdOf(scope, 'L-JAN')}`, { manufacturedOn: '2026-12-01' })).statusCode).toBe(200);
    expect(events.map((event) => event.recordId)).toEqual([lotIdOf(scope, 'L-FEV'), lotIdOf(scope, 'L-JAN')]);
  });

  it('FIX-F5-O3 (M5): dono SEM linha de vínculo de unidade vê, no sino e na lista, o lote do depósito de unidade e o corrige', async () => {
    const { send, lotIdOf } = await buildFixture({ ownerUnits: false });
    const list = await send('dono-1', 'GET', '/api/inventory/v2/lots');
    expect(list.statusCode).toBe(200);
    expect(list.json().data.items.map((item: { code: string }) => item.code)).toEqual(['L-JAN', 'L-FEV']);
    expect((await send('dono-1', 'GET', '/api/inventory/v2/lots/expiry-alerts')).json().data.count).toBe(2);
    expect((await send('dono-1', 'PATCH', `/api/inventory/v2/lots/${lotIdOf(scope, 'L-JAN')}`, { manufacturedOn: '2026-12-01' })).statusCode).toBe(200);
    // Quem não é dono continua só com a unidade dele.
    expect((await send('admin-1', 'GET', '/api/inventory/v2/lots')).json().data.items.map((item: { code: string }) => item.code)).toEqual(['L-FEV']);
  });
});
