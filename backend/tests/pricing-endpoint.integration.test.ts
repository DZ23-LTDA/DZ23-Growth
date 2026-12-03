import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PartiesService, drizzlePartiesStore } from '../api/src/parties/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerPricingRoutes } from '../api/src/plugins/pricing.js';
import { postgresPricingApiBackend } from '../api/src/pricing/index.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-C3 no Postgres real (banco descartável dz23_f2_c3, migrações até a 20261202000950), como
 * dz23_app, pela rota HTTP do plugin com os repositórios Drizzle e a trilha Drizzle:
 *   - tabela de preço com item e variação da empresa: gravada com o evento na MESMA transação;
 *     item da empresa B, variação de outro item e item excluído → 422 e nada gravado;
 *   - regra de comissão com categoria da B → 422; com item da A → 201;
 *   - numeração real (document_sequences): avançar grava, voltar → 409 e nada muda;
 *   - preço unitário com a tabela padrão do cliente (parties.default_price_list_id);
 *   - empresa B não vê a tabela da A (404); trilha fora do ar → 503 e nada gravado;
 *   - API de pessoas (Drizzle): tabela padrão de outra empresa → 422 antes de gravar.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-c3-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const owner = { id: `user-c3-${randomUUID()}`, companyRole: 'company_owner', tenantRole: 'tenant_owner' };
const A = { category: randomUUID(), item: randomUUID(), variant: randomUUID(), cap: randomUUID(), capVariant: randomUUID(), gone: randomUUID(), party: randomUUID() };
const B = { category: randomUUID(), item: randomUUID() };

