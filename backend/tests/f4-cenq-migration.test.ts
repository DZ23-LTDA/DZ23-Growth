import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FISCAL_CODE_PATTERNS, FISCAL_CODE_TYPES } from '../shared/src/fiscal-codes.js';

/*
 * F4 (tradutor, ONB-T13): migração 20261210001382_f4_ipi_cenq.sql (teste estático; o efeito no banco real está em
 * f4-cenq.integration.test.ts e no ciclo subir → descer → subir da evidência PEND-SRV/item7).
 *   1. fiscal_reference_codes e fiscal_reference_loads aceitam o tipo `cenq` (3 dígitos);
 *   2. a função do CHECK dos tributos da regra de operação aceita o IPI com {cst, useTipi} (versões antigas) ou
 *      {cst, useTipi, cEnq} (cEnq nulo ou 3 dígitos);
 *   3. down/ recusa com dado de uso (tabela carregada, carga registrada ou regra com cEnq).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001382_f4_ipi_cenq.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
/** Tipos até o cEnq (a 20261210001383 acrescenta outros depois). */
const UNTIL_CENQ = FISCAL_CODE_TYPES.slice(0, FISCAL_CODE_TYPES.indexOf('cenq') + 1);

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}
const quoted = (text: string): string[] => [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_IPI_CENQ_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE|INSERT INTO|DELETE FROM|UPDATE public/u);
  });

  it('cenq vem logo depois de ctribnac e o CHECK das duas tabelas traz os tipos até ele, com um padrão por tipo', () => {
    expect(UNTIL_CENQ.at(-2)).toBe('ctribnac');
    expect(FISCAL_CODE_PATTERNS.cenq).toBe('^[0-9]{3}$');
    expect(quoted(block(sql, 'ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN (', '));'))).toEqual([...UNTIL_CENQ]);
    expect(quoted(block(sql, 'ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN (', '));'))).toEqual([...UNTIL_CENQ]);
    const code = block(sql, 'ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (', '\n  );');
    for (const type of UNTIL_CENQ) expect(code, type).toContain(`(code_type = '${type}' AND code ~ '${FISCAL_CODE_PATTERNS[type]}')`);
    expect((code.match(/code_type = '/gu) ?? []).length).toBe(UNTIL_CENQ.length);
  });

  it('a função do CHECK da regra de operação aceita o IPI com ou sem cEnq (nulo ou 3 dígitos), com o mesmo dono e EXECUTE', () => {
    const fn = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(p_taxes jsonb)', '$taxes$;');
    expect(fn).toContain('"ipi": ["cst", "useTipi"]');
    expect(fn).toContain("p_taxes #> '{ipi,cEnq}'");
    expect(fn).toContain("'^[0-9]{3}$'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb) OWNER TO dz23_migrator;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb) TO dz23_app;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb) FROM PUBLIC;');
  });
});

describe(`down/${name}`, () => {
  it('existe, exige migrador, recusa com dado de uso antes de mudar qualquer coisa e devolve os CHECK sem cenq', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_IPI_CENQ_MIGRATION_ROLE:%'");
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    const guard = down.indexOf("RAISE EXCEPTION 'DZ23_F4_IPI_CENQ_DOWN_HAS_ROWS'");
    expect(guard).toBeGreaterThan(-1);
    for (const probe of [
      "EXISTS (SELECT 1 FROM public.fiscal_reference_codes WHERE code_type = 'cenq')",
      "EXISTS (SELECT 1 FROM public.fiscal_reference_loads WHERE code_type = 'cenq')",
      "EXISTS (SELECT 1 FROM public.fiscal_operation_rules WHERE taxes -> 'ipi' ? 'cEnq')",
    ]) expect(down).toContain(probe);
    expect(guard).toBeLessThan(down.indexOf('DROP CONSTRAINT fiscal_reference_codes_type_check'));
    const previous = UNTIL_CENQ.slice(0, -1);
    expect(quoted(block(down, 'ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN (', '));'))).toEqual(previous);
    expect(quoted(block(down, 'ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN (', '));'))).toEqual(previous);
    expect(block(down, 'ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (', '\n  );')).not.toContain("'cenq'");
    const fn = block(down, 'CREATE OR REPLACE FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(p_taxes jsonb)', '$taxes$;');
    expect(fn).not.toContain('cEnq');
  });
});
