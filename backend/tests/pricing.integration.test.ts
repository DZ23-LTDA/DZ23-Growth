import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzlePricingRepository, PricingError } from '../api/src/pricing/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';

/*
 * F2-C1 no Postgres real (migração 20261202000600_f2_precos_vendedores_regras.sql), banco
 * descartável dz23_f2_c1, como dz23_app:
 *   - empresa B não lê nem grava linha da A nas 4 tabelas (RLS e FK composta);
 *   - CHECKs e únicos parciais recusam o que as regras puras recusam;
 *   - o repositório Drizzle converte numeric(14,2) ↔ centavos sem perder centavo e mapeia as
 *     recusas do banco para PricingError com code;
 *   - o app não apaga tabela, vendedor nem regra (só marca deleted_at) e não muda id/empresa.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-c1-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
// F2-C3 (000950): item, variação e categoria precisam existir no catálogo da empresa A (FK composta).
const ITEM = randomUUID();
const VARIANT = randomUUID();
const ITEM2 = randomUUID();
const CATEGORY = randomUUID();
const actor = 'user-c1-dono';
const TABLES = ['price_lists', 'price_list_items', 'salespeople', 'commission_rules'] as const;

type PgError = { code?: string; message?: string; constraint?: string; cause?: { code?: string; message?: string; constraint?: string } };

describeWithDatabase('F2-C1: preços, vendedores e regras de comissão no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let repository: DrizzlePricingRepository;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '5',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    repository = new DrizzlePricingRepository(database);
    await cleanup();
    await seedCatalog();
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    for (const nameOf of ['commission_rules', 'salespeople', 'price_list_items', 'price_lists', 'catalog_item_variants', 'catalog_items', 'catalog_categories']) {
      await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    }
  }

  /** F2-C3: o catálogo mínimo da empresa A que as tabelas de preço e as regras referenciam. */
  async function seedCatalog(): Promise<void> {
    await admin.query('INSERT INTO public.catalog_categories (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', [CATEGORY, tenantId, companyA, 'Roupas']);
    await admin.query(
      "INSERT INTO public.catalog_items (id, tenant_id, company_id, type, format, name, sku, owner_id) VALUES ($1, $2, $3, 'produto', 'com_variacao', 'Camiseta', $4, $5)",
      [ITEM, tenantId, companyA, `C1-${ITEM.slice(0, 8)}`, actor],
    );
    await admin.query(
      'INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4, $5, $6)',
      [VARIANT, tenantId, companyA, ITEM, JSON.stringify({ cor: 'azul' }), `C1-V-${VARIANT.slice(0, 8)}`],
    );
    await admin.query(
      "INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Instalação', $4, $5)",
      [ITEM2, tenantId, companyA, `C1-${ITEM2.slice(0, 8)}`, actor],
    );
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(companyId: string | null, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      if (companyId) {
        await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      }
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  const inA = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);

  it('o app roda como dz23_app: sem TRUNCATE, sem DELETE nos cadastros, DELETE só nos itens da lista, sem mudar a chave', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    for (const nameOf of TABLES) {
      const { rows } = await admin.query(`
        SELECT has_table_privilege('dz23_app', $1, 'SELECT') AS can_select,
               has_table_privilege('dz23_app', $1, 'INSERT') AS can_insert,
               has_table_privilege('dz23_app', $1, 'DELETE') AS can_delete,
               has_table_privilege('dz23_app', $1, 'TRUNCATE,REFERENCES,TRIGGER') AS can_destroy,
               has_column_privilege('dz23_app', $1, 'company_id', 'UPDATE') AS can_move_company,
               has_column_privilege('dz23_app', $1, 'id', 'UPDATE') AS can_change_id,
               has_column_privilege('dz23_app', $1, 'updated_at', 'UPDATE') AS can_touch,
               has_table_privilege('dz23_scheduler', $1, 'SELECT,INSERT,UPDATE,DELETE') AS scheduler_any,
               has_table_privilege('public', $1, 'SELECT,INSERT,UPDATE,DELETE') AS public_any,
               (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = $1::regclass) AS forced
      `, [`public.${nameOf}`]);
      expect(rows[0], nameOf).toEqual({
        can_select: true,
        can_insert: true,
        can_delete: nameOf === 'price_list_items',
        can_destroy: false,
        can_move_company: false,
        can_change_id: false,
        can_touch: true,
        scheduler_any: false,
        public_any: false,
        forced: true,
      });
    }
  });

  it('o repositório grava e lê pelo banco, com centavos exatos (inclusive o teto do numeric(14,2))', async () => {
    const created = await inA((tx) => repository.createPriceList(tx, scopeA, {
      name: 'Atacado', kind: 'fixa', appliesTo: 'produtos', active: true, validFrom: '2026-12-01', validTo: '2026-12-31',
      items: [
        { itemId: ITEM, priceCents: 1999 },
        { itemId: ITEM, variantId: VARIANT, priceCents: 99_999_999_999_999 },
      ],
    }, actor));
    const read = await repository.getPriceList(scopeA, created.id);
    expect(read).toEqual(created);
    expect(read?.items).toEqual(expect.arrayContaining([
      { itemId: ITEM, priceCents: 1999 },
      { itemId: ITEM, variantId: VARIANT, priceCents: 99_999_999_999_999 },
    ]));
    expect(read).toEqual(expect.objectContaining({ validFrom: '2026-12-01', validTo: '2026-12-31', appliesTo: 'produtos' }));
    const stored = await admin.query<{ price: string; created_by: string }>(
      'SELECT price::text AS price, created_by FROM public.price_list_items WHERE price_list_id = $1 ORDER BY price', [created.id],
    );
    expect(stored.rows).toEqual([{ price: '19.99', created_by: actor }, { price: '999999999999.99', created_by: actor }]);

    const replaced = await inA((tx) => repository.replacePriceListItems(tx, scopeA, created.id, [{ itemId: ITEM, priceCents: 1 }], actor));
    expect(replaced.items).toEqual([{ itemId: ITEM, priceCents: 1 }]);
    const { before, after } = await inA((tx) => repository.updatePriceList(tx, scopeA, created.id, { kind: 'percentual', adjustmentBp: -1000 }, actor));
    expect(before.kind).toBe('fixa');
    expect(after).toEqual(expect.objectContaining({ kind: 'percentual', adjustmentBp: -1000 }));
    expect((await repository.listPriceLists(scopeA)).map((item) => [item.name, item.itemCount])).toEqual([['Atacado', 1]]);
  });

  it('empresa B não lê nenhuma linha da A nas 4 tabelas, nem pelo repositório', async () => {
    const list = (await repository.listPriceLists(scopeA))[0]!;
    const ana = await inA((tx) => repository.createSalesperson(tx, scopeA, { name: 'Ana', userId: 'user-c1-ana', defaultCommissionBp: 250, active: true }, actor));
    await inA((tx) => repository.createCommissionRule(tx, scopeA, { salespersonId: ana.id, scope: 'item', itemId: ITEM, percentBp: 500, base: 'recebimento', active: true }, actor));
    for (const nameOf of TABLES) {
      const seen = await asApp(companyB, () => app.query(`SELECT count(*)::int AS total FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]));
      expect(seen.rows, nameOf).toEqual([{ total: 0 }]);
      const own = await asApp(companyA, () => app.query(`SELECT count(*)::int AS total FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]));
      expect(own.rows[0]!.total, nameOf).toBeGreaterThan(0);
    }
    expect(await repository.getPriceList(scopeB, list.id)).toBeNull();
    expect(await repository.getSalesperson(scopeB, ana.id)).toBeNull();
    expect(await repository.findSalespersonByUserId(scopeB, 'user-c1-ana')).toBeNull();
    expect(await repository.listCommissionRules(scopeB)).toEqual([]);
  });

  it('empresa B não grava na A: INSERT com a empresa da A, UPDATE de linha da A e item na lista da A são recusados', async () => {
    const list = (await repository.listPriceLists(scopeA))[0]!;
    const forged = await asApp(companyB, () => errorOf(app.query(
      "INSERT INTO public.price_lists (tenant_id, company_id, name, kind, created_by) VALUES ($1, $2, 'Forjada', 'fixa', 'teste:fixture')", [tenantId, companyA],
    )));
    expect(forged.code).toBe('42501');
    const updated = await asApp(companyB, () => app.query(
      "UPDATE public.price_lists SET name = 'Roubada' WHERE tenant_id = $1 AND id = $2", [tenantId, list.id],
    ));
    expect(updated.rowCount).toBe(0);
    // Item na lista da A com a empresa B: a FK composta (tenant, empresa, lista) não acha o pai.
    const crossItem = await asApp(companyB, () => errorOf(app.query(
      "INSERT INTO public.price_list_items (tenant_id, company_id, price_list_id, item_id, price, created_by) VALUES ($1, $2, $3, $4, 1, 'teste:fixture')",
      [tenantId, companyB, list.id, ITEM],
    )));
    expect(crossItem.code).toBe('23503');
    const removed = await asApp(companyB, () => app.query('DELETE FROM public.price_list_items WHERE tenant_id = $1', [tenantId]));
    expect(removed.rowCount).toBe(0);
    // O repositório da B também não acha a lista da A.
    const viaRepository = await errorOf(database.withTenantScope(scopeB, (tx) => repository.replacePriceListItems(tx, scopeB, list.id, [], actor)));
    expect(viaRepository).toBeInstanceOf(PricingError);
    expect((viaRepository as PricingError).code).toBe('PRICE_LIST_NOT_FOUND');
    expect((await repository.getPriceList(scopeA, list.id))?.name).toBe('Atacado');
  });

  it('regra de comissão com vendedor de outra empresa: o banco recusa (FK composta) e o repositório diz COMMISSION_RULE_SALESPERSON_NOT_FOUND', async () => {
    const ana = (await repository.listSalespeople(scopeA))[0]!;
    const failure = await errorOf(database.withTenantScope(scopeB, (tx) => repository.createCommissionRule(tx, scopeB, {
      salespersonId: ana.id, scope: 'geral', percentBp: 100, base: 'faturamento', active: true,
    }, actor)));
    expect(failure).toBeInstanceOf(PricingError);
    expect((failure as PricingError).code).toBe('COMMISSION_RULE_SALESPERSON_NOT_FOUND');
    const raw = await asApp(companyB, () => errorOf(app.query(
      "INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, percent_bp, created_by) VALUES ($1, $2, $3, 'geral', 100, 'teste:fixture')",
      [tenantId, companyB, ana.id],
    )));
    expect(raw.code).toBe('23503');
  });

  it('CHECKs do banco recusam o que as regras puras recusam', async () => {
    const list = (await repository.listPriceLists(scopeA))[0]!;
    const cases: Array<[string, string, unknown[]]> = [
      ['percentual sem ajuste', "INSERT INTO public.price_lists (tenant_id, company_id, name, kind, created_by) VALUES ($1, $2, 'P', 'percentual', 'teste:fixture')", [tenantId, companyA]],
      ['fixa com ajuste', "INSERT INTO public.price_lists (tenant_id, company_id, name, kind, adjustment_bp, created_by) VALUES ($1, $2, 'F', 'fixa', 100, 'teste:fixture')", [tenantId, companyA]],
      ['ajuste de −100 %', "INSERT INTO public.price_lists (tenant_id, company_id, name, kind, adjustment_bp, created_by) VALUES ($1, $2, 'Z', 'percentual', -10000, 'teste:fixture')", [tenantId, companyA]],
      ['validade invertida', "INSERT INTO public.price_lists (tenant_id, company_id, name, kind, valid_from, valid_to, created_by) VALUES ($1, $2, 'V', 'fixa', '2026-12-10', '2026-12-01', 'teste:fixture')", [tenantId, companyA]],
      ['aplicação desconhecida', "INSERT INTO public.price_lists (tenant_id, company_id, name, kind, applies_to, created_by) VALUES ($1, $2, 'X', 'fixa', 'kits', 'teste:fixture')", [tenantId, companyA]],
      ['nome em branco', "INSERT INTO public.price_lists (tenant_id, company_id, name, kind, created_by) VALUES ($1, $2, '   ', 'fixa', 'teste:fixture')", [tenantId, companyA]],
      ['preço negativo', "INSERT INTO public.price_list_items (tenant_id, company_id, price_list_id, item_id, price, created_by) VALUES ($1, $2, $3, $4, -0.01, 'teste:fixture')", [tenantId, companyA, list.id, randomUUID()]],
      ['regra geral com item', "INSERT INTO public.commission_rules (tenant_id, company_id, scope, item_id, percent_bp, created_by) VALUES ($1, $2, 'geral', $3, 100, 'teste:fixture')", [tenantId, companyA, ITEM]],
      ['regra de item sem item', "INSERT INTO public.commission_rules (tenant_id, company_id, scope, percent_bp, created_by) VALUES ($1, $2, 'item', 100, 'teste:fixture')", [tenantId, companyA]],
      ['regra de categoria com item', "INSERT INTO public.commission_rules (tenant_id, company_id, scope, category_id, item_id, percent_bp, created_by) VALUES ($1, $2, 'categoria', $3, $3, 100, 'teste:fixture')", [tenantId, companyA, ITEM]],
      ['comissão acima de 100 %', "INSERT INTO public.commission_rules (tenant_id, company_id, scope, percent_bp, created_by) VALUES ($1, $2, 'geral', 10001, 'teste:fixture')", [tenantId, companyA]],
      ['base desconhecida', "INSERT INTO public.commission_rules (tenant_id, company_id, scope, percent_bp, base, created_by) VALUES ($1, $2, 'geral', 100, 'lucro', 'teste:fixture')", [tenantId, companyA]],
      ['padrão do vendedor negativo', "INSERT INTO public.salespeople (tenant_id, company_id, name, default_commission_bp, created_by) VALUES ($1, $2, 'N', -1, 'teste:fixture')", [tenantId, companyA]],
    ];
    for (const [label, statement, values] of cases) {
      const failure = await asApp(companyA, () => errorOf(app.query(statement, values)));
      expect(failure.code, label).toBe('23514');
    }
  });

  it('únicos: nome de lista e usuário do vendedor entre os ativos; mesmo item/variação uma vez por lista', async () => {
    const list = (await repository.listPriceLists(scopeA))[0]!;
    const duplicateName = await errorOf(inA((tx) => repository.createPriceList(tx, scopeA, { name: ' atacado ', kind: 'fixa', appliesTo: 'todos', active: true }, actor)));
    expect((duplicateName as PricingError).code).toBe('PRICE_LIST_NAME_DUPLICATE');
    const rawName = await asApp(companyA, () => errorOf(app.query(
      "INSERT INTO public.price_lists (tenant_id, company_id, name, kind, created_by) VALUES ($1, $2, 'ATACADO', 'fixa', 'teste:fixture')", [tenantId, companyA],
    )));
    expect(rawName.code).toBe('23505');
    // Mesma lista, mesmo item, variação nula duas vezes: NULLS NOT DISTINCT recusa.
    const rawItem = await asApp(companyA, async () => {
      await app.query("INSERT INTO public.price_list_items (tenant_id, company_id, price_list_id, item_id, price, created_by) VALUES ($1, $2, $3, $4, 1, 'teste:fixture')", [tenantId, companyA, list.id, ITEM2]);
      return errorOf(app.query("INSERT INTO public.price_list_items (tenant_id, company_id, price_list_id, item_id, price, created_by) VALUES ($1, $2, $3, $4, 2, 'teste:fixture')", [tenantId, companyA, list.id, ITEM2]));
    });
    expect(rawItem.code).toBe('23505');
    const duplicateUser = await errorOf(inA((tx) => repository.createSalesperson(tx, scopeA, { name: 'Outra Ana', userId: 'user-c1-ana', active: true }, actor)));
    expect((duplicateUser as PricingError).code).toBe('SALESPERSON_USER_DUPLICATE');
    // A empresa B pode usar o mesmo nome e o mesmo usuário.
    await database.withTenantScope(scopeB, (tx) => repository.createPriceList(tx, scopeB, { name: 'Atacado', kind: 'fixa', appliesTo: 'todos', active: true }, actor));
    await database.withTenantScope(scopeB, (tx) => repository.createSalesperson(tx, scopeB, { name: 'Ana B', userId: 'user-c1-ana', active: true }, actor));
  });

  it('apagar marca deleted_at (o app não tem DELETE), some das leituras e libera nome e usuário', async () => {
    const list = (await repository.listPriceLists(scopeA))[0]!;
    const hardDelete = await asApp(companyA, () => errorOf(app.query('DELETE FROM public.price_lists WHERE id = $1', [list.id])));
    expect(hardDelete.code).toBe('42501');
    await inA((tx) => repository.softDeletePriceList(tx, scopeA, list.id, actor));
    expect(await repository.getPriceList(scopeA, list.id)).toBeNull();
    const stored = await admin.query('SELECT deleted_at IS NOT NULL AS deleted, updated_by FROM public.price_lists WHERE id = $1', [list.id]);
    expect(stored.rows).toEqual([{ deleted: true, updated_by: actor }]);
    await inA((tx) => repository.createPriceList(tx, scopeA, { name: 'Atacado', kind: 'fixa', appliesTo: 'todos', active: true }, actor));

    const ana = (await repository.listSalespeople(scopeA))[0]!;
    await inA((tx) => repository.softDeleteSalesperson(tx, scopeA, ana.id, actor));
    expect(await repository.findSalespersonByUserId(scopeA, 'user-c1-ana')).toBeNull();
    await inA((tx) => repository.createSalesperson(tx, scopeA, { name: 'Ana de novo', userId: 'user-c1-ana', active: true }, actor));
  });

  it('regras: "só os seus" filtra no banco; atualização troca o escopo dentro do CHECK; apagar marca deleted_at', async () => {
    const [ana] = await repository.listSalespeople(scopeA, { active: true });
    const beto = await inA((tx) => repository.createSalesperson(tx, scopeA, { name: 'Beto', active: true }, actor));
    const general = await inA((tx) => repository.createCommissionRule(tx, scopeA, { salespersonId: null, scope: 'geral', percentBp: 300, base: 'faturamento', active: true, validFrom: '2026-01-01' }, actor));
    const anaRule = await inA((tx) => repository.createCommissionRule(tx, scopeA, { salespersonId: ana!.id, scope: 'categoria', categoryId: CATEGORY, percentBp: 450, base: 'recebimento', active: true }, actor));
    const betoRule = await inA((tx) => repository.createCommissionRule(tx, scopeA, { salespersonId: beto.id, scope: 'geral', percentBp: 400, base: 'faturamento', active: true, legacySource: 'pos-commission-rules' }, actor));
    expect(await repository.getCommissionRule(scopeA, general.id)).toEqual(general);
    expect(general.validFrom).toBe('2026-01-01');
    expect(betoRule.legacySource).toBe('pos-commission-rules');
    const visible = (await repository.listCommissionRules(scopeA, { visibleToSalespersonIds: [ana!.id] })).map((rule) => rule.id);
    expect(visible).toContain(general.id);
    expect(visible).toContain(anaRule.id);
    expect(visible).not.toContain(betoRule.id);
    const { after } = await inA((tx) => repository.updateCommissionRule(tx, scopeA, anaRule.id, { scope: 'item', categoryId: null, itemId: ITEM }, actor));
    expect(after).toEqual(expect.objectContaining({ scope: 'item', itemId: ITEM }));
    expect(after.categoryId).toBeUndefined();
    await inA((tx) => repository.softDeleteCommissionRule(tx, scopeA, betoRule.id, actor));
    expect(await repository.getCommissionRule(scopeA, betoRule.id)).toBeNull();
  });

  it('sem escopo na transação nada é lido nem gravado', async () => {
    for (const nameOf of TABLES) {
      const seen = await asApp(null, () => app.query(`SELECT count(*)::int AS total FROM public.${nameOf}`));
      expect(seen.rows, nameOf).toEqual([{ total: 0 }]);
    }
    const failure = await asApp(null, () => errorOf(app.query(
      "INSERT INTO public.salespeople (tenant_id, company_id, name, created_by) VALUES ($1, $2, 'Sem escopo', 'teste:fixture')", [tenantId, companyA],
    )));
    expect(failure.code).toBe('42501');
  });
});
