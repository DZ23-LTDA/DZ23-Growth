import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { catalogRouteAccess } from '../api/src/access-control/route-inventory/f2-catalogo.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository, inMemoryCatalogBackend } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import {
  FiscalReferenceService,
  InMemoryFiscalReferenceRepository,
  readFiscalReferenceDirectory,
} from '../api/src/fiscal-reference/index.js';
import { registerCatalogRoutes } from '../api/src/plugins/catalog.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { PRICE_ADJUSTMENT_TOKEN_TTL_MS } from '../api/src/routes/catalog/price-adjustment.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { FiscalCodeType } from '../shared/src/fiscal-codes.js';
import type {
  FiscalReferenceEntry,
  FiscalReferenceMatch,
  FiscalReferenceRepository,
  FiscalReferenceRow,
  FiscalReferenceSearchInput,
  FiscalReferenceVigency,
} from '../api/src/fiscal-reference/index.js';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import '../api/src/plugins/auth.js';

/*
 * F2-B4: API do catálogo e reajuste de preço em lote, sem banco (o Postgres real está em
 * catalog-endpoint.integration.test.ts). Perfis prontos da A2 numa empresa A:
 *   - perfil decide ANTES do corpo: vendedor (produtos só ver) não cria, não edita, não reajusta;
 *     perfil vazio recebe 403 ACCESS_* em toda rota do fragmento f2-catalogo (inventário);
 *   - códigos fiscais conferidos contra as tabelas oficiais da A5 (amostra oficial de 50 linhas):
 *     NCM/CEST/NBS/cClassTrib fora da tabela → 422 FISCAL_CODE_UNKNOWN; fora de vigência → aceito com o
 *     aviso FISCAL_CODE_NOT_VALID_ON (F4-B6); tabela vazia → aceito com aviso FISCAL_CODES_UNVERIFIED; máscara aceita;
 *   - aviso NCM_MISSING; kit com componente inativo 422; SKU repetido 409; em uso 409;
 *   - idempotência: mesma idempotencyKey devolve o mesmo item (um só); duplicar;
 *   - reajuste: prévia + aplicação mudam só os filtrados; mesma chave não reaplica; preço mudado
 *     depois da prévia 409 PRICE_ADJUSTMENT_STALE; prévia vencida 409; prévia de outra pessoa 400;
 *   - auditoria na mesma transação: falha da trilha desfaz a escrita (503, nada gravado).
 */
const fixtures = fileURLToPath(new URL('./fixtures/tabelas-fiscais/', import.meta.url));
const TODAY = new Date('2026-12-02T15:00:00.000Z');
const tenant = 'tenant-b4';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());

const KNOWN = { ncm: '10061010', cest: '0100100', nbs: '101011100', cclasstrib: '000001' } as const;

const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' | 'proprio' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  comprador: { id: 'user-comprador', companyRole: 'operator', tenantRole: 'operator', preset: 'comprador' },
  comprador2: { id: 'user-comprador-2', companyRole: 'operator', tenantRole: 'operator', preset: 'comprador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  leitura: { id: 'user-leitura', companyRole: 'operator', tenantRole: 'operator', preset: 'somente_leitura' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
  // F2-FIX2: produtos "só os seus" (ver, criar, editar e excluir só o que é dele).
  proprio: { id: 'user-proprio', companyRole: 'operator', tenantRole: 'operator', preset: 'proprio' },
};

let sampleRows: FiscalReferenceRow[] = [];
beforeAll(async () => {
  sampleRows = (await readFiscalReferenceDirectory(fixtures)).tables.flatMap((table) => table.rows);
});

