import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FISCAL_CODE_PATTERNS, FISCAL_CODE_TYPES } from '../shared/src/fiscal-codes.js';

/*
 * F4 (tradutor, ONB-T10): migração 20261210001340_f4_ctribnac.sql (teste estático; o efeito no banco real é provado no
 * ciclo subir → descer → subir da evidência TRADUTOR-2/item3).
 *   1. fiscal_reference_codes e fiscal_reference_loads aceitam o tipo `ctribnac` (CHECK do tipo e da forma = FISCAL_CODE_*);
 *   2. catalog_items ganha `ctribnac` (6 dígitos ou nulo), o código de tributação nacional do serviço;
 *   3. down/ recusa enquanto houver dado de uso (tabela carregada, carga registrada ou serviço com o código).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001340_f4_ctribnac.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}
/** Os tipos até o cTribNac (a 20261210001382 e as seguintes acrescentam outros depois). */
const UNTIL_CTRIBNAC = FISCAL_CODE_TYPES.slice(0, FISCAL_CODE_TYPES.indexOf('ctribnac') + 1);
const quoted = (text: string): string[] => [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_CTRIBNAC_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE|INSERT INTO|DELETE FROM|UPDATE public|GRANT /u);
  });

  it('o CHECK do tipo das duas tabelas traz todos os tipos (com ctribnac no fim) e o da forma um padrão por tipo', () => {
    expect(UNTIL_CTRIBNAC.at(-1)).toBe('ctribnac');
    expect(quoted(block(sql, 'ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN (', '));'))).toEqual([...UNTIL_CTRIBNAC]);
    expect(quoted(block(sql, 'ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN (', '));'))).toEqual([...UNTIL_CTRIBNAC]);
    const code = block(sql, 'ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (', '\n  );');
    for (const type of UNTIL_CTRIBNAC) expect(code, type).toContain(`(code_type = '${type}' AND code ~ '${FISCAL_CODE_PATTERNS[type]}')`);
    expect((code.match(/code_type = '/gu) ?? []).length).toBe(UNTIL_CTRIBNAC.length);
    for (const constraint of ['fiscal_reference_codes_type_check', 'fiscal_reference_codes_code_check', 'fiscal_reference_loads_type_check']) {
      expect(sql).toContain(`DROP CONSTRAINT ${constraint}`);
    }
  });

  it('catalog_items ganha ctribnac (6 dígitos ou nulo) e a conferência final confere coluna e CHECK', () => {
    expect(sql).toContain('ALTER TABLE public.catalog_items\n    ADD COLUMN ctribnac text;');
    expect(sql).toContain("ADD CONSTRAINT catalog_items_ctribnac_check CHECK ((ctribnac IS NULL) OR (ctribnac ~ '^[0-9]{6}$'::text))");
    const check = block(sql, 'DO $f4_ctribnac_check$', '$f4_ctribnac_check$;');
    for (const code of ['DZ23_F4_CTRIBNAC_COLUMN_MISSING', 'DZ23_F4_CTRIBNAC_CHECK_MISSING']) expect(check).toContain(code);
  });
});

describe(`down/${name}`, () => {
  it('existe, exige migrador e roda à mão, numa transação', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_CTRIBNAC_MIGRATION_ROLE:%'");
    expect(down).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('RECUSA antes de qualquer mudança quando há dado de uso (sem chave para liberar)', () => {
    const guard = down.indexOf("RAISE EXCEPTION 'DZ23_F4_CTRIBNAC_DOWN_HAS_ROWS'");
    expect(guard).toBeGreaterThan(-1);
    for (const probe of [
      "EXISTS (SELECT 1 FROM public.fiscal_reference_codes WHERE code_type = 'ctribnac')",
      "EXISTS (SELECT 1 FROM public.fiscal_reference_loads WHERE code_type = 'ctribnac')",
      'EXISTS (SELECT 1 FROM public.catalog_items WHERE ctribnac IS NOT NULL)',
    ]) expect(down).toContain(probe);
    expect(down).not.toContain('allow_');
    expect(guard).toBeLessThan(down.indexOf('DROP COLUMN ctribnac'));
  });

  it('devolve os CHECK sem ctribnac e tira a coluna do catálogo', () => {
    const previous = UNTIL_CTRIBNAC.filter((type) => type !== 'ctribnac');
    expect(quoted(block(down, 'ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN (', '));'))).toEqual(previous);
    expect(quoted(block(down, 'ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN (', '));'))).toEqual(previous);
    const code = block(down, 'ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (', '\n  );');
    expect(code).not.toContain("'ctribnac'");
    expect((code.match(/code_type = '/gu) ?? []).length).toBe(previous.length);
    expect(down).toContain('DROP CONSTRAINT catalog_items_ctribnac_check');
  });
});
