import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { canViewCatalogCost, canViewInventoryCost } from '../api/src/inventory/ledger/cost-visibility.js';
import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import { inMemoryInventoryV2Backend } from '../api/src/plugins/inventory-v2.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F5-J2E (Ruling R-F5-20, ADR-0007 §2.3): na R-F5-08, a leitura do financeiro (`finance_payables.view`,
 * `finance_receivables.view`, `bank_accounts.view`) só dá acesso a custo quando a concessão NÃO é "só os seus". O vendedor
 * pronto tem `finance_receivables.view` "só os seus" e por isso deixa de receber custo em TODAS as rotas do estoque e do
 * catálogo (regra única `canViewInventoryCost`, da qual `canViewCatalogCost` depende).
 *   - continuam vendo: dono, `products.edit` (só catálogo), `inventory.edit`, `purchases.view` e o financeiro sem "só os seus";
 *   - não veem: o vendedor e qualquer perfil próprio cuja leitura do financeiro seja toda "só os seus".
 * Rota de prova do estoque: `GET /api/inventory/v2/balances` e `GET /api/inventory/v2/movements` (as outras rotas usam a mesma
 * função, provado nos testes de cada uma). Catálogo pela rota: `catalog-cost-visibility.test.ts`. Dados SINTETICOS.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const P = '10000000-0000-4000-8000-0000000000e2';
const MAIN = '20000000-0000-4000-8000-0000000000e2';
const UNIT_1 = '11111111-1111-4111-8111-111111111111';

const grant = (resource: AccessGrant['resource'], actions: AccessGrant['actions'], ownOnly = false): AccessGrant => ({ resource, actions, ownOnly });

function presetAccess(key: PresetProfileKey): Pick<EffectiveAccess, 'isOwner' | 'grants'> {
  const profile = PRESET_PROFILES[key];
  return { isOwner: profile.isOwner, grants: profile.grants.map((item) => ({ resource: item.resource, actions: [...item.actions], ownOnly: item.ownOnly })) };
}

/** Perfis próprios: estoque só ver + a concessão que está sendo provada. */
const CUSTOM: Record<string, AccessGrant[]> = {
  'estoque-edita': [grant('inventory', ['view', 'edit'])],
  'compras-ve': [grant('inventory', ['view']), grant('purchases', ['view'])],
  'compras-ve-proprios': [grant('inventory', ['view']), grant('purchases', ['view'], true)],
  'receber-ve': [grant('inventory', ['view']), grant('finance_receivables', ['view'])],
  'pagar-ve': [grant('inventory', ['view']), grant('finance_payables', ['view'])],
  'bancos-ve': [grant('inventory', ['view']), grant('bank_accounts', ['view'])],
  'receber-proprios': [grant('inventory', ['view']), grant('finance_receivables', ['view'], true)],
  'financeiro-todo-proprio': [
    grant('inventory', ['view']), grant('finance_receivables', ['view', 'create', 'edit'], true),
    grant('finance_payables', ['view', 'create', 'edit'], true), grant('bank_accounts', ['view'], true),
  ],
  // Mistura: um "só os seus" não apaga a concessão inteira de outro recurso.
  'receber-proprios-pagar-todos': [grant('inventory', ['view']), grant('finance_receivables', ['view'], true), grant('finance_payables', ['view'])],
  'produtos-edita': [grant('products', ['view', 'edit'])],
  'produtos-edita-proprios-e-receber-proprios': [grant('products', ['view', 'edit'], true), grant('finance_receivables', ['view'], true)],
};
const custom = (name: string) => ({ isOwner: false, grants: CUSTOM[name]! });

describe('F5-J2E (R-F5-20): concessão "só os seus" do financeiro não dá custo', () => {
  it('vendedor pronto (finance_receivables.view só os seus) não vê custo no estoque nem no catálogo', () => {
    const vendedor = presetAccess('vendedor');
    expect(vendedor.grants.find((item) => item.resource === 'finance_receivables')).toMatchObject({ actions: ['view'], ownOnly: true });
    expect(canViewInventoryCost(vendedor)).toBe(false);
    expect(canViewCatalogCost(vendedor)).toBe(false);
  });

  it('perfis prontos: dono, administrador, financeiro, contador, comprador, estoquista e somente leitura continuam vendo; vendedor, caixa, técnico e atendente não', () => {
    const expected: Record<PresetProfileKey, boolean> = {
      dono: true, administrador: true, financeiro: true, contador: true, comprador: true, estoquista: true, somente_leitura: true,
      vendedor: false, operador_caixa: false, tecnico: false, atendente: false,
    };
    for (const key of Object.keys(PRESET_PROFILES) as PresetProfileKey[]) {
      expect(key in expected, `perfil novo sem expectativa: ${key}`).toBe(true);
      expect(canViewInventoryCost(presetAccess(key)), key).toBe(expected[key]);
    }
  });

  it.each(['estoque-edita', 'compras-ve', 'compras-ve-proprios', 'receber-ve', 'pagar-ve', 'bancos-ve', 'receber-proprios-pagar-todos'])(
    'perfil próprio "%s" vê custo do estoque e do catálogo', (name) => {
      expect(canViewInventoryCost(custom(name))).toBe(true);
      expect(canViewCatalogCost(custom(name))).toBe(true);
    },
  );

  it.each(['receber-proprios', 'financeiro-todo-proprio'])('perfil próprio "%s" (financeiro só os seus) não vê custo do estoque nem do catálogo', (name) => {
    expect(canViewInventoryCost(custom(name))).toBe(false);
    expect(canViewCatalogCost(custom(name))).toBe(false);
  });

  it('products.edit continua vendo o custo do catálogo (também "só os seus"), sem ganhar o do estoque', () => {
    expect(canViewCatalogCost(custom('produtos-edita'))).toBe(true);
    expect(canViewInventoryCost(custom('produtos-edita'))).toBe(false);
    expect(canViewCatalogCost(custom('produtos-edita-proprios-e-receber-proprios'))).toBe(true);
    expect(canViewInventoryCost(custom('produtos-edita-proprios-e-receber-proprios'))).toBe(false);
  });

  it('dono vê sempre; sem acesso não vê', () => {
    expect(canViewInventoryCost({ isOwner: true, grants: [] })).toBe(true);
    expect(canViewCatalogCost({ isOwner: true, grants: [] })).toBe(true);
    expect(canViewInventoryCost(null)).toBe(false);
    expect(canViewInventoryCost(undefined)).toBe(false);
  });
});

