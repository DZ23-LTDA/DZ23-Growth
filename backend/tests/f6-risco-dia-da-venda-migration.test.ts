import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * FIX-F6-RISCO (R-F6-54, item 2): migração 20261222000898_f6_dia_da_venda_do_caixa.sql (teste estático). O efeito no banco (dia gravado,
 * recusa de mudança, down que recusa e o ciclo down → up) está em f6-risco-troca-de-fuso.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261222000898_f6_dia_da_venda_do_caixa.sql';
const read = (path: string) => {
  const url = new URL(path, scriptsDir);
  if (!existsSync(url)) throw new Error(`arquivo ausente: ${url.pathname}`);
  return readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
};
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    const sql = read(name);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F6_DIA_VENDA_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('só mexe em pos_sales: preenche só a coluna nova, não abre privilégio e não desliga proteção', () => {
    for (const text of [read(name), read(`down/${name}`)]) {
      expect(code(text)).not.toMatch(/DELETE FROM|INSERT INTO|TRUNCATE|DROP TABLE|GRANT |(CREATE|ALTER) ROLE|BYPASSRLS|SECURITY DEFINER|DISABLE|NO FORCE/u);
      expect(new Set([...code(text).matchAll(/ALTER TABLE (\S+)/gu)].map((match) => match[1]))).toEqual(new Set(['public.pos_sales']));
    }
    expect([...code(read(name)).matchAll(/UPDATE (public\.\S+) AS \w+\s+SET (\w+) =/gu)].map((match) => [match[1], match[2]])).toEqual([['public.pos_sales', 'business_date']]);
  });

  it('trava a venda antes de preencher, e o preenchimento usa a mesma conta do gatilho', () => {
    const sql = code(read(name));
    expect(sql.indexOf('LOCK TABLE public.pos_sales')).toBeLessThan(sql.indexOf('ADD COLUMN business_date'));
    const day = (row: string) => sql.replace(/\s+/gu, ' ').includes(`(${row}.created_at AT TIME ZONE COALESCE((SELECT company.timezone FROM public.companies AS company WHERE company.tenant_id = ${row}.tenant_id AND company.id::text = ${row}.company_id), 'America/Sao_Paulo'))::date`);
    expect([day('sale'), day('NEW')]).toEqual([true, true]);
  });

  it('o down recusa fora de transação e quando há dia gravado num fuso anterior; tira tudo o que o up criou', () => {
    const down = read(`down/${name}`);
    for (const text of ['DZ23_F6_DIA_VENDA_DOWN_NOT_IN_TRANSACTION', 'DZ23_F6_DIA_VENDA_DOWN_HAS_ROWS', 'DROP TRIGGER trg_pos_sales_business_date', 'DROP INDEX public.idx_pos_sales_scope_business_date',
      'DROP COLUMN business_date', 'DROP FUNCTION dz23_private.pos_sales_business_date()']) expect(down).toContain(text);
  });
});
