import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditViewAccess } from '../api/src/audit-trail/audit-access.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository, inMemoryCatalogBackend } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { FiscalReferenceService, InMemoryFiscalReferenceRepository } from '../api/src/fiscal-reference/index.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { canViewCatalogCost, canViewInventoryCost, withoutCatalogCost } from '../api/src/inventory/ledger/cost-visibility.js';
import { registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { registerCatalogRoutes } from '../api/src/plugins/catalog.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessGrant, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import type * as CostVisibility from '../api/src/inventory/ledger/cost-visibility.js';
import '../api/src/plugins/auth.js';

/*
 * F5-J2D (triagem I2, regra R-F5-08 / ADR-0007 §2.3): quem não vê custo nunca recebe custo — o SERVIDOR omite o custo
 * cadastrado do catálogo (`costPriceCents` do item e de cada variante), não é a tela que esconde.
 *   - podem ver: dono, quem tem alguma concessão da R-F5-08 (`inventory.edit`, `purchases.view`, leitura do financeiro) e quem
 *     edita produtos (`products.edit`, também "só os seus": quem edita o custo precisa ler o que edita);
 *   - não podem: quem só vê produtos — operador de caixa e técnico (ganharam `products.view` na J2-FIX) ou só cria produtos;
 *   - o vendedor segue a MESMA regra única. F5-J2E (Ruling R-F5-20): a leitura do financeiro só conta na R-F5-08 quando NÃO é
 *     "só os seus"; o `finance_receivables.view` "só os seus" do vendedor não conta, então ele NÃO vê custo no estoque nem no
 *     catálogo (como diz a ADR-0007 §2.3). Perfil próprio com o financeiro todo "só os seus" também não vê; leitura do financeiro
 *     sem "só os seus" continua vendo;
 *   - rotas: lista e item do catálogo, duplicar (devolve a cópia) e o histórico do item (`/api/audit/records/catalog_items/:id`,
 *     que mostra o retrato do item com o custo antes/depois);
 *   - o corte não abre nem fecha escopo: "só os seus" continua vendo só os seus, e o item de outro dono continua 403.
 */
/*
 * JUNCAO-O11 (TRIAGEM-J2BE T1/T2): mutante controlado da regra de custo do catálogo. `normal` = a regra real; `nega-proprio` =
 * uma versão mais estreita (nega `products.edit` "só os seus"), para provar que o PATCH também passa pelo corte; `falha` = a
 * leitura lança (o caminho de falha fechada, que precisa deixar rastro no log).
 */
const costRule = vi.hoisted(() => ({ mode: 'normal' as 'normal' | 'nega-proprio' | 'falha' }));
vi.mock('../api/src/inventory/ledger/cost-visibility.js', async (importOriginal) => {
  const original = await importOriginal<typeof CostVisibility>();
  return {
    ...original,
    canViewCatalogCost: (access: Parameters<typeof original.canViewCatalogCost>[0]) => {
      if (costRule.mode === 'falha') throw new Error('leitura de acesso SINTETICA falhou');
      if (costRule.mode === 'nega-proprio' && access?.grants.some((grant) => grant.resource === 'products' && grant.ownOnly)) return false;
      return original.canViewCatalogCost(access);
    },
  };
});

const tenant = 'tenant-j2d';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());

type Preset = PresetProfileKey | 'editor-produtos' | 'criador-produtos' | 'produtos-proprios' | 'financeiro-proprio' | 'leitor-financeiro';
const actors: Record<string, { id: string; tenantRole: string; companyRole: string; preset: Preset }> = {
  dono: { id: 'user-dono', tenantRole: 'tenant_owner', companyRole: 'company_owner', preset: 'dono' },
  comprador: { id: 'user-comprador', tenantRole: 'operator', companyRole: 'operator', preset: 'comprador' },
  estoquista: { id: 'user-estoquista', tenantRole: 'operator', companyRole: 'operator', preset: 'estoquista' },
  caixa: { id: 'user-caixa', tenantRole: 'operator', companyRole: 'operator', preset: 'operador_caixa' },
  tecnico: { id: 'user-tecnico', tenantRole: 'operator', companyRole: 'operator', preset: 'tecnico' },
  editor: { id: 'user-editor', tenantRole: 'operator', companyRole: 'operator', preset: 'editor-produtos' },
  criador: { id: 'user-criador', tenantRole: 'operator', companyRole: 'operator', preset: 'criador-produtos' },
  proprio: { id: 'user-proprio', tenantRole: 'operator', companyRole: 'operator', preset: 'produtos-proprios' },
  // F5-J2E (R-F5-20)
  vendedor: { id: 'user-vendedor', tenantRole: 'operator', companyRole: 'operator', preset: 'vendedor' },
  'financeiro-proprio': { id: 'user-fin-proprio', tenantRole: 'operator', companyRole: 'operator', preset: 'financeiro-proprio' },
  'leitor-financeiro': { id: 'user-leitor-fin', tenantRole: 'operator', companyRole: 'operator', preset: 'leitor-financeiro' },
};

