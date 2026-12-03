import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzlePricingRepository, PricingError } from '../api/src/pricing/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F2-C3 (achado da auditoria da onda 1) no Postgres real — migração
 * 20261202000950_f2_referencias_precos_catalogo.sql, banco descartável dz23_f2_c3, como dz23_app no
 * escopo da empresa A. O banco recusa (23503, FK composta) referência inexistente E referência de
 * outra empresa em:
 *   - price_list_items.item_id → catalog_items; price_list_items.variant_id → variação DO item;
 *   - commission_rules.item_id → catalog_items; commission_rules.category_id → catalog_categories;
 *   - parties.default_price_list_id → price_lists; parties.default_salesperson_id → salespeople.
 * E aceita a referência certa da própria empresa.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-c3-ref-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const actor = 'user-c3-dono';

/** Ids fixos por empresa: A tem item com variação, outro item, categoria, lista, vendedor e pessoa. */
const A = { category: randomUUID(), item: randomUUID(), variant: randomUUID(), otherItem: randomUUID(), otherVariant: randomUUID(), list: randomUUID(), seller: randomUUID(), party: randomUUID() };
const B = { category: randomUUID(), item: randomUUID(), variant: randomUUID(), list: randomUUID(), seller: randomUUID() };

type PgError = { code?: string; constraint?: string; message?: string };

