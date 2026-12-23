import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { CatalogError } from '../api/src/catalog/catalog.errors.js';
import { validateCatalogItem } from '../api/src/catalog/catalog-rules.js';
import { InMemoryCatalogRepository, inMemoryCatalogBackend } from '../api/src/catalog/index.js';
import { assertInventoryControlChange } from '../api/src/catalog/inventory-control.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerCatalogRoutes } from '../api/src/plugins/catalog.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { catalogRouteSchemas } from '../api/src/routes/catalog/catalog.schemas.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { InventoryControlSnapshot } from '../api/src/catalog/inventory-control.js';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import '../api/src/plugins/auth.js';

/*
 * FIX-O11B (REQ-F5-023): ligar e desligar "controla lote" e "controla validade" no cadastro do produto (ADR-0007 §2.7).
 *   - regra do cadastro (422): só PRODUTO controla lote; validade exige lote (o CHECK catalog_items_tracks_expiry_check);
 *   - conferência do estoque (409, nada gravado, sem trilha): ligar lote com saldo sem lote; desligar lote com saldo em lote;
 *     exigir validade com lote com saldo sem validade;
 *   - permissão: produtos.editar (vendedor → 403 antes de ler o estoque); trilha `catalog.item.update` com o antes e o depois;
 *   - a API devolve tracksLots/tracksExpiry no item (padrão falso).
 * O Postgres real (saldos de verdade, RLS, trava) está em fix-o11b-controle-de-lote.integration.test.ts.
 */
const tenant = 'tenant-o11b';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());

const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  comprador: { id: 'user-comprador', companyRole: 'operator', tenantRole: 'operator', preset: 'comprador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
};

const EMPTY: InventoryControlSnapshot = { stockWithoutLot: false, lotsWithStock: 0, lotsWithoutExpiry: [] };

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(stock: (itemId: string) => InventoryControlSnapshot = () => EMPTY) {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  for (const actor of Object.values(actors)) {
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: presets[actor.preset] });
  }
  const repository = new InMemoryCatalogRepository();
  const store = new InMemoryAuditTrailStore();
  const reads: string[] = [];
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
  await registerCatalogRoutes(app, config, {
    backend: inMemoryCatalogBackend(repository, {
      inventoryControl: { read: async (_tx, _scope, itemId) => { reads.push(itemId); return stock(itemId); } },
    }),
    fiscal: { hasTable: async () => false, lookup: async () => { throw Object.assign(new Error('nao'), { code: 'FISCAL_CODE_NOT_FOUND' }); } },
    audit: new AuditTrailService({ repository: store, nodeEnv: 'test' }),
  });
  await app.ready();
  return { app, repository, store, reads };
}

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: { 'x-test-actor': actor }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

let sequence = 0;
function product(overrides: Record<string, unknown> = {}) {
  sequence += 1;
  return { type: 'produto', name: 'Iogurte natural', sku: `IOG-${sequence}`, unit: 'UN', salePriceCents: 590, fiscal: { ncm: '04031000' }, idempotencyKey: `chave-o11b-${String(sequence).padStart(6, '0')}`, ...overrides };
}

async function create(app: FastifyInstance, overrides: Record<string, unknown> = {}) {
  const response = await call(app, 'dono', 'POST', '/api/catalog/items', product(overrides));
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data.item as { id: string; tracksLots: boolean; tracksExpiry: boolean };
}

describe('FIX-O11B: regra do cadastro (422)', () => {
  it('serviço ou kit não controla lote; validade sem lote é recusada (o CHECK do banco)', () => {
    const base = { format: 'simples' as const, name: 'X', sku: 'X', unit: 'UN', salePriceCents: 100, fiscal: { ncm: '04031000' } };
    const service = validateCatalogItem({ ...base, type: 'servico', tracksLots: true, fiscal: { serviceCodeLc116: '01.07' } });
    expect(service.find((issue) => issue.code === 'LOT_CONTROL_PRODUCT_ONLY')).toMatchObject({ severity: 'error', field: 'tracksLots' });
    const kitExpiry = validateCatalogItem({ ...base, type: 'kit', tracksExpiry: true, kit: { pricing: 'fixo', components: [] } });
    expect(kitExpiry.find((issue) => issue.code === 'LOT_CONTROL_PRODUCT_ONLY')).toMatchObject({ field: 'tracksExpiry' });
    const expiryOnly = validateCatalogItem({ ...base, type: 'produto', tracksExpiry: true });
    expect(expiryOnly.find((issue) => issue.code === 'EXPIRY_REQUIRES_LOT_CONTROL')).toMatchObject({ severity: 'error', field: 'tracksExpiry' });
    expect(expiryOnly.find((issue) => issue.code === 'EXPIRY_REQUIRES_LOT_CONTROL')?.message).toMatch(/lote/u);
    expect(validateCatalogItem({ ...base, type: 'produto', tracksLots: true, tracksExpiry: true }).filter((issue) => issue.severity === 'error')).toEqual([]);
  });

  it('JUNCAO-O12 (T-O11-13): serviço com lote E validade recebe os dois erros de uma vez (uma rodada só)', () => {
    const base = { format: 'simples' as const, name: 'X', sku: 'X', unit: 'UN', salePriceCents: 100 };
    const both = validateCatalogItem({ ...base, type: 'servico', tracksLots: true, tracksExpiry: true, fiscal: { serviceCodeLc116: '01.07' } });
    const fields = both.filter((issue) => issue.code === 'LOT_CONTROL_PRODUCT_ONLY').map((issue) => issue.field);
    expect(fields).toEqual(['tracksLots', 'tracksExpiry']);
  });
});