const CUSTOM: Record<Exclude<Preset, PresetProfileKey>, AccessGrant[]> = {
  'editor-produtos': [{ resource: 'products', actions: ['view', 'edit'], ownOnly: false }],
  'criador-produtos': [{ resource: 'products', actions: ['view', 'create'], ownOnly: false }],
  'produtos-proprios': [{ resource: 'products', actions: ['view', 'create', 'edit'], ownOnly: true }],
  // F5-J2E (R-F5-20): leitura do financeiro toda "só os seus" não dá custo; sem "só os seus" dá.
  'financeiro-proprio': [
    { resource: 'products', actions: ['view'], ownOnly: false },
    { resource: 'finance_receivables', actions: ['view'], ownOnly: true },
    { resource: 'finance_payables', actions: ['view'], ownOnly: true },
    { resource: 'bank_accounts', actions: ['view'], ownOnly: true },
  ],
  'leitor-financeiro': [
    { resource: 'products', actions: ['view'], ownOnly: false },
    { resource: 'finance_receivables', actions: ['view'], ownOnly: false },
  ],
};

const SEES_COST = ['dono', 'comprador', 'estoquista', 'editor', 'leitor-financeiro'] as const;
const NO_COST = ['caixa', 'tecnico', 'criador', 'vendedor', 'financeiro-proprio'] as const;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  costRule.mode = 'normal';
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { warn?: (...args: unknown[]) => void } = {}) {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const custom = Object.fromEntries(Object.entries(CUSTOM).map(([name, grants]) => [name, access.addProfile(scopeA, { name, grants })]));
  for (const actor of Object.values(actors)) {
    const profile = custom[actor.preset] ?? presets[actor.preset as PresetProfileKey];
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const store = new InMemoryAuditTrailStore();
  const catalog = new InMemoryCatalogRepository();
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    if (options.warn) request.log.warn = options.warn as typeof request.log.warn;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id, tenantId: tenant, companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active',
      allowedCompanyIds: [companyA], allowedBusinessUnitIds: [], roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  // Ordem do app.ts: a trilha antes do catálogo (ele registra a regra do histórico).
  await registerAuditTrailRoutes(app, config, { repository: store, queryRepository: store });
  await registerCatalogRoutes(app, config, {
    backend: inMemoryCatalogBackend(catalog),
    fiscal: new FiscalReferenceService({ repository: new InMemoryFiscalReferenceRepository([]) }),
    audit: new AuditTrailService({ repository: store, nodeEnv: 'test' }),
  });
  await app.ready();

  const item = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'produto', format: 'com_variacao', name: 'Camiseta SINTETICA', sku: 'CAM-J2D', unit: 'UN', salePriceCents: 5990, costPriceCents: 1234,
    variants: [{ attributes: { Cor: 'Azul' }, sku: 'CAM-J2D-AZ', salePriceCents: 5990, costPriceCents: 1300, active: true }],
  } as Parameters<typeof catalog.create>[2], actors.dono!.id));
  const ownItem = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'produto', format: 'simples', name: 'Cabo SINTETICO', sku: 'CABO-J2D', unit: 'UN', salePriceCents: 990, costPriceCents: 400,
  } as Parameters<typeof catalog.create>[2], actors.proprio!.id));
  return { app, store, item, ownItem };
}