describeWithDatabase('F2-C3: referências de preços e pessoas com FK composta no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '3',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    await cleanup();
    for (const [companyId, ids] of [[companyA, A], [companyB, B]] as const) {
      await admin.query('INSERT INTO public.catalog_categories (id, tenant_id, company_id, name, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $5)', [ids.category, tenantId, companyId, 'Bebidas', actor]);
      await admin.query(
        "INSERT INTO public.catalog_items (id, tenant_id, company_id, type, format, name, sku, sale_price, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'produto', 'com_variacao', 'Camiseta', $4, 10, $5, $5, $5)",
        [ids.item, tenantId, companyId, `CAM-${ids.item.slice(0, 8)}`, actor],
      );
      await admin.query(
        'INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)',
        [ids.variant, tenantId, companyId, ids.item, JSON.stringify({ cor: 'azul' }), `CAM-AZ-${ids.variant.slice(0, 8)}`, actor],
      );
      await admin.query("INSERT INTO public.price_lists (id, tenant_id, company_id, name, kind, created_by) VALUES ($1, $2, $3, 'Atacado', 'fixa', 'teste:fixture')", [ids.list, tenantId, companyId]);
      await admin.query("INSERT INTO public.salespeople (id, tenant_id, company_id, name, created_by) VALUES ($1, $2, $3, 'Ana', 'teste:fixture')", [ids.seller, tenantId, companyId]);
    }
    await admin.query(
      "INSERT INTO public.catalog_items (id, tenant_id, company_id, type, format, name, sku, sale_price, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'produto', 'com_variacao', 'Boné', $4, 5, $5, $5, $5)",
      [A.otherItem, tenantId, companyA, `BON-${A.otherItem.slice(0, 8)}`, actor],
    );
    await admin.query(
      'INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)',
      [A.otherVariant, tenantId, companyA, A.otherItem, JSON.stringify({ cor: 'preto' }), `BON-PR-${A.otherVariant.slice(0, 8)}`, actor],
    );
    await admin.query(
      "INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente A', $4, $4, $4)",
      [A.party, tenantId, companyA, actor],
    );
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    for (const table of ['parties', 'commission_rules', 'salespeople', 'price_list_items', 'price_lists', 'catalog_item_variants', 'catalog_items', 'catalog_categories']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
  }

  /** Roda como dz23_app no escopo da empresa A, sempre desfeito no fim. */
  async function inA<T>(work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyA]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  async function failure(sql: string, params: unknown[]): Promise<PgError> {
    return inA(async () => {
      try {
        await app.query(sql, params);
      } catch (error) {
        return error as PgError;
      }
      return { code: 'NO_ERROR' };
    });
  }

  const insertListItem = "INSERT INTO public.price_list_items (tenant_id, company_id, price_list_id, item_id, variant_id, price, created_by) VALUES ($1, $2, $3, $4, $5, 9.9, 'teste:fixture')";
  const insertRule = "INSERT INTO public.commission_rules (tenant_id, company_id, scope, item_id, category_id, percent_bp, created_by) VALUES ($1, $2, $3, $4, $5, 500, 'teste:fixture')";
  const updateDefaults = 'UPDATE public.parties SET default_price_list_id = $3, default_salesperson_id = $4 WHERE tenant_id = $1 AND id = $2';

  it('linha de venda: item X com variação do item Y é recusada; item com a própria variação é aceito (auditoria Codex onda 2)', async () => {
    const constraint = await admin.query<{ def: string }>(
      "SELECT pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint WHERE conname = 'sales_document_items_variant_fkey'",
    );
    expect(constraint.rows).toEqual([{ def: 'FOREIGN KEY (tenant_id, company_id, item_id, variant_id) REFERENCES catalog_item_variants(tenant_id, company_id, item_id, id)' }]);
    // Documento e linha na MESMA transação do app, sempre desfeita (a conciliação de totais é
    // adiada para o COMMIT; a FK, não — a recusa vem no INSERT da linha).
    const line = (variantId: string) => inA(async () => {
      const documentId = randomUUID();
      await app.query(`
        INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'orcamento', 1, 'rascunho', $4, '2026-12-02', 10, 10, $5, $5, $5)`, [documentId, tenantId, companyA, A.party, actor]);
      try {
        await app.query(`
          INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, variant_id, description, quantity, unit_price, line_total)
          VALUES ($1, $2, $3, 1, $4, $5, 'Camiseta', 1, 10, 10)`, [tenantId, companyA, documentId, A.item, variantId]);
      } catch (error) {
        return error as PgError;
      }
      return { code: 'NO_ERROR' } as PgError;
    });
    expect((await line(A.variant)).code).toBe('NO_ERROR');
    const mixed = await line(A.otherVariant);
    expect({ code: mixed.code, constraint: mixed.constraint }).toEqual({ code: '23503', constraint: 'sales_document_items_variant_fkey' });
    const foreign = await line(B.variant);
    expect({ code: foreign.code, constraint: foreign.constraint }).toEqual({ code: '23503', constraint: 'sales_document_items_variant_fkey' });
  });

  it('roda como dz23_app (sem REFERENCES) e as 6 FK existem validadas', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query<{ conname: string; convalidated: boolean }>(`
      SELECT conname, convalidated FROM pg_catalog.pg_constraint
       WHERE contype = 'f' AND conname = ANY ($1) ORDER BY conname`, [[
      'commission_rules_category_fkey', 'commission_rules_item_fkey', 'parties_default_price_list_fkey',
      'parties_default_salesperson_fkey', 'price_list_items_item_fkey', 'price_list_items_variant_fkey',
    ]]);
    expect(rows).toEqual([
      { conname: 'commission_rules_category_fkey', convalidated: true },
      { conname: 'commission_rules_item_fkey', convalidated: true },
      { conname: 'parties_default_price_list_fkey', convalidated: true },
      { conname: 'parties_default_salesperson_fkey', convalidated: true },
      { conname: 'price_list_items_item_fkey', convalidated: true },
      { conname: 'price_list_items_variant_fkey', convalidated: true },
    ]);
    const references = await admin.query(`
      SELECT bool_or(has_any_column_privilege('dz23_app', t, 'REFERENCES')) AS any_references
        FROM unnest(ARRAY['public.price_list_items', 'public.commission_rules', 'public.parties', 'public.catalog_items', 'public.price_lists', 'public.salespeople']) AS t`);
    expect(references.rows).toEqual([{ any_references: false }]);
  });

  it('item de tabela de preço: aceita item e variação da própria empresa; recusa inexistente, de outra empresa e variação de outro item', async () => {
    expect((await failure(insertListItem, [tenantId, companyA, A.list, A.item, null])).code).toBe('NO_ERROR');
    expect((await failure(insertListItem, [tenantId, companyA, A.list, A.item, A.variant])).code).toBe('NO_ERROR');
    const cases: Array<[string, unknown[], string]> = [
      ['item inexistente', [tenantId, companyA, A.list, randomUUID(), null], 'price_list_items_item_fkey'],
      ['item da empresa B', [tenantId, companyA, A.list, B.item, null], 'price_list_items_item_fkey'],
      ['variação inexistente', [tenantId, companyA, A.list, A.item, randomUUID()], 'price_list_items_variant_fkey'],
      ['variação de outro item da A', [tenantId, companyA, A.list, A.item, A.otherVariant], 'price_list_items_variant_fkey'],
      ['variação da empresa B', [tenantId, companyA, A.list, A.item, B.variant], 'price_list_items_variant_fkey'],
    ];
    for (const [label, params, constraint] of cases) {
      const error = await failure(insertListItem, params);
      expect({ label, code: error.code, constraint: error.constraint }).toEqual({ label, code: '23503', constraint });
    }
  });

  it('regra de comissão: aceita item e categoria da própria empresa; recusa inexistente e de outra empresa', async () => {
    expect((await failure(insertRule, [tenantId, companyA, 'item', A.item, null])).code).toBe('NO_ERROR');
    expect((await failure(insertRule, [tenantId, companyA, 'categoria', null, A.category])).code).toBe('NO_ERROR');
    const cases: Array<[string, unknown[], string]> = [
      ['item inexistente', [tenantId, companyA, 'item', randomUUID(), null], 'commission_rules_item_fkey'],
      ['item da empresa B', [tenantId, companyA, 'item', B.item, null], 'commission_rules_item_fkey'],
      ['categoria inexistente', [tenantId, companyA, 'categoria', null, randomUUID()], 'commission_rules_category_fkey'],
      ['categoria da empresa B', [tenantId, companyA, 'categoria', null, B.category], 'commission_rules_category_fkey'],
    ];
    for (const [label, params, constraint] of cases) {
      const error = await failure(insertRule, params);
      expect({ label, code: error.code, constraint: error.constraint }).toEqual({ label, code: '23503', constraint });
    }
  });

  it('pessoa: aceita tabela de preço e vendedor padrão da própria empresa; recusa inexistente e de outra empresa', async () => {
    const accepted = await inA(async () => {
      const result = await app.query(updateDefaults, [tenantId, A.party, A.list, A.seller]);
      return result.rowCount;
    });
    expect(accepted).toBe(1);
    const cases: Array<[string, unknown[], string]> = [
      ['tabela inexistente', [tenantId, A.party, randomUUID(), null], 'parties_default_price_list_fkey'],
      ['tabela da empresa B', [tenantId, A.party, B.list, null], 'parties_default_price_list_fkey'],
      ['vendedor inexistente', [tenantId, A.party, null, randomUUID()], 'parties_default_salesperson_fkey'],
      ['vendedor da empresa B', [tenantId, A.party, null, B.seller], 'parties_default_salesperson_fkey'],
    ];
    for (const [label, params, constraint] of cases) {
      const error = await failure(updateDefaults, params);
      expect({ label, code: error.code, constraint: error.constraint }).toEqual({ label, code: '23503', constraint });
    }
  });

  it('o repositório de preços traduz a recusa da FK para PricingError (a API responde 422 com a próxima ação)', async () => {
    const repository = new DrizzlePricingRepository(database);
    const scopeA = { tenantId, companyId: companyA };
    const codeOf = async (work: Promise<unknown>) => {
      try {
        await work;
        return 'NO_ERROR';
      } catch (error) {
        return error instanceof PricingError ? error.code : `OUTRO: ${(error as Error).message}`;
      }
    };
    const inScope = <T>(work: (tx: Parameters<Parameters<DatabaseService['withTenantScope']>[1]>[0]) => Promise<T>) => database.withTenantScope(scopeA, work);
    expect(await codeOf(inScope((tx) => repository.createPriceList(tx, scopeA, { name: `L-${randomUUID()}`, kind: 'fixa', appliesTo: 'todos', active: true, items: [{ itemId: B.item, priceCents: 100 }] }, actor)))).toBe('PRICING_ITEM_NOT_FOUND');
    expect(await codeOf(inScope((tx) => repository.createPriceList(tx, scopeA, { name: `L-${randomUUID()}`, kind: 'fixa', appliesTo: 'todos', active: true, items: [{ itemId: A.item, variantId: A.otherVariant, priceCents: 100 }] }, actor)))).toBe('PRICING_VARIANT_NOT_FOUND');
    expect(await codeOf(inScope((tx) => repository.createCommissionRule(tx, scopeA, { salespersonId: null, scope: 'item', itemId: randomUUID(), percentBp: 100, base: 'faturamento', active: true }, actor)))).toBe('PRICING_ITEM_NOT_FOUND');
    expect(await codeOf(inScope((tx) => repository.createCommissionRule(tx, scopeA, { salespersonId: null, scope: 'categoria', categoryId: B.category, percentBp: 100, base: 'faturamento', active: true }, actor)))).toBe('PRICING_CATEGORY_NOT_FOUND');
  });
});
