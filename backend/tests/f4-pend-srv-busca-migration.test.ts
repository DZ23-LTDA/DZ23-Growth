import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-PEND-SRV item 4: a migração 20261210001381 (texto) só cria o índice trigrama da expressão que a busca usa. O Postgres
 * (nota existente intacta, busca pelo índice) está em f4-pend-srv.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001381_f4_busca_nota_v2.sql';
const sql = readFileSync(new URL(name, scripts), 'utf8').replace(/\r\n/gu, '\n');
const down = readFileSync(new URL(`down/${name}`, scripts), 'utf8').replace(/\r\n/gu, '\n');
const repository = readFileSync(new URL('../api/src/search/search.repository.ts', import.meta.url), 'utf8');

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto; nunca reescreve a nota (imutável)', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_BUSCA_NOTA_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/ALTER TABLE|UPDATE public|INSERT INTO|DELETE FROM|DISABLE TRIGGER|CREATE (OR REPLACE )?FUNCTION|GRANT |CONCURRENTLY/u);
  });

  it('o índice cobre a MESMA expressão da busca', () => {
    const expression = "pg_catalog.lower(COALESCE(number, '') || ' ' || COALESCE(series, '') || ' ' || COALESCE(access_key, ''))";
    expect(sql).toContain(`USING gin (${expression} public.gin_trgm_ops)`);
    expect(repository).toContain(expression.replace(/COALESCE\((\w+),/gu, 'COALESCE(f.$1,'));
  });

  it('down/ só apaga o índice', () => {
    expect(down).toContain('DROP INDEX public.idx_fiscal_documents_v2_proof_search;');
    expect(down).not.toMatch(/DROP (TABLE|COLUMN)/u);
  });
});