async function call(app: FastifyInstance, actor: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>) {
  const response = await app.inject({ method, url, headers: { 'x-test-actor': actor }, ...(payload ? { payload } : {}) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
  return { status: response.statusCode, body: response.json() as { data: any; error?: { code: string } | null }, raw: response.body };
}

type ItemBody = { id: string; costPriceCents?: number; salePriceCents: number; variants: Array<{ costPriceCents?: number; salePriceCents?: number }> };

function expectNoCost(item: ItemBody, who: string) {
  expect(item, who).not.toHaveProperty('costPriceCents');
  for (const variant of item.variants) expect(variant, who).not.toHaveProperty('costPriceCents');
  // O preço de venda continua (o corte é só do custo).
  expect(item.salePriceCents, who).toBeGreaterThan(0);
}

describe('F5-J2D (I2): o catálogo devolve o custo cadastrado só a quem pode ver custo (R-F5-08)', () => {
  it.each(NO_COST)('"%s" (sem concessão de custo): lista e item sem costPriceCents (nem null), no item e nas variantes', async (actor) => {
    const f = await buildFixture();
    const list = await call(f.app, actor, 'GET', '/api/catalog/items');
    expect(list.status, list.raw).toBe(200);
    expect(list.body.data.items.length).toBeGreaterThan(0);
    for (const item of list.body.data.items as ItemBody[]) expectNoCost(item, actor);
    expect(list.raw).not.toContain('costPriceCents');
    const one = await call(f.app, actor, 'GET', `/api/catalog/items/${f.item.id}`);
    expect(one.status, one.raw).toBe(200);
    expectNoCost(one.body.data.item as ItemBody, actor);
    expect(one.raw).not.toMatch(/(?<![\w-])1234(?![\w-])/u);
    expect(one.raw).not.toMatch(/(?<![\w-])1300(?![\w-])/u);
  });

  it.each(SEES_COST)('"%s" (dono, R-F5-08 ou products.edit): recebe o custo do item e da variante', async (actor) => {
    const f = await buildFixture();
    const one = await call(f.app, actor, 'GET', `/api/catalog/items/${f.item.id}`);
    expect(one.status, one.raw).toBe(200);
    expect(one.body.data.item.costPriceCents).toBe(1234);
    expect(one.body.data.item.variants[0].costPriceCents).toBe(1300);
    const list = await call(f.app, actor, 'GET', '/api/catalog/items');
    const listed = (list.body.data.items as ItemBody[]).find((item) => item.id === f.item.id)!;
    expect(listed.costPriceCents).toBe(1234);
  });

  it('duplicar devolve a cópia sem custo para quem cria produtos mas não vê custo; quem vê custo recebe', async () => {
    const f = await buildFixture();
    const hidden = await call(f.app, 'criador', 'POST', `/api/catalog/items/${f.item.id}/duplicate`, { idempotencyKey: 'chave-j2d-duplicar-000001' });
    expect(hidden.status, hidden.raw).toBe(201);
    expectNoCost(hidden.body.data.item as ItemBody, 'criador');
    const shown = await call(f.app, 'comprador', 'POST', `/api/catalog/items/${f.item.id}/duplicate`, { idempotencyKey: 'chave-j2d-duplicar-000002' });
    expect(shown.status, shown.raw).toBe(201);
    expect(shown.body.data.item.costPriceCents).toBe(1234);
  });

  it('o corte não muda o escopo: "só os seus" vê o próprio item com custo (edita) e o de outro dono continua 403', async () => {
    const f = await buildFixture();
    const list = await call(f.app, 'proprio', 'GET', '/api/catalog/items');
    expect((list.body.data.items as ItemBody[]).map((item) => item.id)).toEqual([f.ownItem.id]);
    expect(list.body.data.total).toBe(1);
    const own = await call(f.app, 'proprio', 'GET', `/api/catalog/items/${f.ownItem.id}`);
    expect(own.body.data.item.costPriceCents).toBe(400);
    const foreign = await call(f.app, 'proprio', 'GET', `/api/catalog/items/${f.item.id}`);
    expect(foreign.status).toBe(403);
    expect(foreign.body.error?.code).toBe('ACCESS_OWN_ONLY');
    expect(foreign.raw).not.toMatch(/(?<![\w-])1234(?![\w-])/u);
  });

  it('regra única com o estoque: cada perfil pronto vê o custo do catálogo se vê o do estoque, ou se edita produtos', () => {
    for (const [key, profile] of Object.entries(PRESET_PROFILES)) {
      const access = { isOwner: key === 'dono', grants: profile.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })) };
      const editsProducts = profile.grants.some((grant) => grant.resource === 'products' && grant.actions.includes('edit'));
      expect(canViewCatalogCost(access), key).toBe(canViewInventoryCost(access) || editsProducts);
    }
    const preset = (key: keyof typeof PRESET_PROFILES) => ({ isOwner: false, grants: PRESET_PROFILES[key].grants.map((grant) => ({ ...grant, actions: [...grant.actions] })) });
    expect(canViewCatalogCost(preset('operador_caixa'))).toBe(false);
    expect(canViewCatalogCost(preset('tecnico'))).toBe(false);
    expect(canViewCatalogCost(preset('estoquista'))).toBe(true);
    // F5-J2E (R-F5-20): o `finance_receivables.view` "só os seus" do vendedor não conta; ele não vê custo (nem no estoque).
    expect(canViewInventoryCost(preset('vendedor'))).toBe(false);
    expect(canViewCatalogCost(preset('vendedor'))).toBe(false);
  });

  it('regra única: canViewCatalogCost e withoutCatalogCost (raso no item, também em cada variante; não muda o original)', () => {
    const grants = (list: AccessGrant[]) => ({ isOwner: false, grants: list });
    expect(canViewCatalogCost({ isOwner: true, grants: [] })).toBe(true);
    expect(canViewCatalogCost(grants([{ resource: 'products', actions: ['view'], ownOnly: false }]))).toBe(false);
    expect(canViewCatalogCost(grants([{ resource: 'products', actions: ['view', 'edit'], ownOnly: true }]))).toBe(true);
    expect(canViewCatalogCost(grants([{ resource: 'inventory', actions: ['view', 'edit'], ownOnly: false }]))).toBe(true);
    expect(canViewCatalogCost(grants([{ resource: 'purchases', actions: ['view'], ownOnly: false }]))).toBe(true);
    expect(canViewCatalogCost(undefined)).toBe(false);
    const original = { id: 'x', salePriceCents: 10, costPriceCents: 5, variants: [{ sku: 'a', costPriceCents: 6 }] };
    expect(withoutCatalogCost(original, false)).toEqual({ id: 'x', salePriceCents: 10, variants: [{ sku: 'a' }] });
    expect(withoutCatalogCost(original, true)).toBe(original);
    expect(original.costPriceCents).toBe(5);
    expect(original.variants[0]!.costPriceCents).toBe(6);
  });
});

