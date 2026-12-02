import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CatalogError, DrizzleCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { CatalogItemInput } from '../api/src/catalog/index.js';

/*
 * F2-B2 no Postgres real (migração 20261202000500_f2_catalogo.sql), banco descartável dz23_f2_b2,
 * como dz23_app:
 *   - privilégio mínimo (sem DELETE fora dos componentes, sem TRUNCATE, outros papéis sem acesso);
 *   - empresa B não lê, não altera e não referencia item da A (RLS e FK composta);
 *   - SKU igual em item e variação recusado pelo banco, inclusive em transações concorrentes;
 *   - kit dentro de kit recusado pelo banco; tipo imutável; search_text sem acento;
 *   - repositório Drizzle: criar/ler/listar/atualizar/excluir com o mesmo contrato da memória.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-b2-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const actor = 'user-b2';

type PgError = { code?: string; message?: string; constraint?: string; cause?: { code?: string; message?: string } };

function product(overrides: Partial<CatalogItemInput> = {}): CatalogItemInput {
  return { type: 'produto', format: 'simples', name: 'Arroz tipo 1', sku: `SKU-${randomUUID().slice(0, 8)}`, unit: 'UN', salePriceCents: 2990, fiscal: { ncm: '10063021' }, ...overrides };
}

describeWithDatabase('F2-B2: catálogo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const app2 = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let repository: DrizzleCatalogRepository;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await app2.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '10',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    repository = new DrizzleCatalogRepository(database);
    await cleanup();
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app2.end();
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.catalog_kit_components WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_item_variants WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_categories WHERE tenant_id = $1', [tenantId]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(client: Client, companyId: string, work: () => Promise<T>, commit = false): Promise<T> {
    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const result = await work();
      await client.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  async function insertItem(client: Client, companyId: string, sku: string, type = 'produto'): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO public.catalog_items (tenant_id, company_id, type, format, name, sku, unit, sale_price, owner_id, kit_pricing)
       VALUES ($1, $2, $3, 'simples', 'Item', $4, 'UN', 10.00, $5, $6) RETURNING id`,
      [tenantId, companyId, type, sku, actor, type === 'kit' ? 'fixo' : null],
    );
    return rows[0]!.id;
  }

  it('o app roda como dz23_app com privilégio mínimo; os outros papéis não alcançam o catálogo', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query(`
      SELECT t AS table_name,
             has_table_privilege('dz23_app', 'public.' || t, 'SELECT') AS can_select,
             has_table_privilege('dz23_app', 'public.' || t, 'INSERT') AS can_insert,
             has_table_privilege('dz23_app', 'public.' || t, 'UPDATE') AS can_update,
             has_table_privilege('dz23_app', 'public.' || t, 'DELETE') AS can_delete,
             has_table_privilege('dz23_app', 'public.' || t, 'TRUNCATE,REFERENCES,TRIGGER') AS can_destroy,
             has_table_privilege('dz23_scheduler', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE') AS scheduler_any,
             has_table_privilege('public', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE') AS public_any
        FROM unnest(ARRAY['catalog_categories', 'catalog_items', 'catalog_item_variants', 'catalog_kit_components']) AS t
       ORDER BY 1
    `);
    expect(rows).toEqual([
      { table_name: 'catalog_categories', can_select: true, can_insert: true, can_update: true, can_delete: false, can_destroy: false, scheduler_any: false, public_any: false },
      { table_name: 'catalog_item_variants', can_select: true, can_insert: true, can_update: true, can_delete: false, can_destroy: false, scheduler_any: false, public_any: false },
      { table_name: 'catalog_items', can_select: true, can_insert: true, can_update: true, can_delete: false, can_destroy: false, scheduler_any: false, public_any: false },
      { table_name: 'catalog_kit_components', can_select: true, can_insert: true, can_update: true, can_delete: true, can_destroy: false, scheduler_any: false, public_any: false },
    ]);
  });

  it('empresa B não lê, não altera e não grava item da A; sem escopo nada aparece', async () => {
    const created = await database.withTenantScope(scopeA, (tx) => repository.create(tx, scopeA, product({ sku: 'ISOLADO' }), actor));
    expect(await repository.get(scopeB, created.id)).toBeNull();
    expect((await repository.list(scopeB, { page: 1, pageSize: 50 })).total).toBe(0);
    await asApp(app, companyB, async () => {
      expect((await app.query('SELECT id FROM public.catalog_items WHERE id = $1', [created.id])).rows).toEqual([]);
      expect((await app.query("UPDATE public.catalog_items SET name = 'invadido' WHERE id = $1", [created.id])).rowCount).toBe(0);
      const insertOther = await errorOf(app.query(
        `INSERT INTO public.catalog_items (tenant_id, company_id, type, format, name, sku, unit, owner_id) VALUES ($1, $2, 'produto', 'simples', 'x', 'x', 'UN', 'u')`,
        [tenantId, companyA],
      ));
      expect(insertOther.code).toBe('42501');
    });
    await app.query('BEGIN');
    expect((await app.query('SELECT id FROM public.catalog_items WHERE tenant_id = $1', [tenantId])).rows).toEqual([]);
    await app.query('ROLLBACK');
  });

  it('kit da empresa B não referencia componente da A (FK composta) e kit dentro de kit é recusado pelo banco', async () => {
    const componentA = await asApp(app, companyA, () => insertItem(app, companyA, `COMP-${randomUUID().slice(0, 6)}`), true);
    const crossCompany = await asApp(app, companyB, async () => {
      const kitB = await insertItem(app, companyB, `KITB-${randomUUID().slice(0, 6)}`, 'kit');
      return errorOf(app.query(
        `INSERT INTO public.catalog_kit_components (tenant_id, company_id, kit_item_id, component_item_id, quantity, unit_price) VALUES ($1, $2, $3, $4, 1, 1)`,
        [tenantId, companyB, kitB, componentA],
      ));
    });
    expect(crossCompany.code).toBe('23503');
    const nested = await asApp(app, companyA, async () => {
      const kit1 = await insertItem(app, companyA, `K1-${randomUUID().slice(0, 6)}`, 'kit');
      const kit2 = await insertItem(app, companyA, `K2-${randomUUID().slice(0, 6)}`, 'kit');
      return errorOf(app.query(
        `INSERT INTO public.catalog_kit_components (tenant_id, company_id, kit_item_id, component_item_id, quantity, unit_price) VALUES ($1, $2, $3, $4, 1, 1)`,
        [tenantId, companyA, kit1, kit2],
      ));
    });
    expect(nested.message).toContain('KIT_NESTED');
    const notKit = await asApp(app, companyA, async () => {
      const plain = await insertItem(app, companyA, `P-${randomUUID().slice(0, 6)}`);
      return errorOf(app.query(
        `INSERT INTO public.catalog_kit_components (tenant_id, company_id, kit_item_id, component_item_id, quantity, unit_price) VALUES ($1, $2, $3, $4, 1, 1)`,
        [tenantId, companyA, plain, componentA],
      ));
    });
    expect(notKit.message).toContain('KIT_NOT_ALLOWED');
  });

  it('SKU igual em item e variação é recusado pelo banco (qualquer caixa); outra empresa pode usar', async () => {
    const sku = `DUP-${randomUUID().slice(0, 6)}`;
    const variantError = await asApp(app, companyA, async () => {
      await insertItem(app, companyA, sku);
      const other = await insertItem(app, companyA, `OUT-${randomUUID().slice(0, 6)}`);
      return errorOf(app.query(
        `INSERT INTO public.catalog_item_variants (tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, '{"Cor":"Azul"}', $4)`,
        [tenantId, companyA, other, sku.toLowerCase()],
      ));
    });
    expect(variantError.code).toBe('23505');
    expect(variantError.message).toContain('CATALOG_SKU_DUPLICATE');
    const itemError = await asApp(app, companyA, async () => {
      const holder = await insertItem(app, companyA, `HOLD-${randomUUID().slice(0, 6)}`);
      await app.query(
        `INSERT INTO public.catalog_item_variants (tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, '{"Cor":"Azul"}', $4)`,
        [tenantId, companyA, holder, sku],
      );
      return errorOf(insertItem(app, companyA, sku.toLowerCase()));
    });
    expect(itemError.code).toBe('23505');
    expect(itemError.message).toContain('CATALOG_SKU_DUPLICATE');
    await expect(asApp(app, companyB, () => insertItem(app, companyB, sku))).resolves.toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('duas transações concorrentes com o mesmo SKU (item numa, variação na outra): só uma confirma', async () => {
    const sku = `CONC-${randomUUID().slice(0, 6)}`;
    const holder = await asApp(app, companyA, () => insertItem(app, companyA, `H-${randomUUID().slice(0, 6)}`), true);
    await app.query('BEGIN');
    await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyA]);
    await insertItem(app, companyA, sku);
    await app2.query('BEGIN');
    await app2.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyA]);
    const second = errorOf(app2.query(
      `INSERT INTO public.catalog_item_variants (tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, '{"Cor":"Verde"}', $4)`,
      [tenantId, companyA, holder, sku],
    ));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await app.query('COMMIT');
    const outcome = await second;
    await app2.query('ROLLBACK');
    expect(outcome.code).toBe('23505');
    expect(outcome.message).toContain('CATALOG_SKU_DUPLICATE');
  });

  it('combinação de atributos repetida (sem caixa) é recusada; tipo e chave são imutáveis; updated_at é do banco', async () => {
    const duplicateCombination = await asApp(app, companyA, async () => {
      const item = await insertItem(app, companyA, `CMB-${randomUUID().slice(0, 6)}`);
      await app.query(`INSERT INTO public.catalog_item_variants (tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, '{"Cor":"Azul"}', $4)`,
        [tenantId, companyA, item, `V1-${randomUUID().slice(0, 6)}`]);
      return errorOf(app.query(`INSERT INTO public.catalog_item_variants (tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, '{"Cor":"azul"}', $4)`,
        [tenantId, companyA, item, `V2-${randomUUID().slice(0, 6)}`]));
    });
    expect(duplicateCombination.code).toBe('23505');
    const immutable = await asApp(app, companyA, async () => {
      const item = await insertItem(app, companyA, `IMU-${randomUUID().slice(0, 6)}`);
      const typeError = await errorOf(app.query("UPDATE public.catalog_items SET type = 'servico' WHERE id = $1", [item]));
      return typeError;
    });
    expect(immutable.message).toContain('CATALOG_TYPE_IMMUTABLE');
    const keyError = await asApp(app, companyA, async () => {
      const item = await insertItem(app, companyA, `KEY-${randomUUID().slice(0, 6)}`);
      return errorOf(app.query('UPDATE public.catalog_items SET id = gen_random_uuid() WHERE id = $1', [item]));
    });
    expect(keyError.message).toContain('CATALOG_KEY_IMMUTABLE');
    const stamped = await asApp(app, companyA, async () => {
      const item = await insertItem(app, companyA, `UPD-${randomUUID().slice(0, 6)}`);
      await app.query("UPDATE public.catalog_items SET name = 'novo', updated_at = '2000-01-01' WHERE id = $1", [item]);
      return (await app.query<{ year: number }>('SELECT extract(year FROM updated_at)::int AS year FROM public.catalog_items WHERE id = $1', [item])).rows[0]!.year;
    });
    expect(stamped).toBeGreaterThan(2000);
  });

  it('search_text sem acento com nome, SKU e GTIN; gravação manual é recalculada', async () => {
    const text = await asApp(app, companyA, async () => {
      const { rows } = await app.query<{ id: string }>(
        `INSERT INTO public.catalog_items (tenant_id, company_id, type, format, name, sku, gtin, unit, owner_id, search_text)
         VALUES ($1, $2, 'produto', 'simples', 'Café  Especial Moído', 'CAF-01', '7891000315507', 'UN', 'u', 'lixo') RETURNING id`,
        [tenantId, companyA],
      );
      return (await app.query<{ search_text: string }>('SELECT search_text FROM public.catalog_items WHERE id = $1', [rows[0]!.id])).rows[0]!.search_text;
    });
    expect(text).toContain('cafe especial moido');
    expect(text).toContain('caf-01');
    expect(text).toContain('caf01');
    expect(text).toContain('7891000315507');
    expect(text).not.toContain('lixo');
  });

  it('repositório Drizzle: cria com variações e kit, lê, lista por texto e SKU de variação, atualiza e exclui', async () => {
    const category = await database.withTenantScope(scopeA, (tx) => repository.createCategory(tx, scopeA, { name: `Grãos ${randomUUID().slice(0, 4)}` }, actor));
    const shirt = await database.withTenantScope(scopeA, (tx) => repository.create(tx, scopeA, product({
      name: 'Camiseta Algodão', sku: 'CAM-REPO', format: 'com_variacao', categoryId: category.id, costPriceCents: 1234, grossWeightKg: '0.2500',
      fiscal: { ncm: '61091000', cest: '2806300', origin: 0 },
      variants: [
        { attributes: { Cor: 'Azul', Tamanho: 'P' }, sku: 'CAM-REPO-AZ-P', gtin: '7891000315507', salePriceCents: 4990 },
        { attributes: { Cor: 'Azul', Tamanho: 'M' }, sku: 'CAM-REPO-AZ-M', active: false },
      ],
    }), actor));
    expect(shirt).toMatchObject({
      name: 'Camiseta Algodão', sku: 'CAM-REPO', categoryId: category.id, salePriceCents: 2990, costPriceCents: 1234, grossWeightKg: '0.25',
      fiscal: { ncm: '61091000', cest: '2806300', origin: 0 }, ownerId: actor, active: true, isDemo: false, kit: null,
    });
    expect(shirt.variants.map((variant) => [variant.sku, variant.salePriceCents, variant.active, variant.attributes])).toEqual([
      ['CAM-REPO-AZ-P', 4990, true, { Cor: 'Azul', Tamanho: 'P' }],
      ['CAM-REPO-AZ-M', undefined, false, { Cor: 'Azul', Tamanho: 'M' }],
    ]);
    expect(await repository.get(scopeA, shirt.id)).toEqual(shirt);
    expect(await repository.findBySku(scopeA, 'cam-repo-az-m')).toEqual({ itemId: shirt.id, variantId: shirt.variants[1]!.id });

    const kit = await database.withTenantScope(scopeA, (tx) => repository.create(tx, scopeA, product({
      type: 'kit', sku: 'KIT-REPO', unit: 'KIT',
      kit: { pricing: 'soma', components: [
        { componentItemId: shirt.id, componentVariantId: shirt.variants[0]!.id, quantity: '2.0000', unitPriceCents: 1000 },
        { componentItemId: shirt.id, quantity: '1', unitPriceCents: 500 },
      ] },
    }), actor));
    expect(kit.salePriceCents).toBe(2500);
    expect(kit.kit?.components.map((component) => component.quantity)).toEqual(['2', '1']);
    expect(await repository.get(scopeA, kit.id)).toEqual(kit);

    const duplicate = await errorOf(database.withTenantScope(scopeA, (tx) => repository.create(tx, scopeA, product({ sku: 'cam-repo-az-p' }), actor)));
    expect(duplicate).toBeInstanceOf(CatalogError);
    expect((duplicate as unknown as CatalogError).code).toBe('SKU_DUPLICATE');

    const page = { page: 1, pageSize: 50 };
    expect((await repository.list(scopeA, { ...page, search: 'algodao' })).items.map((item) => item.sku)).toEqual(['CAM-REPO']);
    expect((await repository.list(scopeA, { ...page, search: 'REPO-AZ-M' })).items.map((item) => item.sku)).toEqual(['CAM-REPO']);
    expect((await repository.list(scopeA, { ...page, types: ['kit'], search: 'kit-repo' })).items.map((item) => item.sku)).toEqual(['KIT-REPO']);
    expect((await repository.list(scopeA, { ...page, categoryId: category.id })).total).toBe(1);

    const [azulP] = shirt.variants;
    const { before, after } = await database.withTenantScope(scopeA, (tx) => repository.update(tx, scopeA, shirt.id, {
      name: 'Camiseta Algodão Premium', salePriceCents: 3990,
      variants: [{ id: azulP!.id, attributes: { Cor: 'Azul', Tamanho: 'P' }, sku: 'CAM-REPO-AZ-P', salePriceCents: 5100 }, { attributes: { Cor: 'Preta', Tamanho: 'G' }, sku: 'CAM-REPO-PT-G' }],
    }, 'user-2'));
    expect(before).toEqual(shirt);
    expect(after.variants.map((variant) => variant.sku)).toEqual(['CAM-REPO-AZ-P', 'CAM-REPO-PT-G']);
    expect(after.variants[0]).toMatchObject({ id: azulP!.id, salePriceCents: 5100 });
    expect(await repository.get(scopeA, shirt.id)).toEqual(after);
    // A variação removida libera o SKU.
    await expect(database.withTenantScope(scopeA, (tx) => repository.create(tx, scopeA, product({ sku: 'CAM-REPO-AZ-M' }), actor))).resolves.toMatchObject({ sku: 'CAM-REPO-AZ-M' });

    expect(await repository.isReferenced(scopeA, shirt.id)).toBe(true);
    const inUse = await errorOf(database.withTenantScope(scopeA, (tx) => repository.softDelete(tx, scopeA, shirt.id, actor)));
    expect((inUse as unknown as CatalogError).code).toBe('CATALOG_ITEM_IN_USE');
    await database.withTenantScope(scopeA, (tx) => repository.softDelete(tx, scopeA, kit.id, actor));
    expect(await repository.get(scopeA, kit.id)).toBeNull();
    expect(await repository.isReferenced(scopeA, shirt.id)).toBe(false);
    const { rows } = await admin.query('SELECT deleted_at IS NOT NULL AS deleted, updated_by FROM public.catalog_items WHERE id = $1', [kit.id]);
    expect(rows).toEqual([{ deleted: true, updated_by: actor }]);
  });
});