describe('FIX-O11B: conferência do estoque (função pura)', () => {
  const off = { tracksLots: false, tracksExpiry: false };
  const lots = { tracksLots: true, tracksExpiry: false };
  const both = { tracksLots: true, tracksExpiry: true };
  const codeOf = (work: () => void) => {
    try {
      work();
    } catch (error) {
      if (error instanceof CatalogError) return error.code;
      throw error;
    }
    return 'OK';
  };

  it('ligar o lote com saldo sem lote → LOT_CONTROL_STOCK_WITHOUT_LOT; sem saldo → ok', () => {
    expect(codeOf(() => assertInventoryControlChange(off, lots, { ...EMPTY, stockWithoutLot: true }))).toBe('LOT_CONTROL_STOCK_WITHOUT_LOT');
    expect(codeOf(() => assertInventoryControlChange(off, both, { ...EMPTY, stockWithoutLot: true }))).toBe('LOT_CONTROL_STOCK_WITHOUT_LOT');
    expect(codeOf(() => assertInventoryControlChange(off, lots, EMPTY))).toBe('OK');
  });

  it('desligar o lote com saldo em lote → LOT_CONTROL_LOTS_WITH_STOCK, com o número de lotes', () => {
    let caught: CatalogError | undefined;
    try {
      assertInventoryControlChange(both, off, { ...EMPTY, lotsWithStock: 2 });
    } catch (error) {
      caught = error as CatalogError;
    }
    expect(caught?.code).toBe('LOT_CONTROL_LOTS_WITH_STOCK');
    expect(caught?.details).toMatchObject({ field: 'tracksLots', lotsWithStock: 2 });
    expect(caught?.message).toMatch(/zere o saldo/u);
    expect(codeOf(() => assertInventoryControlChange(lots, off, EMPTY))).toBe('OK');
  });

  it('exigir validade com lote com saldo sem validade → EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY; desligar a validade sempre pode', () => {
    expect(codeOf(() => assertInventoryControlChange(lots, both, { ...EMPTY, lotsWithStock: 1, lotsWithoutExpiry: ['L-1'] }))).toBe('EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY');
    expect(codeOf(() => assertInventoryControlChange(lots, both, { ...EMPTY, lotsWithStock: 1 }))).toBe('OK');
    expect(codeOf(() => assertInventoryControlChange(both, lots, { ...EMPTY, lotsWithStock: 3, lotsWithoutExpiry: ['L-1'] }))).toBe('OK');
  });
});

