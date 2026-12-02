import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { CatalogItemInput } from '../api/src/catalog/index.js';

/*
 * F2-FIX14 item 1 no Postgres real, como dz23_app (RLS da empresa): o leitor do Caixa acha o item
 * pelo código exato mesmo fora dos primeiros 1.000 da lista — SKU sem diferença de caixa ou GTIN
 * igual, do item ou de uma variação; parte do código não acha; a empresa B não acha o código da A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-fix14-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const actor = 'user-fix14';
const page = { page: 1, pageSize: 50 };

function product(overrides: Partial<CatalogItemInput> = {}): CatalogItemInput {
  return { type: 'produto', format: 'simples', name: 'Caixa', sku: `SKU-${randomUUID().slice(0, 8)}`, unit: 'UN', salePriceCents: 990, fiscal: { ncm: '10063021' }, ...overrides };
}

describeWithDatabase('F2-FIX14: código exato do catálogo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let repository: DrizzleCatalogRepository;

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.catalog_item_variants WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '4',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    repository = new DrizzleCatalogRepository(database);
    await cleanup();
  });

  afterAll(async () => {
    // F2-FIX17: falha da limpeza aparece (a suíte falha); a conexão fecha de qualquer jeito.
    try {
      await cleanup();
    } finally {
      try {
        await database?.shutdown();
      } finally {
        await admin.end();
      }
    }
  });

  it('SKU sem caixa ou GTIN exato, do item ou da variação; parte do código não acha; B não acha o da A', async () => {
    const box = await database.withTenantScope(scopeA, (tx) => repository.create(tx, scopeA, product({ name: 'Caixa 10', sku: 'FIX14-CX-10', gtin: '7891234567895' }), actor));
    await database.withTenantScope(scopeA, (tx) => repository.create(tx, scopeA, product({ name: 'Caixa 100', sku: 'FIX14-CX-100' }), actor));
    const shirt = await database.withTenantScope(scopeA, (tx) => repository.create(tx, scopeA, product({
      name: 'Camiseta', sku: 'FIX14-CAM', format: 'com_variacao',
      variants: [
        { attributes: { Tamanho: 'P' }, sku: 'FIX14-CAM-P', gtin: '7891234567802' },
        { attributes: { Tamanho: 'M' }, sku: 'FIX14-CAM-M' },
      ],
    }), actor));
    const ids = async (scope: typeof scopeA, code: string) => (await repository.list(scope, { ...page, code })).items.map((item) => item.id);

    expect(await ids(scopeA, 'fix14-cx-10')).toEqual([box.id]);
    expect(await ids(scopeA, '7891234567895')).toEqual([box.id]);
    expect(await ids(scopeA, 'fix14-cam-m')).toEqual([shirt.id]);
    expect(await ids(scopeA, '7891234567802')).toEqual([shirt.id]);
    expect(await ids(scopeA, '789123456')).toEqual([]);
    expect(await ids(scopeA, 'FIX14-CX-1')).toEqual([]);
    expect((await repository.list(scopeA, { ...page, code: 'FIX14-CX-10' })).total).toBe(1);
    // RLS + filtro de empresa: o código da empresa A não aparece para a B.
    expect(await ids(scopeB, 'FIX14-CX-10')).toEqual([]);
    expect(await ids(scopeB, '7891234567802')).toEqual([]);
  });
});
