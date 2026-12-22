import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inventoryAnalyticsRouteAccess } from '../api/src/access-control/route-inventory/f5-indicadores.js';
import { InMemoryInventoryAnalyticsRepository, inMemoryInventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import { InMemoryStockLedgerRepository, StockLedgerService, canViewInventoryCost } from '../api/src/inventory/ledger/index.js';
import { registerInventoryAnalyticsRoutes } from '../api/src/plugins/inventory-analytics.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, presetAllows, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { InventoryAnalyticsPluginDependencies } from '../api/src/plugins/inventory-analytics.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F5-B7: rotas dos indicadores (/api/inventory/v2/analytics/{abc,turnover,replenishment}) no app de teste, com o razão em
 * memória. Pipeline: sessão → empresa → RBAC → perfil (403 ANTES de validar a consulta) → zod (400) → unidade do usuário
 * (depósito de unidade fora do acesso some; depósito pedido fora do alcance → 404 igual ao inexistente; só o DONO vê todas;
 * sem unidade = só depósitos sem unidade) → leitura. Só leitura: nada é gravado, nenhuma trilha. Custo só para quem pode
 * ver custo (R-F5-08). Antes da junção o teste registra o plugin à mão. Dados SINTETICOS.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const P1 = '10000000-0000-4000-8000-0000000000f1';
const P2 = '10000000-0000-4000-8000-0000000000f2';
const MAIN = '20000000-0000-4000-8000-0000000000f1';
const HIDDEN = '20000000-0000-4000-8000-0000000000f2';
const MISSING = '99999999-9999-4999-8999-999999999999';
const UNIT_1 = '11111111-1111-4111-8111-111111111111';
const UNIT_2 = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-18T12:00:00.000Z');
const ROUTES = ['/api/inventory/v2/analytics/abc', '/api/inventory/v2/analytics/turnover', '/api/inventory/v2/analytics/replenishment'];

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

/** Vendedor sem nenhuma concessão de estoque (perfil personalizado). */
const SELLER_WITHOUT_INVENTORY: EffectiveAccess = {
  profileId: 'test:vendedor-sem-estoque', profileName: 'Vendedor sem estoque', isOwner: false,
  grants: [{ resource: 'sales', actions: ['view', 'create'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};
/** Só vê o estoque: nunca recebe custo. */
const INVENTORY_VIEW_ONLY: EffectiveAccess = {
  profileId: 'test:so-estoque', profileName: 'Só estoque', isOwner: false,
  grants: [{ resource: 'inventory', actions: ['view'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

type BuildOptions = NonNullable<Parameters<typeof buildTestApp>[1]>;

async function buildFixture(options: { empty?: boolean; as?: Partial<Record<AccessTestMember, EffectiveAccess>> } = {}) {
  let instant = '2026-11-20T12:00:00.000Z';
  const ledgerRepository = new InMemoryStockLedgerRepository({ now: () => instant });
  ledgerRepository.seedProduct(scope, { productId: P1, name: 'Caneta SINTETICO' });
  ledgerRepository.seedProduct(scope, { productId: P2, name: 'Grampeador SINTETICO' });
  ledgerRepository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  ledgerRepository.seedLocation(scope, { id: HIDDEN, code: 'UN-LOJA2', businessUnitId: UNIT_2, isDefaultForSales: true });
  const ledger = new StockLedgerService<unknown>(ledgerRepository, { today: () => '2026-12-18' });
  let key = 0;
  const post = (kind: 'purchase_receipt' | 'sale_output', productId: string, locationId: string, qtyMilli: number, valueCents?: number) => ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', [{
    kind, productId, locationId, lotId: null, qtyMilli, ...(valueCents === undefined ? {} : { valueCents }), origin: { kind: 'teste', id: `o${key += 1}` }, effectKey: `b7-rota:${key}`, reason: 'SINTETICO',
  }]));
  await post('purchase_receipt', P1, MAIN, 10_000, 1_000);
  await post('purchase_receipt', P2, HIDDEN, 10_000, 5_000);
  instant = '2026-12-05T12:00:00.000Z';
  await post('sale_output', P1, MAIN, 4_000);
  await post('sale_output', P2, HIDDEN, 2_000);
  const repository = new InMemoryInventoryAnalyticsRepository(ledgerRepository);
  repository.setLimits(scope, P1, { minMilli: 8_000, maxMilli: 20_000 });
  const deps: InventoryAnalyticsPluginDependencies = { backend: inMemoryInventoryAnalyticsBackend(repository), now: () => NOW };
  const members = accessTestMemberData();
  // Todos na unidade 1; ninguém na unidade 2 (o dono vê todas por ser dono, mesmo sem vínculo).
  const businessUnitMemberships = ACCESS_TEST_MEMBER_IDS.map((actorId) => ({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_1, actorId, status: 'ACTIVE' as const }));
  const buildOptions: BuildOptions & { inventoryAnalytics?: InventoryAnalyticsPluginDependencies } = {
    ...members, membershipFallbackData: { ...members.membershipFallbackData, businessUnitMemberships }, inventoryAnalytics: deps,
  };
  const context = await buildTestApp({}, buildOptions);
  // Depois da junção, `buildTestApp` recebe `inventoryAnalytics` e registra as rotas; antes dela, o plugin é registrado aqui.
  if (!context.app.hasRoute({ method: 'GET', url: ROUTES[0]! })) await registerInventoryAnalyticsRoutes(context.app, deps);
  await context.app.ready();
  const reads = vi.spyOn(repository, 'productAggregates');
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = (request.actor?.id ?? '') as AccessTestMember;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return options.as?.[id] ?? preset(id);
  });
  fixtures.push({ close: () => context.close() });
  const get = (actor: AccessTestMember, url: string) => sendAs(context.app, actor, { method: 'GET', url });
  return { get, reads };
}

const PERIOD = 'from=2026-12-01&to=2026-12-10';

describe('F5-B7: /api/inventory/v2/analytics', () => {
  it('o fragmento de acesso cobre as três rotas com estoque: ver', () => {
    expect(inventoryAnalyticsRouteAccess.name).toBe('f5-indicadores');
    expect(Object.keys(inventoryAnalyticsRouteAccess.routes).sort()).toEqual(ROUTES.map((route) => `GET ${route}`).sort());
    for (const route of ROUTES) {
      expect(inventoryAnalyticsRouteAccess.routes[`GET ${route}`]).toMatchObject({ kind: 'profile', checks: [['inventory', 'view']], probe: 'deny' });
    }
  });

  it('perfil sem permissão recebe 403 antes de validar a consulta e antes de qualquer leitura', async () => {
    const { get, reads } = await buildFixture({ empty: true });
    for (const route of ROUTES) {
      for (const query of ['?lixo=1', `?locationId=${MISSING}`, '?from=31/12/2026']) {
        const response = await get('admin-1', `${route}${query}`);
        expect(response.statusCode, `${route}${query}`).toBe(403);
        expect(errorCode(response.body)).toMatch(/^ACCESS_/u);
      }
    }
    expect(reads).not.toHaveBeenCalled();
  });

  it('vendedor sem inventory recebe 403; cada perfil pronto: 403 sem estoque: ver, 200 com; valores só com custo (R-F5-08)', async () => {
    const custom = await buildFixture({ as: { 'vendedor-1': SELLER_WITHOUT_INVENTORY, 'leitura-1': INVENTORY_VIEW_ONLY } });
    for (const route of ROUTES) {
      const denied = await custom.get('vendedor-1', `${route}?${PERIOD}`);
      expect(denied.statusCode, route).toBe(403);
      expect(errorCode(denied.body)).toBe('ACCESS_ACTION_DENIED');
      const viewOnly = await custom.get('leitura-1', `${route}?${PERIOD}`);
      expect(viewOnly.statusCode, route).toBe(200);
      expect(viewOnly.json().data.costVisible, route).toBe(false);
      expect(viewOnly.body, route).not.toMatch(/Cents|cost(?!Visible)/u);
    }
    const { get } = await buildFixture();
    for (const member of ACCESS_TEST_MEMBER_IDS) {
      const response = await get(member, `/api/inventory/v2/analytics/abc?${PERIOD}`);
      if (!presetAllows(member, 'inventory', 'view')) {
        expect(response.statusCode, member).toBe(403);
        continue;
      }
      expect(response.statusCode, member).toBe(200);
      const canCost = canViewInventoryCost(preset(member));
      expect(response.json().data.costVisible, member).toBe(canCost);
      expect(response.json().data.basis, member).toBe(canCost ? 'valor' : 'quantidade');
      expect(/Cents/u.test(response.body), member).toBe(canCost);
    }
  });

  it('o dono vê todas as unidades; quem não é dono não vê a unidade fora do alcance', async () => {
    const { get } = await buildFixture();
    const owner = await get('dono-1', `/api/inventory/v2/analytics/abc?${PERIOD}`);
    // P2 (unidade 2) 1.000 de 1.400 → A; P1 começa em 71% do acumulado (< 80%) → A também.
    expect(owner.json().data.items.map((item: { productId: string; cls: string; sharePpm: number }) => [item.productId, item.cls, item.sharePpm]))
      .toEqual([[P2, 'A', 714_286], [P1, 'A', 285_714]]);
    expect(owner.json().data).toMatchObject({ source: 'razão de estoque', generatedAt: NOW.toISOString(), scope: { wholeCompany: true },
      period: { from: '2026-12-01', to: '2026-12-10', days: 10, timeZone: 'America/Sao_Paulo' }, page: 1, pageSize: 50, total: 2 });
    expect(owner.json().data.items[0]).toMatchObject({ consumedValueCents: 1_000, consumedQtyMilli: 2_000 });
    const admin = await get('admin-1', `/api/inventory/v2/analytics/abc?${PERIOD}`);
    expect(admin.json().data.items.map((item: { productId: string }) => item.productId)).toEqual([P1]);
    expect(admin.json().data.scope.wholeCompany).toBe(false);
    const turnover = await get('admin-1', `/api/inventory/v2/analytics/turnover?${PERIOD}`);
    expect(turnover.json().data).toMatchObject({ valueBasis: 'indisponivel_por_deposito' });
    expect(turnover.json().data.items).toEqual([expect.objectContaining({ productId: P1, consumedQtyMilli: 4_000, openingQtyMilli: 10_000, closingQtyMilli: 6_000, turnsByQuantity: '0.50', value: null })]);
    const replenishment = await get('dono-1', '/api/inventory/v2/analytics/replenishment?onlySuggested=true');
    expect(replenishment.json().data).toMatchObject({ limitsScope: 'empresa', total: 1 });
    expect(replenishment.json().data.items).toEqual([expect.objectContaining({ productId: P1, availableMilli: 6_000, suggestedMilli: 14_000, status: 'comprar' })]);
  });

  it('depósito fora do alcance, de outra empresa ou inexistente → 404 igual; o visível recorta', async () => {
    const { get } = await buildFixture();
    const hidden = await get('admin-1', `/api/inventory/v2/analytics/turnover?locationId=${HIDDEN}`);
    const missing = await get('admin-1', `/api/inventory/v2/analytics/turnover?locationId=${MISSING}`);
    for (const response of [hidden, missing]) {
      expect(response.statusCode).toBe(404);
      expect(errorCode(response.body)).toBe('INVENTORY_LOCATION_NOT_FOUND');
    }
    expect(hidden.json().error.message).toBe(missing.json().error.message);
    const owner = await get('dono-1', `/api/inventory/v2/analytics/abc?${PERIOD}&locationId=${HIDDEN}`);
    expect(owner.json().data.items.map((item: { productId: string }) => item.productId)).toEqual([P2]);
  });

  it('consulta fora do formato → 400; período impossível ou longo demais → 422 com mensagem em português', async () => {
    const { get } = await buildFixture();
    for (const query of ['?from=31/12/2026', '?extra=1', '?pageSize=0', '?pageSize=201', '?locationId=nao-e-uuid', '?basis=preco']) {
      expect((await get('dono-1', `/api/inventory/v2/analytics/abc${query}`)).statusCode, query).toBe(400);
    }
    expect((await get('dono-1', '/api/inventory/v2/analytics/replenishment?onlySuggested=talvez')).statusCode).toBe(400);
    expect((await get('dono-1', '/api/inventory/v2/analytics/turnover?basis=valor')).statusCode).toBe(400);
    for (const [query, code] of [['?from=2026-12-10&to=2026-12-01', 'INVENTORY_ANALYTICS_PERIOD_INVALID'], ['?from=2026-12-01&to=2026-12-19', 'INVENTORY_ANALYTICS_PERIOD_INVALID'],
      ['?from=2025-01-01&to=2026-12-10', 'INVENTORY_ANALYTICS_PERIOD_TOO_LONG']] as const) {
      const response = await get('dono-1', `/api/inventory/v2/analytics/turnover${query}`);
      expect(response.statusCode, query).toBe(422);
      expect(errorCode(response.body)).toBe(code);
      expect(response.json().error.message).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/iu);
    }
  });
});