describe('F5-J2D (I2): histórico do item do catálogo sem custo para quem não vê custo', () => {
  function event(recordId: string): AuditTrailInsertRow {
    return {
      tenantId: tenant, companyId: companyA, actorId: 'user-dono', actorKind: 'user', action: 'catalog_item.update',
      resource: 'catalog_items', recordId, summary: 'Item alterado',
      changes: { costPriceCents: [1000, 1234], salePriceCents: [4990, 5990], name: ['Camiseta', 'Camiseta SINTETICA'] },
      requestId: null, ipHash: null,
    };
  }

  it.each(['caixa', 'tecnico', 'criador', 'vendedor', 'financeiro-proprio'] as const)('"%s": vê o histórico (preço de venda e nome), sem o custo antes/depois', async (actor) => {
    const f = await buildFixture();
    await f.store.insert(event(f.item.id));
    const response = await call(f.app, actor, 'GET', `/api/audit/records/catalog_items/${f.item.id}`);
    expect(response.status, response.raw).toBe(200);
    const changes = response.body.data.items[0].changes as Record<string, unknown>;
    expect(changes).not.toHaveProperty('costPriceCents');
    expect(changes.salePriceCents).toEqual([4990, 5990]);
    expect(changes.name).toEqual(['Camiseta', 'Camiseta SINTETICA']);
  });

  // JUNCAO-O11 (TRIAGEM-J2BE T6): a matriz completa de quem vê custo (estoquista também).
  it.each(SEES_COST)('"%s": vê o custo antes/depois no histórico', async (actor) => {
    const f = await buildFixture();
    await f.store.insert(event(f.item.id));
    const response = await call(f.app, actor, 'GET', `/api/audit/records/catalog_items/${f.item.id}`);
    expect(response.status, response.raw).toBe(200);
    expect(response.body.data.items[0].changes.costPriceCents).toEqual([1000, 1234]);
  });

  it('JUNCAO-O11 (TRIAGEM-J2BE T6): "só os seus" lê o histórico do item DELE com custo; o de outro dono → 403 sem custo', async () => {
    const f = await buildFixture();
    await f.store.insert(event(f.ownItem.id));
    await f.store.insert(event(f.item.id));
    const own = await call(f.app, 'proprio', 'GET', `/api/audit/records/catalog_items/${f.ownItem.id}`);
    expect(own.status, own.raw).toBe(200);
    expect(own.body.data.items[0].changes.costPriceCents).toEqual([1000, 1234]);
    const foreign = await call(f.app, 'proprio', 'GET', `/api/audit/records/catalog_items/${f.item.id}`);
    expect(foreign.status, foreign.raw).toBe(403);
    expect(foreign.body.error?.code).toBe('ACCESS_OWN_ONLY');
    expect(foreign.raw).not.toMatch(/(?<![\w-])1234(?![\w-])/u);
  });
});

