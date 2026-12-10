import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FISCAL_LEGACY_CODE_TYPES } from '../shared/src/fiscal-codes.js';

/*
 * F2-A5: migração 20261202000300_f2_tabelas_fiscais_referencia.sql (tabela global de referência
 * NCM/CEST/NBS/cClassTrib). Teste estático; o efeito no banco real (app só lê, não grava, sem escopo
 * não lê, importação idempotente) fica em fiscal-reference.integration.test.ts, banco dz23_f2_a5.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202000300_f2_tabelas_fiscais_referencia.sql';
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

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_TABELAS_FISCAIS_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|INSERT INTO/u);
  });

  it('tabela global fiscal_reference_codes: chave (tipo, código, início), 4 tipos e formato por tipo', () => {
    const table = block(sql, 'CREATE TABLE public.fiscal_reference_codes (', '\n);');
    for (const column of [
      'code_type text NOT NULL,', 'code text NOT NULL,', 'description text NOT NULL,', 'valid_from date NOT NULL,',
      'valid_to date,', 'source text NOT NULL,', 'source_version text NOT NULL,',
    ]) expect(table).toContain(`\n    ${column}`);
    expect(table, 'sem inquilino: dado público').not.toMatch(/tenant_id|company_id/u);
    expect(table).toContain('CONSTRAINT fiscal_reference_codes_pkey PRIMARY KEY (code_type, code, valid_from)');
    const types = table.match(/CONSTRAINT fiscal_reference_codes_type_check CHECK \(code_type IN \(([^)]*)\)\)/u);
    expect(types?.[1]?.split(',').map((type) => type.trim().replace(/'/gu, ''))).toEqual([...FISCAL_LEGACY_CODE_TYPES]);
    expect(table).toContain("(code_type = 'ncm' AND code ~ '^[0-9]{8}$')");
    expect(table).toContain("(code_type = 'cest' AND code ~ '^[0-9]{7}$')");
    expect(table).toContain("(code_type = 'nbs' AND code ~ '^[0-9]{9}$')");
    expect(table).toContain("(code_type = 'cclasstrib' AND code ~ '^[0-9]{6}$')");
    expect(table).toContain('CONSTRAINT fiscal_reference_codes_validity_check CHECK (valid_to IS NULL OR valid_to >= valid_from)');
    expect(table).toContain('char_length(description) BETWEEN 1 AND 1000');
  });

  it('RLS ligado e forçado; app só LÊ e só com escopo de inquilino; migrador tem política própria', () => {
    expect(sql).toContain('ALTER TABLE public.fiscal_reference_codes ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.fiscal_reference_codes FORCE ROW LEVEL SECURITY;');
    const select = block(sql, 'CREATE POLICY fiscal_reference_codes_app_select ON public.fiscal_reference_codes', ';');
    expect(select).toContain('FOR SELECT TO dz23_app');
    expect(select).toContain("USING (COALESCE(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) <> ''::text)");
    // Nenhuma política do app libera tudo (o rls-coverage reprova USING (true) para papel de execução).
    expect(select).not.toMatch(/USING \(true\)/u);
    expect(sql).not.toMatch(/CREATE POLICY fiscal_reference_codes_app_(insert|update|delete)/u);
    expect(sql).toContain('CREATE POLICY fiscal_reference_codes_migrator ON public.fiscal_reference_codes TO dz23_migrator\n  USING (true) WITH CHECK (true);');
    // A política é justificada no SQL (dado público, sem inquilino).
    expect(sql).toMatch(/Dado público sem inquilino/u);
  });

  it('privilégio mínimo: PUBLIC e papéis de execução sem nada; dz23_app só SELECT', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.fiscal_reference_codes FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.fiscal_reference_codes FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    const grants = [...sql.matchAll(/^GRANT (.+) ON TABLE public\.fiscal_reference_codes TO (\w+);$/gmu)].map((m) => `${m[1]} ${m[2]}`);
    expect(grants).toEqual(['SELECT dz23_app']);
  });

  it('search_text pela normalização da busca (F1-G1), mantido por gatilho, com índice trigram', () => {
    expect(sql).toContain("pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL");
    const fn = block(sql, 'CREATE FUNCTION dz23_private.fiscal_reference_codes_search_text() RETURNS trigger', '$search$;');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn).toContain("dz23_private.search_normalize(NEW.code || ' ' || NEW.description)");
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.fiscal_reference_codes_search_text() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_fiscal_reference_codes_search_text BEFORE INSERT OR UPDATE ON public.fiscal_reference_codes FOR EACH ROW EXECUTE FUNCTION dz23_private.fiscal_reference_codes_search_text();');
    expect(sql).toContain('CREATE INDEX idx_fiscal_reference_codes_search_text ON public.fiscal_reference_codes USING gin (search_text public.gin_trgm_ops);');
  });

  it('checagem final falha fechada sem RLS, com política a mais/a menos, privilégio sobrando ou sem gatilho', () => {
    const check = block(sql, 'DO $f2_tabelas_fiscais_check$', '$f2_tabelas_fiscais_check$;');
    for (const code of [
      'DZ23_F2_TABELAS_FISCAIS_RLS_MISSING', 'DZ23_F2_TABELAS_FISCAIS_POLICY_MISSING', 'DZ23_F2_TABELAS_FISCAIS_PRIVILEGE:%',
      'DZ23_F2_TABELAS_FISCAIS_APP_ACCESS_MISSING', 'DZ23_F2_TABELAS_FISCAIS_TRIGGER_MISSING',
    ]) expect(check).toContain(code);
    expect(check).toContain("'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'");
  });

  it('down/ existe, como migrador, e remove tabela e função (dado público, recarregável do manifesto)', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DROP TABLE public.fiscal_reference_codes;');
    expect(down).toContain('DROP FUNCTION dz23_private.fiscal_reference_codes_search_text();');
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