/** Quem cada membro de teste é nesta prova (pela rota do estoque). */
const ROUTE_PROFILES: Record<AccessTestMember, { access: Pick<EffectiveAccess, 'isOwner' | 'grants'>; seesCost: boolean }> = {
  'dono-1': { access: presetAccess('dono'), seesCost: true },
  'admin-1': { access: custom('estoque-edita'), seesCost: true },
  'financeiro-1': { access: custom('receber-ve'), seesCost: true },
  'contador-1': { access: custom('compras-ve'), seesCost: true },
  'vendedor-1': { access: presetAccess('vendedor'), seesCost: false },
  'atendente-1': { access: custom('financeiro-todo-proprio'), seesCost: false },
  'leitura-1': { access: custom('receber-proprios'), seesCost: false },
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture() {
  const repository = new InMemoryStockLedgerRepository();
  repository.seedProduct(scope, { productId: P, name: 'Caneta SINTETICA' });
  repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  const audit: AuditSink = { record: async () => undefined };
  const members = accessTestMemberData();
  const businessUnitMemberships = ACCESS_TEST_MEMBER_IDS.map((actorId) => ({
    tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_1, actorId, status: 'ACTIVE' as const,
  }));
  const context = await buildTestApp({}, {
    ...members, membershipFallbackData: { ...members.membershipFallbackData, businessUnitMemberships },
    inventoryV2: { backend: inMemoryInventoryV2Backend(repository), audit },
  });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const id = (request.actor?.id ?? '') as AccessTestMember;
    const profile = ROUTE_PROFILES[id];
    if (!profile) throw new Error(`perfil de teste ausente para ${id}`);
    return { profileId: `j2e:${id}`, profileName: id, ...profile.access, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: 'GET' | 'POST', url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { send };
}

describe('F5-J2E (R-F5-20): rotas do estoque', () => {
  it('saldos e extrato: o servidor omite o custo do vendedor e de quem só tem financeiro "só os seus"; os outros recebem', async () => {
    const { send } = await buildFixture();
    const created = await send('dono-1', 'POST', '/api/inventory/v2/movements', {
      idempotencyKey: 'chave-idempotencia-j2e-entrada-0123456789', kind: 'entry', productId: P, locationId: MAIN, qtyMilli: 10_000, valueCents: 98_761, reason: 'Compra SINTETICA',
    });
    expect(created.statusCode, created.body).toBe(201);
    for (const member of ACCESS_TEST_MEMBER_IDS) {
      const { seesCost } = ROUTE_PROFILES[member];
      const balances = await send(member, 'GET', '/api/inventory/v2/balances');
      expect(balances.statusCode, `${member}: ${balances.body}`).toBe(200);
      const data = balances.json().data;
      expect(data.costVisible, member).toBe(seesCost);
      expect(data.items[0], member).toMatchObject({ onHandMilli: 10_000, availableMilli: 10_000 });
      expect('stockValueCents' in data.items[0], member).toBe(seesCost);
      expect('averageUnitCost' in data.items[0], member).toBe(seesCost);
      const kardex = await send(member, 'GET', '/api/inventory/v2/movements');
      expect(kardex.statusCode, member).toBe(200);
      expect('valueCents' in kardex.json().data.items[0], member).toBe(seesCost);
      // Nada do valor no corpo de quem não vê custo (nem em outro campo, como número JSON).
      if (!seesCost) {
        expect(balances.body, member).not.toMatch(/:98761\b/u);
        expect(kardex.body, member).not.toMatch(/:98761\b/u);
      } else {
        expect(kardex.json().data.items[0].valueCents, member).toBe(98_761);
      }
    }
  });
});