type Body = { data: any; error: { code: string; message: string } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

describeWithDatabase('F2-C3: API de preços no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let app: FastifyInstance;
  let brokenAuditApp: FastifyInstance;

  async function buildApp(audit: AuditSink): Promise<FastifyInstance> {
    const access = new InMemoryAccessRepository();
    for (const companyId of [companyA, companyB]) {
      const presets = access.seedPresets({ tenantId, companyId });
      access.addMember({ tenantId, companyId }, { userId: owner.id, companyRole: owner.companyRole, tenantRole: owner.tenantRole, accessProfileId: presets.dono });
    }
    const instance = Fastify();
    instance.decorateRequest('authenticated', false);
    instance.decorateRequest('actor', undefined);
    instance.decorateRequest('membershipContext', undefined);
    instance.decorateRequest('authContext', undefined);
    instance.decorate('access', new AccessService(access));
    instance.decorate('config', ConfigService.fromEnv(validEnv()));
    instance.addHook('onRequest', async (request) => {
      const companyId = request.headers['x-test-company'] === 'b' ? companyB : companyA;
      request.authenticated = true;
      request.actor = { id: owner.id, role: 'tenant_owner', tenantId, companyId, companyIds: [companyId] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: owner.id, tenantId, companyId,
        tenantMembership: { tenantId, actorId: owner.id, role: owner.tenantRole, status: 'active' },
        companyMembership: { tenantId, companyId, actorId: owner.id, role: owner.companyRole, status: 'active' },
        tenantRole: owner.tenantRole, companyRole: owner.companyRole, status: 'active',
        allowedCompanyIds: [companyId], allowedBusinessUnitIds: [], roles: [owner.tenantRole, owner.companyRole],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(instance);
    await registerPricingRoutes(instance, {
      backend: postgresPricingApiBackend(database),
      audit,
      isActiveMember: async (_request, userId) => userId === owner.id,
      today: () => '2026-12-02',
    });
    await instance.ready();
    return instance;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '10', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    await cleanup();
    for (const [companyId, ids] of [[companyA, A], [companyB, B]] as const) {
      await admin.query('INSERT INTO public.catalog_categories (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', [ids.category, tenantId, companyId, 'Bebidas']);
      await admin.query(
        "INSERT INTO public.catalog_items (id, tenant_id, company_id, type, format, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'produto', 'com_variacao', 'Camiseta', $4, 19.99, $5)",
        [ids.item, tenantId, companyId, `C3-${ids.item.slice(0, 8)}`, owner.id],
      );
    }
    await admin.query('INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4, $5, $6)',
      [A.variant, tenantId, companyA, A.item, JSON.stringify({ cor: 'azul' }), `C3-V-${A.variant.slice(0, 8)}`]);
    await admin.query("INSERT INTO public.catalog_items (id, tenant_id, company_id, type, format, name, sku, owner_id) VALUES ($1, $2, $3, 'produto', 'com_variacao', 'Boné', $4, $5)",
      [A.cap, tenantId, companyA, `C3-${A.cap.slice(0, 8)}`, owner.id]);
    await admin.query('INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4, $5, $6)',
      [A.capVariant, tenantId, companyA, A.cap, JSON.stringify({ cor: 'preto' }), `C3-V-${A.capVariant.slice(0, 8)}`]);
    await admin.query("INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id, deleted_at) VALUES ($1, $2, $3, 'produto', 'Velho', $4, $5, now())",
      [A.gone, tenantId, companyA, `C3-${A.gone.slice(0, 8)}`, owner.id]);
    app = await buildApp(new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' }));
    brokenAuditApp = await buildApp({
      record: async () => { throw new Error('trilha fora do ar'); },
      recordInTransaction: async () => { throw new Error('trilha fora do ar'); },
    });
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await app?.close();
    await brokenAuditApp?.close();
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    for (const table of ['parties', 'commission_rules', 'salespeople', 'price_list_items', 'price_lists', 'document_sequences', 'sales_settings', 'catalog_item_variants', 'catalog_items', 'catalog_categories']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
  }

  async function call(target: FastifyInstance, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown, company: 'a' | 'b' = 'a') {
    const response = await target.inject({ method, url, headers: { 'x-test-company': company }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
    return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
  }

  const key = () => `chave-c3-int-${randomUUID()}`;
  const count = async (table: string, company = companyA) => (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, company])).rows[0]!.n;
  const auditCount = async (action: string, recordId: string) => (await admin.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action = $3 AND record_id = $4', [tenantId, companyA, action, recordId],
  )).rows[0]!.n;

  it('tabela de preço: referência inexistente, de outra empresa, excluída ou variação de outro item → 422 e nada gravado', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['item da empresa B', { itemId: B.item, priceCents: 1 }, 'PRICING_ITEM_NOT_FOUND'],
      ['item inexistente', { itemId: randomUUID(), priceCents: 1 }, 'PRICING_ITEM_NOT_FOUND'],
      ['item excluído', { itemId: A.gone, priceCents: 1 }, 'PRICING_ITEM_NOT_FOUND'],
      ['variação de outro item', { itemId: A.item, variantId: A.capVariant, priceCents: 1 }, 'PRICING_VARIANT_NOT_FOUND'],
    ];
    for (const [label, line, code] of cases) {
      const response = await call(app, 'POST', '/api/price-lists', { idempotencyKey: key(), name: `L ${label}`, kind: 'fixa', items: [{ itemId: A.item, priceCents: 5 }, line] });
      expect({ label, status: response.status, code: response.body.error?.code }).toEqual({ label, status: 422, code });
    }
    expect(await count('price_lists')).toBe(0);
  });

  it('tabela de preço válida grava itens e o evento na mesma transação; B não vê; trilha fora → 503 e nada gravado', async () => {
    const created = await call(app, 'POST', '/api/price-lists', { idempotencyKey: key(), name: 'Atacado', kind: 'fixa', items: [{ itemId: A.item, priceCents: 1500 }, { itemId: A.item, variantId: A.variant, priceCents: 1400 }] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.data.priceList.id as string;
    expect(await auditCount('pricing.price_list.create', id)).toBe(1);
    expect(await count('price_list_items')).toBe(2);
    expect((await call(app, 'GET', `/api/price-lists/${id}`, undefined, 'b')).status).toBe(404);

    const broken = await call(brokenAuditApp, 'POST', '/api/price-lists', { idempotencyKey: key(), name: 'Sem trilha', kind: 'fixa' });
    expect(broken.status).toBe(503);
    expect(await count('price_lists')).toBe(1);

    // Preço unitário com a tabela padrão do cliente.
    await admin.query(
      "INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, default_price_list_id, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente', $4, $5, $5, $5)",
      [A.party, tenantId, companyA, id, owner.id],
    );
    const price = await call(app, 'GET', `/api/pricing/unit-price?itemId=${A.item}&variantId=${A.variant}&partyId=${A.party}`);
    expect(price.body.data).toEqual({ unitPriceCents: 1400, source: 'lista_item', priceListId: id });
    const plain = await call(app, 'GET', `/api/pricing/unit-price?itemId=${A.item}`);
    expect(plain.body.data).toEqual({ unitPriceCents: 1999, source: 'item', priceListId: null });
  });

  it('regra de comissão: item da A → 201; categoria da B → 422 e nada gravado', async () => {
    const ok = await call(app, 'POST', '/api/commission-rules', { idempotencyKey: key(), salespersonId: null, scope: 'item', itemId: A.item, percentBp: 500 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const foreign = await call(app, 'POST', '/api/commission-rules', { idempotencyKey: key(), salespersonId: null, scope: 'categoria', categoryId: B.category, percentBp: 500 });
    expect(foreign.status).toBe(422);
    expect(foreign.body.error?.code).toBe('PRICING_CATEGORY_NOT_FOUND');
    expect(await count('commission_rules')).toBe(1);
  });

  it('configurações: numeração real avança e não volta (409, nada muda)', async () => {
    const saved = await call(app, 'PUT', '/api/sales/settings', { maxDiscountBp: 1500, nextNumbers: { venda: 1001, orcamento: 50 } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data.settings).toMatchObject({ maxDiscountBp: 1500, nextNumbers: { venda: 1001, orcamento: 50, pedido: 1, contrato: 1 } });
    const back = await call(app, 'PUT', '/api/sales/settings', { maxDiscountBp: 100, nextNumbers: { venda: 999 } });
    expect(back.status).toBe(409);
    expect(back.body.error?.code).toBe('SEQUENCE_CANNOT_GO_BACK');
    const read = await call(app, 'GET', '/api/sales/settings');
    expect(read.body.data.settings).toMatchObject({ maxDiscountBp: 1500, nextNumbers: { venda: 1001 } });
    const stored = await admin.query('SELECT kind, next_value::int AS next FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2 ORDER BY kind', [tenantId, companyA]);
    expect(stored.rows).toEqual([{ kind: 'orcamento', next: 50 }, { kind: 'venda', next: 1001 }]);
  });

  it('API de pessoas (Drizzle): tabela padrão e vendedor de outra empresa → 422 antes de gravar', async () => {
    const service = new PartiesService(drizzlePartiesStore(database));
    const foreignList = await admin.query<{ id: string }>("INSERT INTO public.price_lists (tenant_id, company_id, name, kind, created_by) VALUES ($1, $2, 'Da B', 'fixa', 'teste:fixture') RETURNING id", [tenantId, companyB]);
    const context = { scope: { tenantId, companyId: companyA }, actorId: owner.id, audit: async () => undefined, canSee: () => true };
    const codeOf = async (work: Promise<unknown>) => {
      try {
        await work;
        return 'NO_ERROR';
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    expect(await codeOf(service.create(context, key(), { kind: 'pf', roles: ['customer'], name: 'Cliente X', defaultPriceListId: foreignList.rows[0]!.id }))).toBe('PARTY_DEFAULT_PRICE_LIST_NOT_FOUND');
    expect(await codeOf(service.create(context, key(), { kind: 'pf', roles: ['customer'], name: 'Cliente Y', defaultSalespersonId: randomUUID() }))).toBe('PARTY_DEFAULT_SALESPERSON_NOT_FOUND');
    const lists = await admin.query<{ id: string }>('SELECT id FROM public.price_lists WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL LIMIT 1', [tenantId, companyA]);
    expect(await codeOf(service.create(context, key(), { kind: 'pf', roles: ['customer'], name: 'Cliente Z', defaultPriceListId: lists.rows[0]!.id }))).toBe('NO_ERROR');
    expect((await admin.query('SELECT name FROM public.parties WHERE tenant_id = $1 AND company_id = $2 ORDER BY name', [tenantId, companyA])).rows.map((row) => row.name)).toEqual(['Cliente', 'Cliente Z']);
  });
});
