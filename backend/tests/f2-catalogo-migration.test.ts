import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F2-B2: migração 20261202000500_f2_catalogo.sql (categorias, itens, variações e componentes de
 * kit). Teste estático; o efeito no banco real (SKU único entre itens e variações sob
 * concorrência, kit sem kit, empresa B isolada, search_text) fica em catalog.integration.test.ts,
 * banco descartável dz23_f2_b2.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202000500_f2_catalogo.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

const TABLES = ['catalog_categories', 'catalog_items', 'catalog_item_variants', 'catalog_kit_components'] as const;
const SCOPE = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_CATALOGO_MIGRATION_ROLE:%'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_CATALOGO_SEARCH_MISSING'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public/u);
  });

  it('as 4 tabelas têm as colunas padrão da F2 e a chave (tenant_id, company_id, id) para FK composta', () => {
    for (const table of TABLES) {
      const body = block(sql, `CREATE TABLE public.${table} (`, '\n);');
      expect(body, table).toMatch(/\n\s+id uuid DEFAULT pg_catalog\.gen_random_uuid\(\) NOT NULL,/u);
      for (const column of ['tenant_id text NOT NULL', 'company_id text NOT NULL', 'created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL',
        'updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL', 'created_by text', 'updated_by text', 'deleted_at timestamp with time zone']) {
        expect(body, `${table}.${column}`).toContain(`    ${column},`);
      }
      expect(body, table).toContain(`CONSTRAINT ${table}_pkey PRIMARY KEY (id)`);
      expect(body, table).toContain(`CONSTRAINT ${table}_scope_id_key UNIQUE (tenant_id, company_id, id)`);
      expect(body, table).toContain(`CONSTRAINT ${table}_scope_check CHECK`);
    }
  });

  it('catalog_items: tipos, formato, preço numeric(14,2), dados fiscais com formato, busca e campos de importação', () => {
    const items = block(sql, 'CREATE TABLE public.catalog_items (', '\n);');
    for (const column of ['sale_price numeric(14,2) DEFAULT 0 NOT NULL', 'cost_price numeric(14,2)', 'gross_weight_kg numeric(14,4)', 'net_weight_kg numeric(14,4)',
      'search_text text', 'legacy_source text', 'import_batch_id uuid', 'is_demo boolean DEFAULT false NOT NULL', 'active boolean DEFAULT true NOT NULL',
      'owner_id text NOT NULL', 'kit_pricing text', 'ncm text', 'cest text', 'origin smallint', 'nbs text', 'cclasstrib text', 'service_code_lc116 text']) {
      expect(items, column).toContain(`    ${column},`);
    }
    expect(items).toContain("CHECK (type IN ('produto', 'servico', 'kit'))");
    expect(items).toContain("CHECK (format IN ('simples', 'com_variacao'))");
    expect(items).toContain("CHECK ((type = 'produto') OR (format = 'simples'))");
    expect(items).toContain("CHECK ((type = 'kit') = (kit_pricing IS NOT NULL))");
    expect(items).toContain("CHECK ((kit_pricing IS NULL) OR (kit_pricing IN ('soma', 'fixo')))");
    expect(items).toContain('CHECK (sale_price >= (0)::numeric)');
    expect(items).toContain("CHECK ((ncm IS NULL) OR (ncm ~ '^[0-9]{8}$'::text))");
    expect(items).toContain("CHECK ((cest IS NULL) OR (cest ~ '^[0-9]{7}$'::text))");
    expect(items).toContain("CHECK ((nbs IS NULL) OR (nbs ~ '^[0-9]{9}$'::text))");
    expect(items).toContain("CHECK ((cclasstrib IS NULL) OR (cclasstrib ~ '^[0-9]{6}$'::text))");
    expect(items).toContain("CHECK ((service_code_lc116 IS NULL) OR (service_code_lc116 ~ '^[0-9]{2}\\.[0-9]{2}$'::text))");
    expect(items).toContain('CHECK ((origin IS NULL) OR ((origin >= 0) AND (origin <= 8)))');
    expect(items).toContain("CHECK ((gtin IS NULL) OR (gtin ~ '^([0-9]{8}|[0-9]{12,14})$'::text))");
    expect(items).toContain('FOREIGN KEY (tenant_id, company_id, category_id) REFERENCES public.catalog_categories(tenant_id, company_id, id)');
  });

  it('variações: atributos objeto não vazio, chave de combinação gerada e FK composta no item', () => {
    const variants = block(sql, 'CREATE TABLE public.catalog_item_variants (', '\n);');
    expect(variants).toContain('attributes jsonb NOT NULL,');
    // Minúsculas e de volta a jsonb: as chaves voltam a ficar em ordem canônica, então "Cor"/"cor" e a
    // ordem dos atributos não criam combinação nova.
    expect(variants).toContain('attributes_key text GENERATED ALWAYS AS (((pg_catalog.lower((attributes)::text))::jsonb)::text) STORED,');
    expect(variants).toContain("CHECK ((pg_catalog.jsonb_typeof(attributes) = 'object'::text) AND (attributes <> '{}'::jsonb))");
    expect(variants).toContain('FOREIGN KEY (tenant_id, company_id, item_id) REFERENCES public.catalog_items(tenant_id, company_id, id) ON DELETE CASCADE');
    expect(variants).toContain('CONSTRAINT catalog_item_variants_item_key UNIQUE (tenant_id, company_id, item_id, id)');
    expect(sql).toContain('CREATE UNIQUE INDEX uq_catalog_item_variants_combination ON public.catalog_item_variants USING btree (tenant_id, company_id, item_id, attributes_key) WHERE (deleted_at IS NULL);');
  });

  it('componentes de kit: quantidade numeric(14,4) > 0, kit diferente do componente e variação do próprio componente', () => {
    const kit = block(sql, 'CREATE TABLE public.catalog_kit_components (', '\n);');
    expect(kit).toContain('quantity numeric(14,4) NOT NULL,');
    expect(kit).toContain('unit_price numeric(14,2) DEFAULT 0 NOT NULL,');
    expect(kit).toContain('CHECK (quantity > (0)::numeric)');
    expect(kit).toContain('CHECK (kit_item_id <> component_item_id)');
    expect(kit).toContain('FOREIGN KEY (tenant_id, company_id, kit_item_id) REFERENCES public.catalog_items(tenant_id, company_id, id) ON DELETE CASCADE');
    expect(kit).toContain('FOREIGN KEY (tenant_id, company_id, component_item_id) REFERENCES public.catalog_items(tenant_id, company_id, id)');
    expect(kit).toContain('FOREIGN KEY (tenant_id, company_id, component_item_id, component_variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, item_id, id)');
  });

  it('SKU único ativo por empresa em itens e em variações, mais gatilho que confere a outra tabela sob trava', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX uq_catalog_items_sku ON public.catalog_items USING btree (tenant_id, company_id, pg_catalog.lower(sku)) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE UNIQUE INDEX uq_catalog_item_variants_sku ON public.catalog_item_variants USING btree (tenant_id, company_id, pg_catalog.lower(sku)) WHERE (deleted_at IS NULL);');
    const guard = block(sql, 'CREATE FUNCTION dz23_private.catalog_sku_guard()', '$sku_guard$;');
    expect(guard).toContain('pg_catalog.pg_advisory_xact_lock');
    expect(guard).toContain("RAISE EXCEPTION 'CATALOG_SKU_DUPLICATE'");
    expect(guard).toContain("USING ERRCODE = '23505'");
    expect(sql).toContain('CREATE TRIGGER trg_catalog_items_sku_guard BEFORE INSERT OR UPDATE OF sku, deleted_at ON public.catalog_items FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_sku_guard();');
    expect(sql).toContain('CREATE TRIGGER trg_catalog_item_variants_sku_guard BEFORE INSERT OR UPDATE OF sku, deleted_at ON public.catalog_item_variants FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_sku_guard();');
  });

  it('gatilhos: kit não contém kit, tipo imutável, chave imutável, updated_at do banco e search_text com a normalização da busca', () => {
    const kitGuard = block(sql, 'CREATE FUNCTION dz23_private.catalog_kit_component_guard()', '$kit_guard$;');
    expect(kitGuard).toContain("RAISE EXCEPTION 'KIT_NESTED'");
    expect(kitGuard).toContain("RAISE EXCEPTION 'KIT_NOT_ALLOWED'");
    const rowGuard = block(sql, 'CREATE FUNCTION dz23_private.catalog_row_guard()', '$row_guard$;');
    expect(rowGuard).toContain("RAISE EXCEPTION 'CATALOG_KEY_IMMUTABLE'");
    expect(rowGuard).toContain("RAISE EXCEPTION 'CATALOG_TYPE_IMMUTABLE'");
    // O PL/pgSQL não para no primeiro falso do AND: NEW.type numa tabela sem a coluna quebraria a
    // atualização de variação, categoria e componente (achado da integração).
    expect(rowGuard).toMatch(/IF TG_TABLE_NAME = 'catalog_items' THEN\n\s+IF NEW\.type IS DISTINCT FROM OLD\.type THEN/u);
    expect(rowGuard).toContain('NEW.updated_at := pg_catalog.now();');
    const search = block(sql, 'CREATE FUNCTION dz23_private.set_catalog_item_search_text()', '$search$;');
    expect(search).toContain('dz23_private.search_normalize(');
    expect(search).toContain('dz23_private.search_compact(');
    expect(sql).toContain('CREATE TRIGGER trg_catalog_items_search_text BEFORE INSERT OR UPDATE ON public.catalog_items FOR EACH ROW EXECUTE FUNCTION dz23_private.set_catalog_item_search_text();');
    expect(sql).toContain('CREATE INDEX idx_catalog_items_search_text ON public.catalog_items USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);');
    for (const table of TABLES) {
      expect(sql, table).toContain(`CREATE TRIGGER trg_${table}_row_guard BEFORE UPDATE ON public.${table} FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_row_guard();`);
    }
    for (const fn of ['catalog_sku_guard()', 'catalog_kit_component_guard()', 'catalog_row_guard()', 'set_catalog_item_search_text()']) {
      expect(sql, fn).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn} FROM PUBLIC;`);
    }
    expect(sql).not.toMatch(/SECURITY DEFINER/u);
  });

  it('índices por (tenant_id, company_id, ...) para a lista e as FKs', () => {
    expect(sql).toContain('CREATE INDEX idx_catalog_items_scope_name ON public.catalog_items USING btree (tenant_id, company_id, name) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX idx_catalog_items_scope_category ON public.catalog_items USING btree (tenant_id, company_id, category_id) WHERE ((deleted_at IS NULL) AND (category_id IS NOT NULL));');
    expect(sql).toContain('CREATE INDEX idx_catalog_item_variants_scope_item ON public.catalog_item_variants USING btree (tenant_id, company_id, item_id);');
    expect(sql).toContain('CREATE INDEX idx_catalog_kit_components_scope_kit ON public.catalog_kit_components USING btree (tenant_id, company_id, kit_item_id);');
    expect(sql).toContain('CREATE INDEX idx_catalog_kit_components_scope_component ON public.catalog_kit_components USING btree (tenant_id, company_id, component_item_id);');
    expect(sql).toContain('CREATE UNIQUE INDEX uq_catalog_categories_name ON public.catalog_categories USING btree (tenant_id, company_id, pg_catalog.lower(name)) WHERE (deleted_at IS NULL);');
  });

  it('RLS ligado e forçado nas 4 tabelas, políticas _app_* por empresa e _migrator', () => {
    for (const table of TABLES) {
      expect(sql, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      const select = block(sql, `CREATE POLICY ${table}_app_select ON public.${table}`, ';');
      expect(select).toContain('FOR SELECT TO dz23_app');
      expect(select).toContain(`USING (${SCOPE})`);
      const insert = block(sql, `CREATE POLICY ${table}_app_insert ON public.${table}`, ';');
      expect(insert).toContain('FOR INSERT TO dz23_app');
      expect(insert).toContain(`WITH CHECK (${SCOPE})`);
      const update = block(sql, `CREATE POLICY ${table}_app_update ON public.${table}`, ';');
      expect(update).toContain(`USING (${SCOPE})`);
      expect(update).toContain(`WITH CHECK (${SCOPE})`);
      expect(sql, table).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator\n  USING (true) WITH CHECK (true);`);
    }
    // Exclusão é lógica (deleted_at) em categorias, itens e variações; só os componentes do kit são
    // trocados por inteiro (apagar e regravar).
    const deletePolicy = block(sql, 'CREATE POLICY catalog_kit_components_app_delete ON public.catalog_kit_components', ';');
    expect(deletePolicy).toContain(`FOR DELETE TO dz23_app USING (${SCOPE})`);
    expect(sql.match(/_app_delete ON/gu)).toHaveLength(1);
    expect(sql.match(/CREATE POLICY /gu)).toHaveLength(17);
  });

  it('privilégio mínimo: sem DELETE fora dos componentes, sem TRUNCATE e sem os outros papéis', () => {
    for (const table of TABLES) {
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.catalog_categories TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.catalog_items TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.catalog_item_variants TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.catalog_kit_components TO dz23_app;');
    expect(sql.match(/^GRANT /gmu)).toHaveLength(4);
    expect(sql).not.toMatch(/GRANT [^;]*(TRUNCATE|REFERENCES|TRIGGER)/u);
  });

  it('conferência final falha fechada (RLS, políticas, privilégios e gatilhos)', () => {
    const check = block(sql, 'DO $f2_catalogo_check$', '$f2_catalogo_check$;');
    expect(check).toContain('relforcerowsecurity');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE:%', 'APP_ACCESS_MISSING', 'TRIGGER_MISSING']) {
      expect(check, code).toContain(`RAISE EXCEPTION 'DZ23_F2_CATALOGO_${code}'`);
    }
    expect(check).toContain("'TRUNCATE,REFERENCES,TRIGGER'");
  });

  it('down/: só desfaz com o catálogo vazio e remove tabelas e funções', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_CATALOG_NOT_EMPTY'");
    const guardAt = down.indexOf('DZ23_CATALOG_NOT_EMPTY');
    for (const table of TABLES) {
      expect(down, table).toContain(`DROP TABLE public.${table};`);
      expect(guardAt).toBeLessThan(down.indexOf(`DROP TABLE public.${table};`));
    }
    for (const fn of ['catalog_sku_guard()', 'catalog_kit_component_guard()', 'catalog_row_guard()', 'set_catalog_item_search_text()']) {
      expect(down, fn).toContain(`DROP FUNCTION dz23_private.${fn};`);
    }
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
