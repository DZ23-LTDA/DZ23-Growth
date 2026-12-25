import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { CatalogService, postgresCatalogBackend } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalReferenceService, InMemoryFiscalReferenceRepository, readFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { registerCatalogRoutes } from '../api/src/plugins/catalog.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-B4 no Postgres real (banco descartável dz23_f2_b4, migrações até a 20261202000600), como
 * dz23_app, pela rota HTTP do plugin com o repositório Drizzle e a trilha Drizzle:
 *   - item criado com a trilha na MESMA transação; trilha que falha desfaz o cadastro (503);
 *   - idempotência: mesma chave em série e AO MESMO TEMPO → um só item (chave primária);
 *     chave de item já excluído → 409 CATALOG_ITEM_ID_TAKEN;
 *   - empresa B não lê, não altera, não exclui e não reajusta item da A (RLS + escopo da sessão);
 *   - reajuste em lote: prévia + aplicação num UPDATE; mesma chave (em série e ao mesmo tempo)
 *     não reaplica e grava UM evento; preço mudado depois da prévia → 409 e nada muda.
 * As tabelas fiscais oficiais vêm da amostra oficial em memória: a tabela global
 * fiscal_reference_codes é da A5 (a integração dela apaga e conta linhas) e não é tocada aqui.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const fixtures = fileURLToPath(new URL('./fixtures/tabelas-fiscais/', import.meta.url));
