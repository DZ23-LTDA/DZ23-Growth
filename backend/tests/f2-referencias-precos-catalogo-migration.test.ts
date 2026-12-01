import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F2-C3 (achado da auditoria da onda 1): migração 20261202000950_f2_referencias_precos_catalogo.sql.
 * As tabelas da C1 (preços) e da B1 (pessoas) nasceram sem FK para o catálogo e para os preços
 * porque rodaram em paralelo; esta migração fecha as referências com FK composta
 * (tenant_id, company_id, id) — referência inexistente ou de outra empresa é recusada pelo banco.
 * Teste estático; o efeito no Postgres real fica em f2-referencias-precos-catalogo.integration.test.ts
 * (banco descartável dz23_f2_c3).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202000950_f2_referencias_precos_catalogo.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

/** Restrição, tabela, colunas de origem, tabela e colunas de destino. */
const FOREIGN_KEYS = [
  ['price_list_items_item_fkey', 'price_list_items', '(tenant_id, company_id, item_id)', 'catalog_items', '(tenant_id, company_id, id)'],
  ['price_list_items_variant_fkey', 'price_list_items', '(tenant_id, company_id, item_id, variant_id)', 'catalog_item_variants', '(tenant_id, company_id, item_id, id)'],
  ['commission_rules_item_fkey', 'commission_rules', '(tenant_id, company_id, item_id)', 'catalog_items', '(tenant_id, company_id, id)'],
  ['commission_rules_category_fkey', 'commission_rules', '(tenant_id, company_id, category_id)', 'catalog_categories', '(tenant_id, company_id, id)'],
  ['parties_default_price_list_fkey', 'parties', '(tenant_id, company_id, default_price_list_id)', 'price_lists', '(tenant_id, company_id, id)'],
  ['parties_default_salesperson_fkey', 'parties', '(tenant_id, company_id, default_salesperson_id)', 'salespeople', '(tenant_id, company_id, id)'],
  // Auditoria Codex da onda 2: a linha de venda juntava o item X com a variação do item Y.
  ['sales_document_items_variant_fkey', 'sales_document_items', '(tenant_id, company_id, item_id, variant_id)', 'catalog_item_variants', '(tenant_id, company_id, item_id, id)'],
] as const;

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_REFERENCIAS_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    // Só acrescenta FK: não cria tabela, não mexe em papel, privilégio nem dado.
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|CREATE TABLE|DROP TABLE|TRUNCATE public|DELETE FROM|UPDATE public|INSERT INTO|GRANT |REVOKE /u);
  });

  it('linha de venda: a FK da variação (só pela variação) é trocada pela composta COM o item, mesmo nome', () => {
    const drop = sql.indexOf('ALTER TABLE public.sales_document_items DROP CONSTRAINT sales_document_items_variant_fkey;');
    const add = sql.indexOf('ALTER TABLE public.sales_document_items ADD CONSTRAINT sales_document_items_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id)');
    expect(drop).toBeGreaterThan(-1);
    expect(add).toBeGreaterThan(drop);
    // O down/ volta a FK antiga (só pela variação), depois de tirar a composta.
    const downDrop = down.indexOf('ALTER TABLE public.sales_document_items DROP CONSTRAINT sales_document_items_variant_fkey;');
    const downAdd = down.indexOf('ALTER TABLE public.sales_document_items ADD CONSTRAINT sales_document_items_variant_fkey FOREIGN KEY (tenant_id, company_id, variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, id);');
    expect(downDrop).toBeGreaterThan(-1);
    expect(downAdd).toBeGreaterThan(downDrop);
  });

  it('as 7 referências viram FK composta (tenant_id, company_id, ...) sem cascata, validadas na hora', () => {
    for (const [constraint, table, from, target, to] of FOREIGN_KEYS) {
      const statement = `ALTER TABLE public.${table} ADD CONSTRAINT ${constraint} FOREIGN KEY ${from} REFERENCES public.${target}${to};`;
      expect(sql, constraint).toContain(statement);
    }
    expect(sql).not.toMatch(/ON DELETE|ON UPDATE|NOT VALID|DEFERRABLE/u);
  });

  it('antes da FK, recusa com mensagem clara se já houver referência órfã (nada é apagado nem consertado)', () => {
    for (const [constraint] of FOREIGN_KEYS) expect(sql, constraint).toContain(`'${constraint}'`);
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_REFERENCIAS_ORPHAN:%'");
    const orphanCheck = sql.indexOf('DZ23_F2_REFERENCIAS_ORPHAN');
    const firstAlter = sql.indexOf('ALTER TABLE public.');
    expect(orphanCheck).toBeGreaterThan(-1);
    expect(orphanCheck).toBeLessThan(firstAlter);
  });

  it('conferência final em DO $$ falha fechada se faltar FK, se ela não estiver validada ou se o app ganhar REFERENCES', () => {
    const check = sql.slice(sql.lastIndexOf('DO $f2_referencias_check$'));
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_REFERENCIAS_FK_MISSING:%'");
    expect(check).toContain('convalidated');
    expect(check).toContain("contype = 'f'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_REFERENCIAS_PRIVILEGE:%:%'");
    for (const [constraint] of FOREIGN_KEYS) expect(check, constraint).toContain(constraint);
  });

  it('down/: remove as 7 FK (a da linha de venda volta à antiga) (as tabelas e os dados ficam) e a ordem é a inversa', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(down).not.toMatch(/DROP TABLE|DELETE FROM|TRUNCATE/u);
    let last = Number.POSITIVE_INFINITY;
    for (const [constraint, table] of FOREIGN_KEYS) {
      const at = down.indexOf(`ALTER TABLE public.${table} DROP CONSTRAINT ${constraint};`);
      expect(at, constraint).toBeGreaterThan(-1);
      expect(at, constraint).toBeLessThan(last);
      last = at;
    }
  });
});