describe('JUNCAO-O11 (TRIAGEM-J2BE T1): o PATCH do catálogo passa pelo mesmo corte de custo', () => {
  it.each(['editor', 'dono'] as const)('"%s" (edita, vê custo): a resposta do PATCH traz o custo do item e da variante', async (actor) => {
    const f = await buildFixture();
    const patched = await call(f.app, actor, 'PATCH', `/api/catalog/items/${f.item.id}`, { name: 'Camiseta SINTETICA editada' });
    expect(patched.status, patched.raw).toBe(200);
    expect(patched.body.data.item.costPriceCents).toBe(1234);
    expect(patched.body.data.item.variants[0].costPriceCents).toBe(1300);
  });

  it('"proprio" edita o item dele e recebe o custo; o de outro dono → 403 sem custo no corpo', async () => {
    const f = await buildFixture();
    const own = await call(f.app, 'proprio', 'PATCH', `/api/catalog/items/${f.ownItem.id}`, { name: 'Cabo SINTETICO editado' });
    expect(own.status, own.raw).toBe(200);
    expect(own.body.data.item.costPriceCents).toBe(400);
    const foreign = await call(f.app, 'proprio', 'PATCH', `/api/catalog/items/${f.item.id}`, { name: 'x' });
    expect(foreign.status).toBe(403);
    expect(foreign.raw).not.toMatch(/(?<![\w-])1234(?![\w-])/u);
  });

  it.each(['caixa', 'tecnico', 'vendedor', 'criador'] as const)('"%s" (não edita produtos): PATCH → 403 sem custo no corpo', async (actor) => {
    const f = await buildFixture();
    const refused = await call(f.app, actor, 'PATCH', `/api/catalog/items/${f.item.id}`, { name: 'x' });
    expect(refused.status, refused.raw).toBe(403);
    expect(refused.raw).not.toMatch(/(?<![\w-])1234(?![\w-])/u);
    expect(refused.raw).not.toMatch(/(?<![\w-])1300(?![\w-])/u);
  });

  it('mutante: se a regra deixar de dar custo a "só os seus", o PATCH do "proprio" deixa de trazer o custo (o corte vale no PATCH)', async () => {
    const f = await buildFixture();
    costRule.mode = 'nega-proprio';
    const own = await call(f.app, 'proprio', 'PATCH', `/api/catalog/items/${f.ownItem.id}`, { name: 'Cabo SINTETICO mutante' });
    expect(own.status, own.raw).toBe(200);
    expect(own.body.data.item).not.toHaveProperty('costPriceCents');
  });
});

describe('JUNCAO-O11 (TRIAGEM-J2BE T2): falha ao ler o acesso continua sem custo, mas deixa rastro no log', () => {
  it('GET do item: 200 sem custo e log.warn com catalog_cost_visibility_failed (sem custo no log)', async () => {
    const warn = vi.fn();
    const f = await buildFixture({ warn });
    costRule.mode = 'falha';
    const one = await call(f.app, 'dono', 'GET', `/api/catalog/items/${f.item.id}`);
    expect(one.status, one.raw).toBe(200);
    expect(one.body.data.item).not.toHaveProperty('costPriceCents');
    const events = warn.mock.calls.map((args) => (args[0] as { event?: string }).event);
    expect(events.filter((name) => name === 'catalog_cost_visibility_failed')).toHaveLength(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/1234|1300/u);
  });

  it('AuditViewAccess: catalogCostVisibility e costVisibility → false e log.warn com o evento de cada uma', async () => {
    const warn = vi.fn();
    const request = { log: { warn } } as unknown as FastifyRequest;
    const access = new AuditViewAccess({ forRequest: async () => { throw new Error('leitura SINTETICA falhou'); } });
    expect(await access.catalogCostVisibility(request)).toBe(false);
    expect(await access.costVisibility(request)).toBe(false);
    expect(warn.mock.calls.map((args) => (args[0] as { event?: string }).event)).toEqual(['audit_catalog_cost_visibility_failed', 'audit_cost_visibility_failed']);
    expect(warn.mock.calls.map((args) => (args[0] as { errorName?: string }).errorName)).toEqual(['Error', 'Error']);
  });
});
