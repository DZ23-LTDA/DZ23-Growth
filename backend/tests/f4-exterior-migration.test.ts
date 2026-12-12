import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FISCAL_CODE_PATTERNS, FISCAL_CODE_TYPES } from '../shared/src/fiscal-codes.js';

/*
 * F4 (tradutor, ONB-T16): migração 20261210001383_f4_destinatario_exterior.sql (teste estático; o efeito no banco real está
 * em f4-exterior.integration.test.ts e no ciclo subir → descer → subir da evidência PEND-SRV/item8).
 *   1. fiscal_reference_codes e fiscal_reference_loads aceitam o tipo `pais_bacen` (4 dígitos), depois do `cenq` (0001382);
 *   2. party_addresses.country_bacen (código BACEN escolhido no cadastro; 4 dígitos ou nulo);
 *   3. parties.foreign_tax_id (NIF, 1 a 40) e parties.foreign_tax_id_absence_reason (cNaoNIF 0, 1 ou 2), nunca os dois;
 *   4. a anonimização (LGPD) não precisa de mudança de banco: o código limpa as colunas novas;
 *   5. down/ recusa com dado (tabela carregada, carga registrada, pessoa ou endereço com os campos novos).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001383_f4_destinatario_exterior.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const UNTIL_PAIS = FISCAL_CODE_TYPES.slice(0, FISCAL_CODE_TYPES.indexOf('pais_bacen') + 1);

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
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_EXTERIOR_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE|INSERT INTO|DELETE FROM|UPDATE public|GRANT /u);
  });

  it('pais_bacen vem logo depois de cenq e o CHECK das duas tabelas traz os tipos até ele', () => {
    expect(UNTIL_PAIS.slice(-2)).toEqual(['cenq', 'pais_bacen']);
    expect(FISCAL_CODE_PATTERNS.pais_bacen).toBe('^[0-9]{4}$');
    expect(quoted(block(sql, 'ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN (', '));'))).toEqual([...UNTIL_PAIS]);
    expect(quoted(block(sql, 'ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN (', '));'))).toEqual([...UNTIL_PAIS]);
    const code = block(sql, 'ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (', '\n  );');
    for (const type of UNTIL_PAIS) expect(code, type).toContain(`(code_type = '${type}' AND code ~ '${FISCAL_CODE_PATTERNS[type]}')`);
  });

  it('colunas novas no cadastro de pessoas, com CHECK de forma e exclusão mútua do NIF e do motivo', () => {
    expect(sql).toContain('ALTER TABLE public.party_addresses\n    ADD COLUMN country_bacen text;');
    expect(sql).toContain("ADD CONSTRAINT party_addresses_country_bacen_check CHECK ((country_bacen IS NULL) OR (country_bacen ~ '^[0-9]{4}$'::text))");
    expect(sql).toContain('ADD COLUMN foreign_tax_id text,');
    expect(sql).toContain('ADD COLUMN foreign_tax_id_absence_reason text;');
    expect(sql).toContain("CHECK ((foreign_tax_id_absence_reason IS NULL) OR (foreign_tax_id_absence_reason = ANY (ARRAY['0'::text, '1'::text, '2'::text])))");
    expect(sql).toContain('CHECK ((foreign_tax_id IS NULL) OR (foreign_tax_id_absence_reason IS NULL))');
    expect(sql).toContain("CHECK ((foreign_tax_id IS NULL) OR (foreign_tax_id ~ '^[0-9A-Za-z.:/ -]{1,40}$'::text))");
  });
});

describe(`down/${name}`, () => {
  it('recusa com dado antes de mudar qualquer coisa e devolve os CHECK até o cenq', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_EXTERIOR_MIGRATION_ROLE:%'");
    const guard = down.indexOf("RAISE EXCEPTION 'DZ23_F4_EXTERIOR_DOWN_HAS_ROWS'");
    expect(guard).toBeGreaterThan(-1);
    for (const probe of [
      "EXISTS (SELECT 1 FROM public.fiscal_reference_codes WHERE code_type = 'pais_bacen')",
      "EXISTS (SELECT 1 FROM public.fiscal_reference_loads WHERE code_type = 'pais_bacen')",
      'EXISTS (SELECT 1 FROM public.party_addresses WHERE country_bacen IS NOT NULL)',
      'EXISTS (SELECT 1 FROM public.parties WHERE foreign_tax_id IS NOT NULL OR foreign_tax_id_absence_reason IS NOT NULL)',
    ]) expect(down).toContain(probe);
    expect(guard).toBeLessThan(down.indexOf('DROP COLUMN country_bacen'));
    const previous = UNTIL_PAIS.slice(0, -1);
    expect(previous.at(-1)).toBe('cenq');
    expect(quoted(block(down, 'ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN (', '));'))).toEqual(previous);
    expect(quoted(block(down, 'ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN (', '));'))).toEqual(previous);
    expect(block(down, 'ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (', '\n  );')).not.toContain("'pais_bacen'");
  });
});