const TODAY = new Date('2026-12-02T15:00:00.000Z');
const tenantId = `tenant-b4-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const owner = { id: `user-b4-${randomUUID()}`, companyRole: 'company_owner', tenantRole: 'tenant_owner' };

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

describeWithDatabase('F2-B4: API do catálogo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let app: FastifyInstance;
  let brokenAuditApp: FastifyInstance;
  let sequence = 0;

  async function buildApp(audit: AuditSink): Promise<FastifyInstance> {
    const access = new InMemoryAccessRepository();
    for (const companyId of [companyA, companyB]) {
      const presets = access.seedPresets({ tenantId, companyId });
      access.addMember({ tenantId, companyId }, { userId: owner.id, companyRole: owner.companyRole, tenantRole: owner.tenantRole, accessProfileId: presets.dono });
    }
    const sample = (await readFiscalReferenceDirectory(fixtures)).tables.flatMap((table) => table.rows);
    const config = ConfigService.fromEnv(validEnv());
    const instance = Fastify();
    instance.decorateRequest('authenticated', false);
    instance.decorateRequest('actor', undefined);
    instance.decorateRequest('membershipContext', undefined);
    instance.decorateRequest('authContext', undefined);
    instance.decorate('access', new AccessService(access));
    instance.decorate('config', config);
    instance.addHook('onRequest', async (request) => {
      const companyId = request.headers['x-test-company'] === 'b' ? companyB : companyA;
      request.authenticated = true;
      request.actor = { id: owner.id, role: 'tenant_owner', tenantId, companyId, companyIds: [companyId] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: owner.id,
        tenantId,
        companyId,
        tenantMembership: { tenantId, actorId: owner.id, role: owner.tenantRole, status: 'active' },
        companyMembership: { tenantId, companyId, actorId: owner.id, role: owner.companyRole, status: 'active' },
        tenantRole: owner.tenantRole,
        companyRole: owner.companyRole,
        status: 'active',
        allowedCompanyIds: [companyId],
        allowedBusinessUnitIds: [],
        roles: [owner.tenantRole, owner.companyRole],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(instance);
    await registerCatalogRoutes(instance, config, {
      backend: postgresCatalogBackend(database),
      fiscal: new FiscalReferenceService({ repository: new InMemoryFiscalReferenceRepository(sample) }),
      audit,
      now: () => TODAY.getTime(),
    });
    await instance.ready();
    return instance;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '10',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    app = await buildApp(new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' }));
    brokenAuditApp = await buildApp({
      record: async () => { throw new Error('trilha fora do ar'); },
      recordInTransaction: async () => { throw new Error('trilha fora do ar'); },
    });
  });

  afterAll(async () => {
    await admin.query('DELETE FROM public.catalog_kit_components WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.catalog_item_variants WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.catalog_categories WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await app?.close();
    await brokenAuditApp?.close();
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function call(target: FastifyInstance, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, company: 'a' | 'b' = 'a') {
    const response = await target.inject({ method, url, headers: { 'x-test-company': company }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
    return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
  }

  const key = () => `chave-b4-int-${randomUUID()}`;
  const product = (overrides: Record<string, unknown> = {}) => ({
    type: 'produto', name: 'Arroz tipo 1', sku: `B4-${++sequence}-${randomUUID().slice(0, 6)}`, unit: 'UN', salePriceCents: 2990, fiscal: { ncm: '1006.10.10' }, idempotencyKey: key(), ...overrides,
  });

  async function auditCount(action: string, recordId: string): Promise<number> {
    const result = await admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action = $3 AND record_id = $4',
      [tenantId, companyA, action, recordId],
    );
    return result.rows[0]!.n;
  }

  async function storedPrice(id: string): Promise<string | undefined> {
    return (await admin.query<{ sale_price: string }>('SELECT sale_price::text AS sale_price FROM public.catalog_items WHERE id = $1', [id])).rows[0]?.sale_price;
  }

  it('cria pela rota no Postgres com a trilha na mesma transação; NCM com máscara gravado só com dígitos', async () => {
    const response = await call(app, 'POST', '/api/catalog/items', product());
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const id = response.body.data.item.id as string;
    const row = await admin.query<{ ncm: string; owner_id: string }>('SELECT ncm, owner_id FROM public.catalog_items WHERE id = $1', [id]);
    expect(row.rows[0]).toEqual({ ncm: '10061010', owner_id: owner.id });
    expect(await auditCount('catalog.item.create', id)).toBe(1);
  });

  it('trilha que falha desfaz o cadastro: 503 AUDIT_WRITE_FAILED e nenhuma linha', async () => {
    const body = product();
    const response = await call(brokenAuditApp, 'POST', '/api/catalog/items', body);
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('AUDIT_WRITE_FAILED');
    const rows = await admin.query('SELECT 1 FROM public.catalog_items WHERE tenant_id = $1 AND sku = $2', [tenantId, body.sku]);
    expect(rows.rowCount).toBe(0);
  });

  it('mesma idempotencyKey em série e ao mesmo tempo: um só item, uma só criação na trilha', async () => {
    const serial = product();
    const first = await call(app, 'POST', '/api/catalog/items', serial);
    const second = await call(app, 'POST', '/api/catalog/items', serial);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.body.data.item.id).toBe(first.body.data.item.id);

    const parallel = product();
    const responses = await Promise.all(Array.from({ length: 5 }, () => call(app, 'POST', '/api/catalog/items', parallel)));
    expect(responses.map((response) => response.status)).toEqual([201, 201, 201, 201, 201]);
    const ids = new Set(responses.map((response) => response.body.data.item.id as string));
    expect(ids.size).toBe(1);
    const stored = await admin.query('SELECT id FROM public.catalog_items WHERE tenant_id = $1 AND sku = $2', [tenantId, parallel.sku]);
    expect(stored.rowCount).toBe(1);
    expect(await auditCount('catalog.item.create', [...ids][0]!)).toBe(1);
  });

  it('chave de item já excluído → 409 CATALOG_ITEM_ID_TAKEN (não ressuscita nem cria outro)', async () => {
    const body = product();
    const created = await call(app, 'POST', '/api/catalog/items', body);
    expect((await call(app, 'DELETE', `/api/catalog/items/${created.body.data.item.id}`)).status).toBe(204);
    const again = await call(app, 'POST', '/api/catalog/items', body);
    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe('CATALOG_ITEM_ID_TAKEN');
  });

  it('empresa B não lê, não altera, não exclui e não reajusta item da A', async () => {
    const created = await call(app, 'POST', '/api/catalog/items', product({ salePriceCents: 1000 }));
    const id = created.body.data.item.id as string;
    expect((await call(app, 'GET', `/api/catalog/items/${id}`, undefined, 'b')).status).toBe(404);
    expect((await call(app, 'GET', '/api/catalog/items?pageSize=200', undefined, 'b')).body.data.items.some((item: { id: string }) => item.id === id)).toBe(false);
    expect((await call(app, 'PATCH', `/api/catalog/items/${id}`, { salePriceCents: 1 }, 'b')).status).toBe(404);
    expect((await call(app, 'DELETE', `/api/catalog/items/${id}`, undefined, 'b')).status).toBe(404);
    const preview = await call(app, 'POST', '/api/catalog/price-adjustments/preview', { filter: { itemIds: [id] }, mode: 'somar', value: 100, rounding: 'nenhum' }, 'b');
    expect(preview.body.data).toMatchObject({ count: 0, rows: [] });
    expect(await storedPrice(id)).toBe('10.00');
  });

  it('reajuste: prévia + aplicação num UPDATE; mesma chave em série e ao mesmo tempo não reaplica (um evento)', async () => {
    const category = (await call(app, 'POST', '/api/catalog/categories', { name: `Grãos ${randomUUID().slice(0, 8)}` })).body.data.category.id as string;
    const arroz = (await call(app, 'POST', '/api/catalog/items', product({ name: 'Arroz', salePriceCents: 990, categoryId: category }))).body.data.item.id as string;
    const feijao = (await call(app, 'POST', '/api/catalog/items', product({ name: 'Feijão', salePriceCents: 1500, categoryId: category }))).body.data.item.id as string;
    const preview = await call(app, 'POST', '/api/catalog/price-adjustments/preview', { filter: { categoryId: category }, mode: 'percentual', value: 1000, rounding: 'final_90' });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.data.rows.map((row: { afterCents: number }) => row.afterCents)).toEqual([1090, 1690]);

    const idempotencyKey = key();
    const body = { previewToken: preview.body.data.previewToken, idempotencyKey };
    const results = await Promise.all(Array.from({ length: 4 }, () => call(app, 'POST', '/api/catalog/price-adjustments', body)));
    expect(results.map((result) => [result.status, result.body.data?.updated])).toEqual([[200, 2], [200, 2], [200, 2], [200, 2]]);
    const again = await call(app, 'POST', '/api/catalog/price-adjustments', body);
    expect(again.body.data).toEqual({ updated: 2 });
    expect(await storedPrice(arroz)).toBe('10.90');
    expect(await storedPrice(feijao)).toBe('16.90');
    const events = await admin.query<{ summary: string }>(
      "SELECT summary FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action = 'catalog.price_adjustment' AND resource = 'catalog_price_adjustments'",
      [tenantId, companyA],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]!.summary).toContain('2 itens');
  });

  it('preço mudado depois da prévia → 409 PRICE_ADJUSTMENT_STALE e nenhum preço do lote muda', async () => {
    const category = (await call(app, 'POST', '/api/catalog/categories', { name: `Limpeza ${randomUUID().slice(0, 8)}` })).body.data.category.id as string;
    const a = (await call(app, 'POST', '/api/catalog/items', product({ salePriceCents: 500, categoryId: category }))).body.data.item.id as string;
    const b = (await call(app, 'POST', '/api/catalog/items', product({ salePriceCents: 700, categoryId: category }))).body.data.item.id as string;
    const preview = await call(app, 'POST', '/api/catalog/price-adjustments/preview', { filter: { categoryId: category }, mode: 'somar', value: 100, rounding: 'nenhum' });
    await admin.query("UPDATE public.catalog_items SET sale_price = 7.50 WHERE id = $1", [b]);
    const response = await call(app, 'POST', '/api/catalog/price-adjustments', { previewToken: preview.body.data.previewToken, idempotencyKey: key() });
    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('PRICE_ADJUSTMENT_STALE');
    expect(await storedPrice(a)).toBe('5.00');
    expect(await storedPrice(b)).toBe('7.50');
  });

  /* F2-FIX2 (auditoria DeepSeek da onda 2), catálogo no Postgres. */
  it('F2-FIX2: reajuste recalcula na mesma transação o kit "soma" que seguia o item; preço negociado no kit não muda', async () => {
    const component = (await call(app, 'POST', '/api/catalog/items', product({ salePriceCents: 1000 }))).body.data.item.id as string;
    const other = (await call(app, 'POST', '/api/catalog/items', product({ salePriceCents: 300 }))).body.data.item.id as string;
    const follow = await call(app, 'POST', '/api/catalog/items', product({
      type: 'kit', unit: 'KIT',
      kit: { pricing: 'soma', components: [{ componentItemId: component, quantity: '2', unitPriceCents: 1000 }, { componentItemId: other, quantity: '1', unitPriceCents: 300 }] },
    }));
    expect(follow.status, JSON.stringify(follow.body)).toBe(201);
    const negotiated = await call(app, 'POST', '/api/catalog/items', product({
      type: 'kit', unit: 'KIT', kit: { pricing: 'soma', components: [{ componentItemId: component, quantity: '1', unitPriceCents: 800 }] },
    }));
    const followId = follow.body.data.item.id as string;
    const negotiatedId = negotiated.body.data.item.id as string;
    expect(await storedPrice(followId)).toBe('23.00');

    const preview = await call(app, 'POST', '/api/catalog/price-adjustments/preview', { filter: { itemIds: [component] }, mode: 'percentual', value: 1000, rounding: 'nenhum' });
    const applied = await call(app, 'POST', '/api/catalog/price-adjustments', { previewToken: preview.body.data.previewToken, idempotencyKey: key() });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.data).toEqual({ updated: 1 });
    expect(await storedPrice(component)).toBe('11.00');
    expect(await storedPrice(followId)).toBe('25.00');
    expect(await storedPrice(negotiatedId)).toBe('8.00');
    const lines = await admin.query<{ kit: string; unit_price: string }>(
      'SELECT kit_item_id::text AS kit, unit_price::text AS unit_price FROM public.catalog_kit_components c WHERE component_item_id = $1 ORDER BY c.unit_price',
      [component],
    );
    expect(lines.rows).toEqual([{ kit: negotiatedId, unit_price: '8.00' }, { kit: followId, unit_price: '11.00' }]);
    const event = await admin.query<{ summary: string }>(
      "SELECT summary FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action = 'catalog.price_adjustment' AND summary LIKE '%kit%'",
      [tenantId, companyA],
    );
    expect(event.rows.map((row) => row.summary)).toEqual([expect.stringContaining('1 kit "soma" recalculado')]);
  });

  function directService(fiscal: ConstructorParameters<typeof CatalogService>[0]['fiscal']) {
    return new CatalogService({ backend: postgresCatalogBackend(database), fiscal, tokenSecret: 'segredo-de-teste-fix2-com-32-caracteres', now: () => TODAY.getTime() });
  }
  const ctx = () => ({ scope: { tenantId, companyId: companyA }, actorId: owner.id, audit: async () => undefined });

  it('F2-FIX2: tabela fiscal fora do ar depois do commit não vira erro: item gravado e aviso FISCAL_WARNINGS_UNAVAILABLE', async () => {
    let calls = 0;
    const service = directService({
      hasTable: async () => {
        calls += 1;
        if (calls === 1) return true;
        throw new Error('tabela fiscal fora do ar');
      },
      lookup: async (_scope, input) => ({ code: input.code, description: 'Arroz', valid: true }),
    });
    const body = product();
    const { idempotencyKey, ...input } = body;
    const result = await service.create(ctx(), input as Parameters<typeof service.create>[1], idempotencyKey);
    expect(result.warnings).toEqual([expect.objectContaining({ code: 'FISCAL_WARNINGS_UNAVAILABLE', severity: 'warning' })]);
    expect((await admin.query('SELECT 1 FROM public.catalog_items WHERE id = $1', [result.item.id])).rowCount).toBe(1);
    const updated = await service.update(ctx(), result.item.id, { salePriceCents: 4990, version: result.item.version });
    expect(updated.warnings).toEqual([expect.objectContaining({ code: 'FISCAL_WARNINGS_UNAVAILABLE' })]);
    expect(await storedPrice(result.item.id)).toBe('49.90');
  });

  it('F2-FIX2: o dono é reconferido com a linha travada (dono trocado depois da leitura → nada muda)', async () => {
    const service = directService({ hasTable: async () => false, lookup: async () => { throw new Error('não usado'); } });
    const { id, version } = (await call(app, 'POST', '/api/catalog/items', product({ salePriceCents: 1500 }))).body.data.item as { id: string; version: string };
    const seenAtRoute = owner.id;
    // Outra requisição troca o dono depois que a rota conferiu (o item lido antes ainda é do owner).
    await admin.query("UPDATE public.catalog_items SET owner_id = 'outro-dono' WHERE id = $1", [id]);
    const sameOwner = (locked: { ownerId: string }) => {
      if (locked.ownerId !== seenAtRoute) throw new Error('ACCESS_OWN_ONLY');
    };
    await expect(service.update(ctx(), id, { salePriceCents: 1, version }, sameOwner)).rejects.toThrow('ACCESS_OWN_ONLY');
    expect(await storedPrice(id)).toBe('15.00');
    await expect(service.remove(ctx(), id, sameOwner)).rejects.toThrow('ACCESS_OWN_ONLY');
    const row = await admin.query<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM public.catalog_items WHERE id = $1', [id]);
    expect(row.rows[0]!.deleted).toBe(false);
  });
});
