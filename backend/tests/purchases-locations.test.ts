import { afterEach, describe, expect, it, vi } from 'vitest';

import { purchasesRouteAccess } from '../api/src/access-control/route-inventory/f5-compras.js';
import { F5_OWN_SCOPE } from '../api/src/access-control/route-inventory/f5-own-scope.js';
import { inMemoryPurchaseBackend } from '../api/src/purchases/purchases.backend.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { BUYER, OWN_ONLY_BUYER, P, PURCHASE_OTHER_SCOPE, accessWith } from './helpers/purchase-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * FIX-O7 lote A (P-d item 6, servidor): depósitos para quem COMPRA, sem exigir `inventory.view`.
 *   GET /api/purchases/locations   compras: ver   { items: [{ id, code, name, businessUnitId }] }
 * Só depósitos ATIVOS da empresa da sessão; unidade de negócio: o dono vê todas; os outros, os depósitos sem unidade e os das
 * suas unidades (lista vazia de unidades = só os sem unidade; nunca "sem filtro"). Sem saldo nem custo. Cadastro de trabalho:
 * quem só compra "os seus" também escolhe o depósito do próprio pedido. Dados SINTETICOS.
 */
const URL = '/api/purchases/locations';
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER_UNIT = 'd0000000-0000-4000-8000-000000000002';
const OTHER_UNIT_LOCATION = 'c0000000-0000-4000-8000-000000000004';
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const ACCESS: Record<string, EffectiveAccess> = {
  'dono-1': OWNER,
  'admin-1': BUYER,
  'financeiro-1': BUYER,
  'vendedor-1': OWN_ONLY_BUYER,
  'leitura-1': accessWith(['view']),
  // Estoque sem compras: não usa esta rota (a dele é /api/inventory/v2/locations).
  'contador-1': { ...EMPTY_ACCESS, grants: [{ resource: 'inventory', actions: ['view'], ownOnly: false }] },
  'atendente-1': EMPTY_ACCESS,
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture() {
  const backend = inMemoryPurchaseBackend();
  backend.references
    .addLocation(SCOPE, { id: P.location, code: 'PRINCIPAL', name: 'Depósito principal SINTETICO' })
    .addLocation(SCOPE, { id: P.unitLocation, code: 'LOJA1', name: 'Depósito da loja 1 SINTETICO', businessUnitId: P.unit })
    .addLocation(SCOPE, { id: OTHER_UNIT_LOCATION, code: 'LOJA2', name: 'Depósito da loja 2 SINTETICO', businessUnitId: OTHER_UNIT })
    .addLocation(SCOPE, { id: P.inactiveLocation, code: 'VELHO', name: 'Depósito desativado SINTETICO', active: false })
    .addLocation(PURCHASE_OTHER_SCOPE, { id: P.otherCompanyLocation, code: 'B', name: 'Depósito da B SINTETICO' });
  const members = accessTestMemberData();
  // Todos na unidade P.unit, menos o financeiro-1 (sem unidade) e o dono (vê todas sem vínculo).
  const businessUnitMemberships = ACCESS_TEST_MEMBER_IDS.filter((actorId) => actorId !== 'financeiro-1' && actorId !== 'dono-1')
    .map((actorId) => ({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: P.unit, actorId, status: 'ACTIVE' as const }));
  const context = await buildTestApp({}, {
    ...members, membershipFallbackData: { ...members.membershipFallbackData, businessUnitMemberships }, purchases: { backend },
  });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const access = ACCESS[request.actor?.id ?? ''];
    if (!access) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? ''}`);
    return access;
  });
  const transaction = vi.spyOn(backend, 'transaction');
  fixtures.push({ close: () => context.close() });
  return { app: context.app, transaction, send: (actor: string, url = URL) => sendAs(context.app, actor, { method: 'GET', url }) };
}

const items = (response: { body: string }) => JSON.parse(response.body).data.items as Array<Record<string, unknown>>;

describe('FIX-O7 (P-d): GET /api/purchases/locations', { timeout: 60_000 }, () => {
  it('rota registrada, decisão compras: ver no fragmento f5-compras e escopo "cadastro"', async () => {
    const { app } = await buildFixture();
    expect(app.routePolicyInventory.some((route) => route.method === 'GET' && route.path === URL)).toBe(true);
    expect(purchasesRouteAccess.routes[`GET ${URL}`]).toMatchObject({ kind: 'profile', checks: [['purchases', 'view']], probe: 'deny' });
    expect(F5_OWN_SCOPE[`GET ${URL}`]).toBe('cadastro');
  });

  it('sem compras: 403 antes de qualquer leitura (mesmo com estoque: ver)', async () => {
    const { send, transaction } = await buildFixture();
    for (const actor of ['atendente-1', 'contador-1']) {
      const denied = await send(actor);
      expect([denied.statusCode, errorCode(denied.body)], actor).toEqual([403, 'ACCESS_ACTION_DENIED']);
      const strict = await send(actor, `${URL}?lixo=1`);
      expect(strict.statusCode, `${actor} com consulta inválida`).toBe(403);
    }
    expect(transaction).not.toHaveBeenCalled();
  });

  it('membro da unidade: sem unidade + a sua unidade, só ativos, ordenados (sem unidade primeiro, código, id); só id, code, name e businessUnitId', async () => {
    const { send } = await buildFixture();
    const response = await send('admin-1');
    expect(response.statusCode).toBe(200);
    expect(items(response)).toEqual([
      { id: P.location, code: 'PRINCIPAL', name: 'Depósito principal SINTETICO', businessUnitId: null },
      { id: P.unitLocation, code: 'LOJA1', name: 'Depósito da loja 1 SINTETICO', businessUnitId: P.unit },
    ]);
  });

  it('membro sem unidade só vê o depósito sem unidade (lista vazia de unidades ≠ sem filtro); o dono vê todas as unidades', async () => {
    const { send } = await buildFixture();
    expect(items(await send('financeiro-1')).map((item) => item.id)).toEqual([P.location]);
    expect(items(await send('dono-1')).map((item) => item.id)).toEqual([P.location, P.unitLocation, OTHER_UNIT_LOCATION]);
  });

  it('"só os seus" em compras também vê (cadastro de trabalho para o próprio pedido); somente leitura vê; outra empresa nunca aparece', async () => {
    const { send } = await buildFixture();
    for (const actor of ['vendedor-1', 'leitura-1']) {
      const response = await send(actor);
      expect(response.statusCode, actor).toBe(200);
      expect(items(response).map((item) => item.id), actor).toEqual([P.location, P.unitLocation]);
    }
    expect(JSON.stringify(items(await send('dono-1')))).not.toContain(P.otherCompanyLocation);
  });

  it('consulta desconhecida → 400 (quem pode ver)', async () => {
    const { send } = await buildFixture();
    const response = await send('admin-1', `${URL}?saldo=1`);
    expect([response.statusCode, errorCode(response.body)]).toEqual([400, 'VALIDATION_ERROR']);
  });
});
