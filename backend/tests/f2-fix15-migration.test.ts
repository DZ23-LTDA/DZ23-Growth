import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F2-FIX15: migração 20261202003100_f2_fix15_cadastros_integridade.sql. Teste estático; o efeito no
 * banco real (duas transações ao mesmo tempo, gatilhos, ciclo) fica em
 * f2-fix15-cadastros.integration.test.ts (dz23_f2_fix15).
 *   - item 25: venda/contrato/oportunidade não apontam para pessoa excluída (FOR KEY SHARE + 23503
 *     com o nome da FK) e pessoa com referência viva não é excluída (lock FOR UPDATE + PARTY_IN_USE),
 *     menos pessoa de demonstração e o migrador;
 *   - item 29: ciclo de categoria recusado no banco (CTE recursiva sob trava por empresa).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202003100_f2_fix15_cadastros_integridade.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const migration = read(new URL(name, scriptsDir));
const code = migration.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const down = read(new URL(`down/${name}`, scriptsDir));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

describe(`migração ${name}`, () => {
  it('existe, roda como migrador, com lock_timeout curto, search_path vazio e sem BEGIN/COMMIT; tem down', () => {
    expect(migration.length).toBeGreaterThan(0);
    expect(migration).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(migration).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(migration).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(code).not.toMatch(/\bBEGIN;|\bCOMMIT;/u);
    for (const trigger of ['trg_sales_documents_party_alive', 'trg_sales_contracts_party_alive', 'trg_crm_opportunities_party_alive', 'trg_parties_delete_guard', 'trg_catalog_categories_cycle_guard']) {
      expect(down).toContain(`DROP TRIGGER IF EXISTS ${trigger}`);
    }
    for (const fn of ['party_reference_alive', 'party_delete_guard', 'catalog_category_cycle_guard']) {
      expect(down).toContain(`DROP FUNCTION IF EXISTS dz23_private.${fn}()`);
    }
  });

  it('item 25: referência nova a pessoa excluída é recusada com o código e a FK da tabela', () => {
    const fn = block(migration, 'CREATE FUNCTION dz23_private.party_reference_alive()', '$party_alive$;');
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toMatch(/FOR KEY SHARE;/u);
    expect(fn).toContain("ERRCODE = '23503'");
    expect(fn).toContain("CONSTRAINT = TG_TABLE_NAME || '_party_fkey'");
    expect(fn).toContain("TG_OP = 'UPDATE' AND NEW.party_id IS NOT DISTINCT FROM OLD.party_id");
    for (const table of ['sales_documents', 'sales_contracts', 'crm_opportunities']) {
      expect(migration).toContain(`CREATE TRIGGER trg_${table}_party_alive BEFORE INSERT OR UPDATE OF party_id ON public.${table}`);
    }
  });

  it('item 25: pessoa com referência viva não é excluída; trava FOR UPDATE antes de conferir; demonstração e migrador passam', () => {
    const fn = block(migration, 'CREATE FUNCTION dz23_private.party_delete_guard()', '$party_delete$;');
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn.indexOf('FOR UPDATE')).toBeGreaterThan(-1);
    expect(fn.indexOf('FOR UPDATE')).toBeLessThan(fn.indexOf('PERFORM 1 FROM public.sales_documents'));
    expect(fn).toContain('IF FOUND THEN');
    expect(fn).toContain("MESSAGE = 'PARTY_IN_USE'");
    for (const table of ['sales_documents', 'sales_contracts', 'crm_opportunities']) {
      expect(fn).toMatch(new RegExp(`FROM public\\.${table} \\w+\\s+WHERE[^\\n]*deleted_at IS NULL`, 'u'));
    }
    expect(migration).toContain('FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NOT OLD.is_demo)');
  });

  it('item 29: ciclo de categoria recusado no banco, sob trava por empresa', () => {
    const fn = block(migration, 'CREATE FUNCTION dz23_private.catalog_category_cycle_guard()', '$category_cycle$;');
    expect(fn).toContain('pg_catalog.pg_advisory_xact_lock(');
    expect(fn).toContain('WITH RECURSIVE ancestors');
    expect(fn).toContain("MESSAGE = 'CATEGORY_CYCLE'");
    expect(fn).toContain("ERRCODE = '23514'");
    expect(migration).toContain('CREATE TRIGGER trg_catalog_categories_cycle_guard BEFORE INSERT OR UPDATE OF parent_id ON public.catalog_categories');
  });

  it('funções sem EXECUTE para PUBLIC, dono dz23_migrator e conferência final que falha fechada', () => {
    for (const fn of ['party_reference_alive', 'party_delete_guard', 'catalog_category_cycle_guard']) {
      expect(migration).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn}() FROM PUBLIC;`);
      expect(migration).toContain(`ALTER FUNCTION dz23_private.${fn}() OWNER TO dz23_migrator;`);
    }
    expect(migration).toContain('DZ23_F2_FIX15_FUNCTION_PUBLIC');
    expect(migration).toContain('DZ23_F2_FIX15_TRIGGER_MISSING');
  });
});