/** Tabela fiscal que o teste muda no meio (vigência encerrada depois de cadastrar). */
class MutableFiscalRepository implements FiscalReferenceRepository {
  constructor(public rows: FiscalReferenceRow[]) {}
  private inner(): InMemoryFiscalReferenceRepository {
    return new InMemoryFiscalReferenceRepository(this.rows);
  }
  search(input: FiscalReferenceSearchInput): Promise<FiscalReferenceMatch[]>;
  search(type: FiscalCodeType, q: string, on: string, tenantId: string): Promise<FiscalReferenceEntry[]>;
  search(first: FiscalReferenceSearchInput | FiscalCodeType, q = '', on = '', tenantId = ''): Promise<FiscalReferenceMatch[] | FiscalReferenceEntry[]> {
    return typeof first === 'string' ? this.inner().search(first, q, on, tenantId) : this.inner().search(first);
  }
  findByCode(input: Parameters<FiscalReferenceRepository['findByCode']>[0]): Promise<FiscalReferenceVigency[]> {
    return this.inner().findByCode(input);
  }
  findValid(type: FiscalCodeType, code: string, on: string, tenantId: string): Promise<FiscalReferenceEntry | null> {
    return this.inner().findValid(type, code, on, tenantId);
  }
  hasAny(type: Parameters<FiscalReferenceRepository['hasAny']>[0]): Promise<boolean> {
    return this.inner().hasAny(type);
  }
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

type FixtureOptions = { fiscalRows?: FiscalReferenceRow[]; audit?: AuditSink; now?: () => number };

async function buildFixture(options: FixtureOptions = {}) {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  const ownOnly = access.addProfile(scopeA, { name: 'Produtos só os seus', grants: [{ resource: 'products', actions: ['view', 'create', 'edit', 'delete'], ownOnly: true }] });
  for (const actor of Object.values(actors)) {
    const profile = actor.preset === 'vazio' ? empty : actor.preset === 'proprio' ? ownOnly : presets[actor.preset];
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const repository = new InMemoryCatalogRepository();
  const store = new InMemoryAuditTrailStore();
  const fiscalRepository = new MutableFiscalRepository(options.fiscalRows ?? sampleRows);
  let clock = options.now ?? (() => TODAY.getTime());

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
      actorId: actor.id,
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [companyA],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerCatalogRoutes(app, config, {
    backend: inMemoryCatalogBackend(repository),
    fiscal: new FiscalReferenceService({ repository: fiscalRepository }),
    audit: options.audit ?? new AuditTrailService({ repository: store, nodeEnv: 'test' }),
    now: () => clock(),
  });
  await app.ready();
  return {
    app,
    repository,
    store,
    fiscalRepository,
    setClock: (next: () => number) => { clock = next; },
  };
}

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: string | null, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {}, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

let keySequence = 0;
const key = () => `chave-b4-${String(++keySequence).padStart(6, '0')}`;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function product(overrides: Record<string, unknown> = {}) {
  return { type: 'produto', name: 'Arroz tipo 1', sku: `ARZ-${++keySequence}`, unit: 'UN', salePriceCents: 2990, fiscal: { ncm: KNOWN.ncm }, idempotencyKey: key(), ...overrides };
}

async function create(app: FastifyInstance, overrides: Record<string, unknown> = {}, actor = 'dono') {
  const response = await call(app, actor, 'POST', '/api/catalog/items', product(overrides));
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data.item as { id: string; version: string; sku: string; salePriceCents: number; fiscal: Record<string, unknown> };
}

describe('F2-B4: acesso decidido pelo perfil antes do corpo', () => {
  it('sem sessão: 401 e nada lido', async () => {
    const { app } = await buildFixture();
    expect((await call(app, null, 'GET', '/api/catalog/items')).status).toBe(401);
    expect((await call(app, null, 'POST', '/api/catalog/items', product())).status).toBe(401);
  });

  it('vendedor (produtos: só ver) lista, mas não cria, não edita, não exclui e não reajusta (403 ACCESS_ACTION_DENIED)', async () => {
    const { app, repository } = await buildFixture();
    const item = await create(app);
    expect((await call(app, 'vendedor', 'GET', '/api/catalog/items')).status).toBe(200);
    expect((await call(app, 'vendedor', 'GET', `/api/catalog/items/${item.id}`)).status).toBe(200);
    const denied = await call(app, 'vendedor', 'POST', '/api/catalog/items', product());
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect(denied.body.error?.message).toBe('Você não tem permissão para criar produtos.');
    expect((await call(app, 'vendedor', 'PATCH', `/api/catalog/items/${item.id}`, { salePriceCents: 1 })).body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect((await call(app, 'vendedor', 'DELETE', `/api/catalog/items/${item.id}`)).body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect((await call(app, 'vendedor', 'POST', '/api/catalog/price-adjustments/preview', { filter: {}, mode: 'percentual', value: 1000, rounding: 'nenhum' })).body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect((await repository.list(scopeA, { page: 1, pageSize: 50 })).total).toBe(1);
    expect((await repository.get(scopeA, item.id))?.salePriceCents).toBe(2990);
  });

  it('comprador (produtos: ver, criar, editar) cria e edita, mas não exclui', async () => {
    const { app } = await buildFixture();
    const item = await create(app, {}, 'comprador');
    expect((await call(app, 'comprador', 'PATCH', `/api/catalog/items/${item.id}`, { salePriceCents: 3190, version: item.version })).status).toBe(200);
    expect((await call(app, 'comprador', 'DELETE', `/api/catalog/items/${item.id}`)).body.error?.code).toBe('ACCESS_ACTION_DENIED');
  });

  it('perfil vazio: toda rota do fragmento f2-catalogo nega com 403 ACCESS_*, mesmo com corpo vazio', async () => {
    const { app } = await buildFixture();
    const problems: string[] = [];
    for (const route of Object.keys(catalogRouteAccess.routes)) {
      const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PATCH' | 'DELETE', string];
      const url = path.replace(/:[A-Za-z]+/gu, uuid(9));
      const response = await call(app, 'vazio', method, url, method === 'GET' || method === 'DELETE' ? undefined : {});
      if (response.status !== 403 || !response.body.error?.code.startsWith('ACCESS_')) problems.push(`${route} → ${response.status} ${response.body.error?.code}`);
    }
    expect(problems).toEqual([]);
  });

  it('o fragmento f2-catalogo tem decisão para exatamente as rotas registradas pelo plugin, todas por perfil (deny)', async () => {
    const registered: string[] = [];
    const app = Fastify();
    apps.push(app);
    app.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) if (method !== 'HEAD') registered.push(`${method} ${route.url}`);
    });
    await registerCatalogRoutes(app, config, { backend: inMemoryCatalogBackend(new InMemoryCatalogRepository()) });
    await app.ready();
    expect(registered.sort()).toEqual(Object.keys(catalogRouteAccess.routes).sort());
    expect(catalogRouteAccess.name).toBe('f2-catalogo');
    for (const decision of Object.values(catalogRouteAccess.routes)) {
      expect(decision.kind).toBe('profile');
      if (decision.kind === 'profile') expect(decision.probe).toBe('deny');
    }
  });
});

describe('F2-B4: códigos fiscais conferidos contra as tabelas oficiais (A5)', () => {
  it('produto sem NCM é criado com aviso NCM_MISSING', async () => {
    const { app } = await buildFixture();
    const response = await call(app, 'dono', 'POST', '/api/catalog/items', product({ fiscal: {} }));
    expect(response.status).toBe(201);
    expect(response.body.data.warnings.map((warning: { code: string }) => warning.code)).toEqual(['NCM_MISSING']);
  });

  it('NCM com 8 dígitos que não está na tabela oficial → 422 FISCAL_CODE_UNKNOWN com o campo, nada gravado', async () => {
    const { app, repository } = await buildFixture();
    const response = await call(app, 'dono', 'POST', '/api/catalog/items', product({ fiscal: { ncm: '99999999' } }));
    expect(response.status).toBe(422);
    expect(response.body.error?.code).toBe('FISCAL_CODE_UNKNOWN');
    expect(response.body.error?.message).toContain('9999.99.99');
    expect(response.body.error?.details?.fields).toEqual([{ field: 'fiscal.ncm', code: '99999999', reason: 'not_found' }]);
    expect((await repository.list(scopeA, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it('NCM, CEST, NBS e cClassTrib da tabela oficial (com ou sem máscara) são aceitos e gravados só com dígitos', async () => {
    const { app } = await buildFixture();
    const response = await call(app, 'dono', 'POST', '/api/catalog/items', product({ fiscal: { ncm: '1006.10.10', cest: '01.001.00', cClassTrib: KNOWN.cclasstrib } }));
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.data.item.fiscal).toMatchObject({ ncm: KNOWN.ncm, cest: KNOWN.cest, cClassTrib: KNOWN.cclasstrib });
    expect(response.body.data.warnings).toEqual([]);
    const service = await call(app, 'dono', 'POST', '/api/catalog/items', product({ type: 'servico', unit: 'H', fiscal: { nbs: '1.0101.11.00' } }));
    expect(service.status, JSON.stringify(service.body)).toBe(201);
    expect(service.body.data.item.fiscal.nbs).toBe(KNOWN.nbs);
  });

  it('CEST, NBS e cClassTrib fora da tabela → 422 FISCAL_CODE_UNKNOWN listando todos os campos', async () => {
    const { app } = await buildFixture();
    const response = await call(app, 'dono', 'POST', '/api/catalog/items', product({ fiscal: { ncm: KNOWN.ncm, cest: '9999999', nbs: '199999999', cClassTrib: '999999' } }));
    expect(response.status).toBe(422);
    expect(response.body.error?.code).toBe('FISCAL_CODE_UNKNOWN');
    expect(response.body.error?.details?.fields.map((field: { field: string }) => field.field)).toEqual(['fiscal.cest', 'fiscal.nbs', 'fiscal.cClassTrib']);
  });

  it('código que existe mas não vale hoje → 201 com o aviso FISCAL_CODE_NOT_VALID_ON (F4-B6: o cadastro não bloqueia)', async () => {
    const rows = sampleRows.map((row) => (row.type === 'ncm' && row.code === KNOWN.ncm ? { ...row, validTo: '2026-06-30' } : row));
    const { app } = await buildFixture({ fiscalRows: rows });
    const response = await call(app, 'dono', 'POST', '/api/catalog/items', product());
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.data.warnings).toEqual([
      expect.objectContaining({ code: 'FISCAL_CODE_NOT_VALID_ON', severity: 'warning', field: 'fiscal.ncm', message: expect.stringContaining('30/06/2026') }),
    ]);
    // A leitura do item repete o aviso.
    const read = await call(app, 'dono', 'GET', `/api/catalog/items/${response.body.data.item.id}`);
    expect(read.body.data.warnings.map((warning: { code: string }) => warning.code)).toEqual(['FISCAL_CODE_NOT_VALID_ON']);
  });

  it('tabela ainda não carregada: código de formato certo é aceito com aviso FISCAL_CODES_UNVERIFIED', async () => {
    const { app } = await buildFixture({ fiscalRows: [] });
    const response = await call(app, 'dono', 'POST', '/api/catalog/items', product({ fiscal: { ncm: '99999999', cest: '9999999' } }));
    expect(response.status).toBe(201);
    expect(response.body.data.warnings).toEqual([
      expect.objectContaining({ code: 'FISCAL_CODES_UNVERIFIED', severity: 'warning', field: 'fiscal.ncm' }),
      expect.objectContaining({ code: 'FISCAL_CODES_UNVERIFIED', severity: 'warning', field: 'fiscal.cest' }),
    ]);
  });

  it('formato errado continua 422 CATALOG_ITEM_INVALID (regra do catálogo), sem consultar a tabela', async () => {
    const { app } = await buildFixture();
    const response = await call(app, 'dono', 'POST', '/api/catalog/items', product({ fiscal: { ncm: '1006' } }));
    expect(response.status).toBe(422);
    expect(response.body.error?.code).toBe('CATALOG_ITEM_INVALID');
    expect(response.body.error?.details?.issues).toEqual([expect.objectContaining({ code: 'FISCAL_FORMAT_INVALID', field: 'fiscal.ncm' })]);
  });

  it('PATCH só reconfere o código que mudou: NCM que saiu de vigência não trava a troca de preço', async () => {
    const { app, fiscalRepository } = await buildFixture();
    const item = await create(app);
    fiscalRepository.rows = fiscalRepository.rows.map((row) => (row.type === 'ncm' && row.code === KNOWN.ncm ? { ...row, validTo: '2026-06-30' } : row));
    const price = await call(app, 'dono', 'PATCH', `/api/catalog/items/${item.id}`, { salePriceCents: 3190, version: item.version });
    expect(price.status, JSON.stringify(price.body)).toBe(200);
    expect(price.body.data.item.salePriceCents).toBe(3190);
    const ncm = await call(app, 'dono', 'PATCH', `/api/catalog/items/${item.id}`, { fiscal: { ncm: '99999999' } });
    expect(ncm.body.error?.code).toBe('FISCAL_CODE_UNKNOWN');
  });
});

describe('F2-B4: itens', () => {
  it('kit com componente inativo → 422 CATALOG_ITEM_INVALID (KIT_COMPONENT_INACTIVE)', async () => {
    const { app } = await buildFixture();
    const component = await create(app, { active: false });
    const response = await call(app, 'dono', 'POST', '/api/catalog/items', product({
      type: 'kit', unit: 'KIT', fiscal: { ncm: KNOWN.ncm }, kit: { pricing: 'soma', components: [{ componentItemId: component.id, quantity: '2', unitPriceCents: 1000 }] },
    }));
    expect(response.status).toBe(422);
    expect(response.body.error?.code).toBe('CATALOG_ITEM_INVALID');
    expect(response.body.error?.details?.issues).toEqual([expect.objectContaining({ code: 'KIT_COMPONENT_INACTIVE' })]);
  });

  it('mesma idempotencyKey devolve o mesmo item (um só); chave nova com o mesmo SKU → 409 SKU_DUPLICATE', async () => {
    const { app, repository, store } = await buildFixture();
    const body = product();
    const first = await call(app, 'dono', 'POST', '/api/catalog/items', body);
    const second = await call(app, 'dono', 'POST', '/api/catalog/items', body);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data.item.id).toBe(first.body.data.item.id);
    expect((await repository.list(scopeA, { page: 1, pageSize: 50 })).total).toBe(1);
    expect(store.rows.filter((row) => row.action === 'catalog.item.create')).toHaveLength(1);
    const duplicate = await call(app, 'dono', 'POST', '/api/catalog/items', { ...body, idempotencyKey: key() });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error?.code).toBe('SKU_DUPLICATE');
  });

  it('chave de outra pessoa não devolve o item dela (cada um tem o seu)', async () => {
    const { app } = await buildFixture();
    const idempotencyKey = key();
    const first = await call(app, 'comprador', 'POST', '/api/catalog/items', product({ idempotencyKey }));
    const second = await call(app, 'comprador2', 'POST', '/api/catalog/items', product({ idempotencyKey }));
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data.item.id).not.toBe(first.body.data.item.id);
  });

  it('idempotencyKey é obrigatória (8 a 200 caracteres) e campo desconhecido é recusado (400)', async () => {
    const { app } = await buildFixture();
    const { idempotencyKey: _omit, ...withoutKey } = product();
    expect((await call(app, 'dono', 'POST', '/api/catalog/items', withoutKey)).status).toBe(400);
    expect((await call(app, 'dono', 'POST', '/api/catalog/items', product({ idempotencyKey: 'curta' }))).status).toBe(400);
    expect((await call(app, 'dono', 'POST', '/api/catalog/items', product({ ownerId: 'outra-pessoa' }))).status).toBe(400);
    expect((await call(app, 'dono', 'POST', '/api/catalog/items', product({ isDemo: true }))).status).toBe(400);
  });

  it('lista com filtros (tipo, busca, ativo, categoria) e paginação; detalhe 404 para id inexistente', async () => {
    const { app } = await buildFixture();
    await create(app, { name: 'Feijão carioca' });
    await create(app, { name: 'Café torrado', active: false });
    await create(app, { type: 'servico', name: 'Instalação', unit: 'H', fiscal: { nbs: KNOWN.nbs } });
    const all = await call(app, 'leitura', 'GET', '/api/catalog/items?pageSize=2');
    expect(all.status).toBe(200);
    expect(all.body.data).toMatchObject({ total: 3, page: 1, pageSize: 2 });
    expect(all.body.data.items).toHaveLength(2);
    expect((await call(app, 'dono', 'GET', '/api/catalog/items?type=servico')).body.data.total).toBe(1);
    expect((await call(app, 'dono', 'GET', '/api/catalog/items?q=feijao')).body.data.items[0].name).toBe('Feijão carioca');
    expect((await call(app, 'dono', 'GET', '/api/catalog/items?active=false')).body.data.total).toBe(1);
    expect((await call(app, 'dono', 'GET', '/api/catalog/items?pageSize=500')).status).toBe(400);
    const missing = await call(app, 'dono', 'GET', `/api/catalog/items/${uuid(1)}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error?.code).toBe('CATALOG_ITEM_NOT_FOUND');
  });

  it('excluir: componente de kit → 409 CATALOG_ITEM_IN_USE ("Inative"); livre → 204 e some', async () => {
    const { app } = await buildFixture();
    const component = await create(app);
    await create(app, { type: 'kit', unit: 'KIT', kit: { pricing: 'soma', components: [{ componentItemId: component.id, quantity: '1', unitPriceCents: 500 }] } });
    const inUse = await call(app, 'dono', 'DELETE', `/api/catalog/items/${component.id}`);
    expect(inUse.status).toBe(409);
    expect(inUse.body.error?.code).toBe('CATALOG_ITEM_IN_USE');
    expect(inUse.body.error?.message).toContain('Inative');
    const free = await create(app);
    expect((await call(app, 'dono', 'DELETE', `/api/catalog/items/${free.id}`)).status).toBe(204);
    expect((await call(app, 'dono', 'GET', `/api/catalog/items/${free.id}`)).status).toBe(404);
  });

  it('duplicar cria outro item com SKU livre, nome "(cópia)" e sem código de barras; mesma chave devolve a mesma cópia', async () => {
    const { app, store } = await buildFixture();
    const source = await create(app, { sku: 'CAM-01', name: 'Camiseta', gtin: '7891234567895', format: 'com_variacao', variants: [{ attributes: { Cor: 'Azul' }, sku: 'CAM-01-AZ', gtin: '7891234567895' }] });
    const idempotencyKey = key();
    const copy = await call(app, 'dono', 'POST', `/api/catalog/items/${source.id}/duplicate`, { idempotencyKey });
    expect(copy.status, JSON.stringify(copy.body)).toBe(201);
    expect(copy.body.data.item).toMatchObject({ name: 'Camiseta (cópia)', sku: 'CAM-01-COPIA' });
    expect(copy.body.data.item.gtin).toBeUndefined();
    expect(copy.body.data.item.variants).toEqual([expect.objectContaining({ sku: 'CAM-01-AZ-COPIA', attributes: { Cor: 'Azul' } })]);
    expect(copy.body.data.item.variants[0].gtin).toBeUndefined();
    const again = await call(app, 'dono', 'POST', `/api/catalog/items/${source.id}/duplicate`, { idempotencyKey });
    expect(again.body.data.item.id).toBe(copy.body.data.item.id);
    const second = await call(app, 'dono', 'POST', `/api/catalog/items/${source.id}/duplicate`, { idempotencyKey: key() });
    expect(second.body.data.item.sku).toBe('CAM-01-COPIA-2');
    expect(store.rows.filter((row) => row.action === 'catalog.item.duplicate')).toHaveLength(2);
  });

  it('FIX-REV-E: preço sem versão → 400; com a versão velha → 409 que diz quem mudou e o preço de agora; só a descrição não mexe no preço', async () => {
    const { app, repository } = await buildFixture();
    const item = await create(app);
    const url = `/api/catalog/items/${item.id}`;
    expect((await call(app, 'dono', 'PATCH', url, { salePriceCents: 1 })).body.error?.code).toBe('CATALOG_VERSION_REQUIRED');
    const raised = await call(app, 'comprador', 'PATCH', url, { salePriceCents: 3190, version: item.version });
    const stale = await call(app, 'dono', 'PATCH', url, { salePriceCents: 2990, version: item.version });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'CATALOG_ITEM_CHANGED']);
    expect(stale.body.error?.details).toMatchObject({ changedBy: 'outra_pessoa', current: { salePriceCents: 3190, version: raised.body.data.item.version } });
    expect((await call(app, 'dono', 'PATCH', url, { description: 'Só a descrição' })).status).toBe(200);
    expect((await repository.get(scopeA, item.id))?.salePriceCents).toBe(3190);
  });

  it('auditoria na mesma transação: grava catalog.item.create/update/delete; falha da trilha → 503 e nada gravado', async () => {
    const { app, store } = await buildFixture();
    const item = await create(app);
    await call(app, 'dono', 'PATCH', `/api/catalog/items/${item.id}`, { salePriceCents: 3990, version: item.version });
    await call(app, 'dono', 'DELETE', `/api/catalog/items/${item.id}`);
    expect(store.rows.map((row) => [row.action, row.resource, row.recordId])).toEqual([
      ['catalog.item.create', 'catalog_items', item.id],
      ['catalog.item.update', 'catalog_items', item.id],
      ['catalog.item.delete', 'catalog_items', item.id],
    ]);
    expect(store.rows[1]!.changes).toMatchObject({ salePriceCents: [2990, 3990] });

    const failing: AuditSink = { record: async () => { throw new Error('trilha fora do ar'); } };
    const broken = await buildFixture({ audit: failing });
    const response = await call(broken.app, 'dono', 'POST', '/api/catalog/items', product());
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('AUDIT_WRITE_FAILED');
    expect((await broken.repository.list(scopeA, { page: 1, pageSize: 50 })).total).toBe(0);
  });
});

describe('F2-B4: categorias', () => {
  it('cria, lista, renomeia e exclui; nome repetido 409; com item dentro 409', async () => {
    const { app, store } = await buildFixture();
    const created = await call(app, 'dono', 'POST', '/api/catalog/categories', { name: 'Grãos' });
    expect(created.status).toBe(201);
    const id = created.body.data.category.id as string;
    expect((await call(app, 'dono', 'POST', '/api/catalog/categories', { name: 'grãos' })).body.error?.code).toBe('CATEGORY_DUPLICATE');
    expect((await call(app, 'leitura', 'GET', '/api/catalog/categories')).body.data.items).toEqual([expect.objectContaining({ id, name: 'Grãos' })]);
    expect((await call(app, 'dono', 'PATCH', `/api/catalog/categories/${id}`, { name: 'Grãos e cereais' })).body.data.category.name).toBe('Grãos e cereais');
    await create(app, { categoryId: id });
    expect((await call(app, 'dono', 'DELETE', `/api/catalog/categories/${id}`)).body.error?.code).toBe('CATEGORY_IN_USE');
    const other = await call(app, 'dono', 'POST', '/api/catalog/categories', { name: 'Limpeza' });
    expect((await call(app, 'dono', 'DELETE', `/api/catalog/categories/${other.body.data.category.id}`)).status).toBe(204);
    expect(store.rows.map((row) => row.action).filter((action) => action.startsWith('catalog.category'))).toEqual([
      'catalog.category.create', 'catalog.category.update', 'catalog.category.create', 'catalog.category.delete',
    ]);
    expect((await call(app, 'dono', 'POST', '/api/catalog/items', product({ categoryId: uuid(77) }))).body.error?.code).toBe('CATEGORY_NOT_FOUND');
  });
});

describe('F2-B4: reajuste de preço em lote', () => {
  async function seedCategory(app: FastifyInstance, name: string): Promise<string> {
    return (await call(app, 'dono', 'POST', '/api/catalog/categories', { name })).body.data.category.id as string;
  }

  it('prévia + aplicação atualizam só os itens filtrados; a mesma idempotencyKey não reaplica', async () => {
    const { app, repository, store } = await buildFixture();
    const graos = await seedCategory(app, 'Grãos');
    const arroz = await create(app, { name: 'Arroz', salePriceCents: 990, categoryId: graos });
    const feijao = await create(app, { name: 'Feijão', salePriceCents: 1500, categoryId: graos });
    const outro = await create(app, { name: 'Sabão', salePriceCents: 500 });

    const preview = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments/preview', { filter: { categoryId: graos }, mode: 'percentual', value: 1000, rounding: 'final_90' });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.data.count).toBe(2);
    expect(preview.body.data.rows).toEqual([
      { id: arroz.id, name: 'Arroz', beforeCents: 990, afterCents: 1090 },
      { id: feijao.id, name: 'Feijão', beforeCents: 1500, afterCents: 1690 },
    ]);
    // A prévia não muda nada.
    expect((await repository.get(scopeA, arroz.id))?.salePriceCents).toBe(990);

    const idempotencyKey = key();
    const applied = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments', { previewToken: preview.body.data.previewToken, idempotencyKey });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.data).toEqual({ updated: 2 });
    expect((await repository.get(scopeA, arroz.id))?.salePriceCents).toBe(1090);
    expect((await repository.get(scopeA, feijao.id))?.salePriceCents).toBe(1690);
    expect((await repository.get(scopeA, outro.id))?.salePriceCents).toBe(500);

    const again = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments', { previewToken: preview.body.data.previewToken, idempotencyKey });
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ updated: 2 });
    expect((await repository.get(scopeA, arroz.id))?.salePriceCents).toBe(1090);
    const events = store.rows.filter((row) => row.action === 'catalog.price_adjustment');
    expect(events).toHaveLength(1);
    expect(events[0]!.summary).toContain('2 itens');
  });

  it('preço mudou depois da prévia → 409 PRICE_ADJUSTMENT_STALE e nada muda', async () => {
    const { app, repository } = await buildFixture();
    const arroz = await create(app, { salePriceCents: 990 });
    const other = await create(app, { salePriceCents: 100 });
    const preview = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments/preview', { filter: {}, mode: 'somar', value: 10, rounding: 'nenhum' });
    await call(app, 'dono', 'PATCH', `/api/catalog/items/${arroz.id}`, { salePriceCents: 1000, version: arroz.version });
    const response = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments', { previewToken: preview.body.data.previewToken, idempotencyKey: key() });
    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('PRICE_ADJUSTMENT_STALE');
    expect(response.body.error?.message).toBe('Os preços mudaram. Gere a prévia de novo.');
    expect((await repository.get(scopeA, other.id))?.salePriceCents).toBe(100);
  });

  it('prévia vencida (10 min) → 409 PRICE_ADJUSTMENT_EXPIRED; prévia de outra pessoa → 400 PRICE_ADJUSTMENT_TOKEN_INVALID', async () => {
    const fixture = await buildFixture();
    await create(fixture.app);
    const preview = await call(fixture.app, 'dono', 'POST', '/api/catalog/price-adjustments/preview', { filter: {}, mode: 'definir', value: 1990, rounding: 'nenhum' });
    const token = preview.body.data.previewToken as string;
    const other = await call(fixture.app, 'comprador', 'POST', '/api/catalog/price-adjustments', { previewToken: token, idempotencyKey: key() });
    expect(other.status).toBe(400);
    expect(other.body.error?.code).toBe('PRICE_ADJUSTMENT_TOKEN_INVALID');
    fixture.setClock(() => TODAY.getTime() + PRICE_ADJUSTMENT_TOKEN_TTL_MS + 1);
    const expired = await call(fixture.app, 'dono', 'POST', '/api/catalog/price-adjustments', { previewToken: token, idempotencyKey: key() });
    expect(expired.status).toBe(409);
    expect(expired.body.error?.code).toBe('PRICE_ADJUSTMENT_EXPIRED');
  });

  it('definir 0 → 422 PRICE_ADJUSTMENT_INVALID; somar que deixa preço negativo → 422 PRICE_ADJUSTMENT_NEGATIVE', async () => {
    const { app } = await buildFixture();
    await create(app, { salePriceCents: 100 });
    const zero = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments/preview', { filter: {}, mode: 'definir', value: 0, rounding: 'nenhum' });
    expect(zero.status).toBe(422);
    expect(zero.body.error?.code).toBe('PRICE_ADJUSTMENT_INVALID');
    const negative = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments/preview', { filter: {}, mode: 'somar', value: -500, rounding: 'nenhum' });
    expect(negative.status).toBe(422);
    expect(negative.body.error?.code).toBe('PRICE_ADJUSTMENT_NEGATIVE');
  });

  it('filtro por lista de itens e por tipo; kit com preço "soma" não entra', async () => {
    const { app } = await buildFixture();
    const a = await create(app, { salePriceCents: 1000 });
    const b = await create(app, { salePriceCents: 2000 });
    await create(app, { type: 'kit', unit: 'KIT', kit: { pricing: 'soma', components: [{ componentItemId: a.id, quantity: '1', unitPriceCents: 1000 }] } });
    const byIds = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments/preview', { filter: { itemIds: [b.id] }, mode: 'somar', value: 100, rounding: 'nenhum' });
    expect(byIds.body.data.rows).toEqual([expect.objectContaining({ id: b.id, beforeCents: 2000, afterCents: 2100 })]);
    const kits = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments/preview', { filter: { type: 'kit' }, mode: 'somar', value: 100, rounding: 'nenhum' });
    expect(kits.body.data).toMatchObject({ count: 0, rows: [] });
  });
});

/*
 * F2-FIX2 (auditoria DeepSeek da onda 2), catálogo:
 *   - item 3: avisos fiscais depois do commit não transformam escrita gravada em 503;
 *   - item 4: reajuste em lote recalcula, na mesma transação, o preço dos kits "soma" que usam
 *     os itens reajustados (componente que seguia o preço do item acompanha; preço negociado no
 *     kit fica como está);
 *   - item 5: o dono do item é reconferido com a linha travada, dentro da transação.
 */
describe('F2-FIX2: catálogo', () => {
  it('tabela fiscal fora do ar depois de gravar: 201/200 com o item gravado e o aviso FISCAL_WARNINGS_UNAVAILABLE (não 503)', async () => {
    const { app, repository, fiscalRepository, store } = await buildFixture();
    const real = fiscalRepository.hasAny.bind(fiscalRepository);
    let calls = 0;
    // 1ª consulta (validação antes de gravar) responde; as seguintes (avisos depois do commit) falham.
    vi.spyOn(fiscalRepository, 'hasAny').mockImplementation(async (type) => {
      calls += 1;
      if (calls === 1) return real(type);
      throw new Error('tabela fiscal fora do ar');
    });
    const created = await call(app, 'dono', 'POST', '/api/catalog/items', product());
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.data.item.id as string;
    expect(await repository.get(scopeA, id)).not.toBeNull();
    expect(created.body.data.warnings).toEqual([expect.objectContaining({ code: 'FISCAL_WARNINGS_UNAVAILABLE', severity: 'warning' })]);

    // PATCH sem código fiscal novo: grava e responde 200 mesmo com a tabela fora do ar.
    const patched = await call(app, 'dono', 'PATCH', `/api/catalog/items/${id}`, { salePriceCents: 4990, version: created.body.data.item.version });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.data.item.salePriceCents).toBe(4990);
    expect((await repository.get(scopeA, id))?.salePriceCents).toBe(4990);
    expect(patched.body.data.warnings).toEqual([expect.objectContaining({ code: 'FISCAL_WARNINGS_UNAVAILABLE' })]);
    expect(store.rows.map((row) => row.action)).toEqual(['catalog.item.create', 'catalog.item.update']);

    // Duplicar e ler o detalhe também não viram 503.
    const copy = await call(app, 'dono', 'POST', `/api/catalog/items/${id}/duplicate`, {});
    expect(copy.status, JSON.stringify(copy.body)).toBe(201);
    expect((await call(app, 'dono', 'GET', `/api/catalog/items/${id}`)).status).toBe(200);
  });

  it('reajuste em lote recalcula na mesma transação o kit "soma" que usa o item reajustado; preço negociado no kit não muda', async () => {
    const { app, repository, store } = await buildFixture();
    const component = await create(app, { name: 'Componente', salePriceCents: 1000 });
    const other = await create(app, { name: 'Outro componente', salePriceCents: 300 });
    const followKit = await create(app, {
      type: 'kit', unit: 'KIT', name: 'Kit que segue',
      kit: { pricing: 'soma', components: [{ componentItemId: component.id, quantity: '2', unitPriceCents: 1000 }, { componentItemId: other.id, quantity: '1', unitPriceCents: 300 }] },
    });
    const negotiatedKit = await create(app, {
      type: 'kit', unit: 'KIT', name: 'Kit negociado',
      kit: { pricing: 'soma', components: [{ componentItemId: component.id, quantity: '1', unitPriceCents: 800 }] },
    });
    expect(followKit.salePriceCents).toBe(2300);
    expect(negotiatedKit.salePriceCents).toBe(800);

    const preview = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments/preview', { filter: { itemIds: [component.id] }, mode: 'percentual', value: 1000, rounding: 'nenhum' });
    expect(preview.body.data.rows).toEqual([expect.objectContaining({ id: component.id, beforeCents: 1000, afterCents: 1100 })]);
    const applied = await call(app, 'dono', 'POST', '/api/catalog/price-adjustments', { previewToken: preview.body.data.previewToken, idempotencyKey: key() });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.data).toEqual({ updated: 1 });

    const kit = await repository.get(scopeA, followKit.id);
    expect(kit?.kit?.components.map((entry) => entry.unitPriceCents)).toEqual([1100, 300]);
    expect(kit?.salePriceCents).toBe(2500);
    const negotiated = await repository.get(scopeA, negotiatedKit.id);
    expect(negotiated?.kit?.components.map((entry) => entry.unitPriceCents)).toEqual([800]);
    expect(negotiated?.salePriceCents).toBe(800);
    const event = store.rows.find((row) => row.action === 'catalog.price_adjustment');
    expect(event?.summary).toContain('1 kit');
  });

  it('"só os seus" em produtos: categoria é da empresa inteira, então mudar e excluir são recusados, exista ou não', async () => {
    const { app } = await buildFixture();
    const id = (await call(app, 'dono', 'POST', '/api/catalog/categories', { name: 'Grãos' })).body.data.category.id as string;
    for (const target of [id, '00000000-0000-4000-8000-0000000000ff']) {
      for (const [method, payload] of [['PATCH', { name: 'Outro nome' }], ['DELETE', undefined]] as const) {
        const answer = await call(app, 'proprio', method, `/api/catalog/categories/${target}`, payload);
        expect([answer.status, answer.body.error?.code], method).toEqual([403, 'ACCESS_OWN_ONLY']);
      }
    }
    expect((await call(app, 'dono', 'GET', '/api/catalog/categories')).body.data.items).toEqual([expect.objectContaining({ id, name: 'Grãos' })]);
  });

  it('PATCH e DELETE reconferem o dono com o item travado: dono trocado no meio → 403 ACCESS_OWN_ONLY e nada muda', async () => {
    const { app, repository, store } = await buildFixture();
    const mine = await create(app, { name: 'Meu item' }, 'proprio');
    const internals = repository as unknown as { state: { items: Map<string, { item: { ownerId: string } }> } };
    const original = repository.get.bind(repository);
    // A rota lê o item (dono = proprio) e confere; logo depois o dono muda (outra requisição).
    const steal = () => vi.spyOn(repository, 'get').mockImplementationOnce(async (scope, id) => {
      const found = await original(scope, id);
      internals.state.items.get(id)!.item.ownerId = 'user-dono';
      return found;
    });

    steal();
    const patched = await call(app, 'proprio', 'PATCH', `/api/catalog/items/${mine.id}`, { salePriceCents: 1, version: mine.version });
    expect(patched.status, JSON.stringify(patched.body)).toBe(404);
    expect(patched.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect((await original(scopeA, mine.id))?.salePriceCents).toBe(2990);

    internals.state.items.get(mine.id)!.item.ownerId = actors.proprio!.id;
    steal();
    const deleted = await call(app, 'proprio', 'DELETE', `/api/catalog/items/${mine.id}`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(404);
    expect(deleted.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect(await original(scopeA, mine.id)).not.toBeNull();
    expect(store.rows.map((row) => row.action)).toEqual(['catalog.item.create']);
  });
});

describe('F2-FIX14: código exato (leitor do Caixa)', () => {
  it('?code= acha só o SKU (sem caixa) ou o GTIN exato do item ou da variação; parte do código não acha; código longo 400', async () => {
    const { app } = await buildFixture();
    const box = await create(app, { name: 'Caixa 10', sku: 'CX-10', gtin: '7891234567895' });
    await create(app, { name: 'Caixa 100', sku: 'CX-100' });
    const shirt = await create(app, {
      name: 'Camiseta', sku: 'CAM-FIX14', format: 'com_variacao',
      variants: [{ attributes: { Tamanho: 'P' }, sku: 'CAM-FIX14-P', gtin: '7891234567802' }, { attributes: { Tamanho: 'M' }, sku: 'CAM-FIX14-M' }],
    });
    const byCode = async (code: string) => {
      const response = await call(app, 'leitura', 'GET', `/api/catalog/items?code=${encodeURIComponent(code)}`);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return (response.body.data.items as Array<{ id: string }>).map((item) => item.id);
    };
    expect(await byCode('cx-10')).toEqual([box.id]);
    expect(await byCode(' 7891234567895 ')).toEqual([box.id]);
    expect(await byCode('cam-fix14-m')).toEqual([shirt.id]);
    expect(await byCode('7891234567802')).toEqual([shirt.id]);
    expect(await byCode('789123456')).toEqual([]);
    expect(await byCode('CX-1')).toEqual([]);
    expect((await call(app, 'leitura', 'GET', `/api/catalog/items?code=${'9'.repeat(201)}`)).status).toBe(400);
  });
});

describe('F2-FIX15: variação em uso e ciclo de categoria pela API', () => {
  it('PATCH que tira variação usada num kit: 409 VARIANT_IN_USE com a mensagem em português; nada muda', async () => {
    const { app } = await buildFixture();
    const created = await call(app, 'dono', 'POST', '/api/catalog/items', product({
      format: 'com_variacao', variants: [{ attributes: { Cor: 'Azul' }, sku: `AZ-${++keySequence}` }, { attributes: { Cor: 'Preta' }, sku: `PR-${++keySequence}` }],
    }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const item = created.body.data.item as { id: string; version: string; variants: Array<{ id: string; attributes: Record<string, string>; sku: string }> };
    const [blue, black] = item.variants;
    const kit = await call(app, 'dono', 'POST', '/api/catalog/items', product({
      type: 'kit', kit: { pricing: 'fixo', components: [{ componentItemId: item.id, componentVariantId: blue!.id, quantity: '1', unitPriceCents: 2990 }] },
    }));
    expect(kit.status, JSON.stringify(kit.body)).toBe(201);
    const response = await call(app, 'dono', 'PATCH', `/api/catalog/items/${item.id}`, { variants: [{ id: black!.id, attributes: black!.attributes, sku: black!.sku }], version: item.version });
    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({
      code: 'VARIANT_IN_USE',
      message: 'Esta variação já foi usada (venda, orçamento, contrato, PDV, compra, tabela de preço, kit ou estoque). Inative a variação em vez de excluir.',
    });
    const after = await call(app, 'dono', 'GET', `/api/catalog/items/${item.id}`);
    expect((after.body.data.item as { variants: unknown[] }).variants).toHaveLength(2);
  });

  it('PATCH de categoria com pai dentro dela (A→B→A): 409 CATEGORY_CYCLE com a mensagem em português', async () => {
    const { app } = await buildFixture();
    const a = (await call(app, 'dono', 'POST', '/api/catalog/categories', { name: 'Bebidas' })).body.data.category.id as string;
    const b = (await call(app, 'dono', 'POST', '/api/catalog/categories', { name: 'Refrigerantes', parentId: a })).body.data.category.id as string;
    const response = await call(app, 'dono', 'PATCH', `/api/catalog/categories/${a}`, { parentId: b });
    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({
      code: 'CATEGORY_CYCLE',
      message: 'A categoria-pai escolhida fica dentro desta categoria (formaria um ciclo). Escolha outra categoria-pai.',
    });
  });
});

describe('F4 (ONB-T10): código de tributação nacional do serviço (cTribNac, Lista de Serviços Nacional)', () => {
  const ctribRow = (code: string, parentCode: string | null): FiscalReferenceRow => ({
    type: 'ctribnac', code, description: `Serviço ${code} SINTETICO`, validFrom: '2026-01-22', validTo: null,
    source: 'Anexo B SINTETICO', sourceVersion: 'v1.01 SINTETICO', attributes: {}, parentCode,
  });
  const rows = () => [...sampleRows, ctribRow('010701', '0107'), ctribRow('010702', '0107'), ctribRow('010101', '0101')];
  const service = (fiscal: Record<string, unknown>) => product({ type: 'servico', unit: 'H', fiscal });

  it('serviço com cTribNac da tabela (com ou sem máscara) e coerente com a LC 116 é gravado só com dígitos', async () => {
    const { app } = await buildFixture({ fiscalRows: rows() });
    const response = await call(app, 'dono', 'POST', '/api/catalog/items', service({ serviceCodeLc116: '01.07', cTribNac: '01.07.02' }));
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.data.item.fiscal).toMatchObject({ serviceCodeLc116: '01.07', cTribNac: '010702' });
    expect(response.body.data.warnings).toEqual([]);
  });

  it('cTribNac fora da tabela → 422 FISCAL_CODE_UNKNOWN com o campo, nada gravado', async () => {
    const { app, repository } = await buildFixture({ fiscalRows: rows() });
    const response = await call(app, 'dono', 'POST', '/api/catalog/items', service({ serviceCodeLc116: '01.07', cTribNac: '010799' }));
    expect(response.status).toBe(422);
    expect(response.body.error?.code).toBe('FISCAL_CODE_UNKNOWN');
    expect(response.body.error?.details?.fields).toEqual([{ field: 'fiscal.cTribNac', code: '010799', reason: 'not_found' }]);
    expect((await repository.list(scopeA, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it('cTribNac de outro item da LC 116, em produto ou fora do formato → 422 CATALOG_ITEM_INVALID', async () => {
    const { app } = await buildFixture({ fiscalRows: rows() });
    const mismatch = await call(app, 'dono', 'POST', '/api/catalog/items', service({ serviceCodeLc116: '01.07', cTribNac: '010101' }));
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error?.details?.issues).toEqual([expect.objectContaining({ code: 'CTRIBNAC_LC116_MISMATCH', field: 'fiscal.cTribNac' })]);
    const onProduct = await call(app, 'dono', 'POST', '/api/catalog/items', product({ fiscal: { ncm: KNOWN.ncm, cTribNac: '010701' } }));
    expect(onProduct.status).toBe(422);
    expect(onProduct.body.error?.details?.issues).toEqual([expect.objectContaining({ code: 'CTRIBNAC_NOT_SERVICE', field: 'fiscal.cTribNac' })]);
    const badFormat = await call(app, 'dono', 'POST', '/api/catalog/items', service({ serviceCodeLc116: '01.07', cTribNac: '10701' }));
    expect(badFormat.body.error?.details?.issues).toEqual([expect.objectContaining({ code: 'FISCAL_FORMAT_INVALID', field: 'fiscal.cTribNac' })]);
  });
});