describe('FIX-O11B: API do cadastro (criar e editar)', () => {
  it('cria com controle de lote e validade; o item devolve as marcas (padrão falso) e a edição sem mudar as marcas não lê o estoque', async () => {
    const { app, reads } = await buildFixture();
    const plain = await create(app);
    expect(plain).toMatchObject({ tracksLots: false, tracksExpiry: false });
    const tracked = await create(app, { tracksLots: true, tracksExpiry: true });
    expect(tracked).toMatchObject({ tracksLots: true, tracksExpiry: true });
    const read = await call(app, 'dono', 'GET', `/api/catalog/items/${tracked.id}`);
    expect(read.body.data.item).toMatchObject({ tracksLots: true, tracksExpiry: true });
    // R-F6-75: mudar o preço exige a versão lida; o resto do cadastro (como as marcas de lote) continua sem exigir, e criar nunca pede.
    const semVersao = await call(app, 'dono', 'PATCH', `/api/catalog/items/${tracked.id}`, { salePriceCents: 650, tracksLots: true, tracksExpiry: true });
    expect(semVersao.status).toBe(400);
    expect(semVersao.body.error?.code).toBe('CATALOG_VERSION_REQUIRED');
    const comVersao = await call(app, 'dono', 'PATCH', `/api/catalog/items/${tracked.id}`, { salePriceCents: 650, tracksLots: true, tracksExpiry: true, version: read.body.data.item.version });
    expect(comVersao.status).toBe(200);
    expect(comVersao.body.data.item).toMatchObject({ salePriceCents: 650, tracksLots: true, tracksExpiry: true });
    const semPreco = await call(app, 'dono', 'PATCH', `/api/catalog/items/${tracked.id}`, { name: 'Iogurte natural 170 g', tracksLots: true, tracksExpiry: true });
    expect(semPreco.status).toBe(200);
    expect(reads).toEqual([]);
  });

  it('validade sem lote e lote em serviço → 422 CATALOG_ITEM_INVALID no campo', async () => {
    const { app } = await buildFixture();
    const expiryOnly = await call(app, 'dono', 'POST', '/api/catalog/items', product({ tracksExpiry: true }));
    expect(expiryOnly.status).toBe(422);
    expect(expiryOnly.body.error?.details?.issues).toEqual([expect.objectContaining({ code: 'EXPIRY_REQUIRES_LOT_CONTROL', field: 'tracksExpiry' })]);
    const service = await call(app, 'dono', 'POST', '/api/catalog/items', product({ type: 'servico', tracksLots: true, fiscal: { serviceCodeLc116: '01.07' } }));
    expect(service.status).toBe(422);
    expect(service.body.error?.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'LOT_CONTROL_PRODUCT_ONLY', field: 'tracksLots' })]));
    // JUNCAO-O12 (T-O11-13): com os dois ligados, o 422 traz os dois campos.
    const both = await call(app, 'dono', 'POST', '/api/catalog/items', product({ type: 'servico', tracksLots: true, tracksExpiry: true, fiscal: { serviceCodeLc116: '01.07' } }));
    expect(both.status).toBe(422);
    expect(both.body.error?.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'LOT_CONTROL_PRODUCT_ONLY', field: 'tracksLots' }),
      expect.objectContaining({ code: 'LOT_CONTROL_PRODUCT_ONLY', field: 'tracksExpiry' }),
    ]));
  });

  it('ligar o lote com saldo sem lote → 409 com mensagem em português, nada gravado e sem trilha', async () => {
    let snapshot: InventoryControlSnapshot = { ...EMPTY, stockWithoutLot: true };
    const { app, repository, store } = await buildFixture(() => snapshot);
    const item = await create(app);
    const before = store.rows.length;
    const refused = await call(app, 'comprador', 'PATCH', `/api/catalog/items/${item.id}`, { tracksLots: true });
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('LOT_CONTROL_STOCK_WITHOUT_LOT');
    expect(refused.body.error?.message).toMatch(/saldo em estoque sem lote/u);
    expect(refused.body.error?.details?.field).toBe('tracksLots');
    expect((await repository.get(scopeA, item.id))?.tracksLots).toBe(false);
    expect(store.rows.length).toBe(before);

    snapshot = EMPTY;
    const ok = await call(app, 'comprador', 'PATCH', `/api/catalog/items/${item.id}`, { tracksLots: true, tracksExpiry: true });
    expect(ok.status).toBe(200);
    expect(ok.body.data.item).toMatchObject({ tracksLots: true, tracksExpiry: true });
    const audit = store.rows.filter((row) => row.action === 'catalog.item.update' && row.recordId === item.id);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).toContain('tracksLots');
    expect(audit[0]!.summary).toMatch(/controle de lote ligado/u);
  });

  it('desligar o lote com saldo em lote → 409 LOT_CONTROL_LOTS_WITH_STOCK; exigir validade com lote sem validade → 409', async () => {
    const { app, repository } = await buildFixture(() => ({ stockWithoutLot: false, lotsWithStock: 1, lotsWithoutExpiry: ['L-ANTIGO'] }));
    const item = await create(app, { tracksLots: true });
    const off = await call(app, 'dono', 'PATCH', `/api/catalog/items/${item.id}`, { tracksLots: false, tracksExpiry: false });
    expect(off.status).toBe(409);
    expect(off.body.error?.code).toBe('LOT_CONTROL_LOTS_WITH_STOCK');
    const expiry = await call(app, 'dono', 'PATCH', `/api/catalog/items/${item.id}`, { tracksExpiry: true });
    expect(expiry.status).toBe(409);
    expect(expiry.body.error?.code).toBe('EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY');
    expect(expiry.body.error?.details).toMatchObject({ field: 'tracksExpiry', lotCodes: ['L-ANTIGO'] });
    expect(await repository.get(scopeA, item.id)).toMatchObject({ tracksLots: true, tracksExpiry: false });
  });

  it('vendedor (produtos: só ver) → 403 antes de ler o estoque', async () => {
    const { app, reads } = await buildFixture();
    const item = await create(app);
    const denied = await call(app, 'vendedor', 'PATCH', `/api/catalog/items/${item.id}`, { tracksLots: true });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect(reads).toEqual([]);
  });

  it('campo com tipo errado → 400 (zod estrito)', async () => {
    const { app } = await buildFixture();
    const item = await create(app);
    expect((await call(app, 'dono', 'PATCH', `/api/catalog/items/${item.id}`, { tracksLots: 'sim' })).status).toBe(400);
  });

  it('o OpenAPI do PATCH documenta as marcas e os três 409', () => {
    const conflicts = catalogRouteSchemas.updateItem.response[409].properties.error.properties.code.enum as readonly string[];
    expect(conflicts).toEqual(expect.arrayContaining(['LOT_CONTROL_STOCK_WITHOUT_LOT', 'LOT_CONTROL_LOTS_WITH_STOCK', 'EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY']));
    expect(catalogRouteSchemas.updateItem.description).toMatch(/tracksLots/u);
    expect(catalogRouteSchemas.createItem.description).toMatch(/tracksExpiry/u);
  });
});

vi.setConfig({ testTimeout: 20_000 });
