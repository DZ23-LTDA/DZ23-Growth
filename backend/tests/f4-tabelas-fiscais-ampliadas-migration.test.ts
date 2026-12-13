import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FISCAL_CODE_PATTERNS, FISCAL_CODE_TYPES } from '../shared/src/fiscal-codes.js';

/*
 * F4-B1: migração 20261210000250_f4_tabelas_fiscais_ampliadas.sql (teste estático; o efeito no banco real
 * fica em f4-tabelas-fiscais-ampliadas.integration.test.ts, banco descartável dz23_f4_b1).
 *   1. fiscal_reference_codes ganha attributes (jsonb objeto, tamanho limitado) e parent_code; o CHECK do
 *      tipo e o da forma do código passam à lista nova (a mesma de FISCAL_CODE_TYPES/FISCAL_CODE_PATTERNS);
 *      índice (code_type, parent_code).
 *   2. fiscal_reference_loads: histórico só-inserção de cada carga (tabela global; o app só lê com escopo).
 *   3. down/ apaga os tipos novos, tira as colunas e devolve os CHECK da F2.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000250_f4_tabelas_fiscais_ampliadas.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const f2 = read(new URL('20261202000300_f2_tabelas_fiscais_referencia.sql', scriptsDir));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

const quoted = (text: string): string[] => [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);
/** Os 15 tipos que a B1 pôs (o cTribNac veio depois, na 20261210001340_f4_ctribnac.sql). */
/** Os tipos até o indOp (B1); ctribnac (0001340) e os seguintes vêm depois, em migrações próprias. */
const B1_TYPES = FISCAL_CODE_TYPES.slice(0, FISCAL_CODE_TYPES.indexOf('ind_op') + 1);

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|INSERT INTO|DELETE FROM|UPDATE public/u);
  });

  it('exige a tabela da F2 (não a recria) e não mexe em dado existente', () => {
    expect(sql).toContain("pg_catalog.to_regclass('public.fiscal_reference_codes') IS NULL");
    expect(sql).toContain('DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_BASE_MISSING');
    expect(sql).not.toContain('CREATE TABLE public.fiscal_reference_codes');
    expect(sql).toMatch(/ALTER TABLE public\.fiscal_reference_codes\s+ADD COLUMN attributes jsonb DEFAULT '\{\}'::jsonb NOT NULL/u);
    expect(sql).toMatch(/ADD COLUMN parent_code text;/u);
  });

  it('attributes: objeto JSON, com limite de tamanho no banco; parent_code: texto curto', () => {
    expect(sql).toContain("CONSTRAINT fiscal_reference_codes_attributes_check CHECK (pg_catalog.jsonb_typeof(attributes) = 'object' AND pg_catalog.octet_length(attributes::text) <= 8192)");
    expect(sql).toContain('CONSTRAINT fiscal_reference_codes_parent_code_check CHECK (parent_code IS NULL OR parent_code ~ \'^[0-9A-Z]{1,12}$\')');
    // Um parent_code só faz sentido com o tipo certo: o importador confere; o banco confere a forma.
    expect(sql).not.toMatch(/REFERENCES public\.fiscal_reference_codes/u);
  });

  it('o CHECK do tipo traz os 15 tipos da B1, na ordem de FISCAL_CODE_TYPES, e o da forma traz um padrão por tipo', () => {
    const types = block(sql, 'ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN (', '));');
    expect(quoted(types)).toEqual(B1_TYPES);
    const code = block(sql, 'ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (', '\n  );');
    for (const type of B1_TYPES) {
      expect(code, type).toContain(`(code_type = '${type}' AND code ~ '${FISCAL_CODE_PATTERNS[type]}')`);
    }
    expect((code.match(/code_type = '/gu) ?? []).length).toBe(B1_TYPES.length);
    // Os 4 padrões da F2 continuam idênticos.
    for (const legacy of f2.match(/\(code_type = '\w+' AND code ~ '[^']+'\)/gu) ?? []) expect(code).toContain(legacy);
    expect(sql).toContain('DROP CONSTRAINT fiscal_reference_codes_type_check');
    expect(sql).toContain('DROP CONSTRAINT fiscal_reference_codes_code_check');
  });

  it('índice (code_type, parent_code) para listar os filhos de um pai', () => {
    expect(sql).toContain('CREATE INDEX idx_fiscal_reference_codes_type_parent ON public.fiscal_reference_codes (code_type, parent_code);');
  });

  it('fiscal_reference_loads: tabela global só-inserção com tipo, fonte, versão, sha256, linhas, quando e quem', () => {
    const table = block(sql, 'CREATE TABLE public.fiscal_reference_loads (', '\n);');
    for (const column of [
      'load_id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,', 'code_type text NOT NULL,', 'source text NOT NULL,',
      'source_version text NOT NULL,', 'file_sha256 text NOT NULL,', 'row_count integer NOT NULL,',
      'inserted_rows integer NOT NULL,', 'updated_rows integer NOT NULL,', 'closed_rows integer NOT NULL,',
      'loaded_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,', 'loaded_by text DEFAULT SESSION_USER NOT NULL,',
    ]) expect(table).toContain(`\n    ${column}`);
    expect(table, 'sem inquilino: dado público').not.toMatch(/tenant_id|company_id/u);
    expect(table).toContain('CONSTRAINT fiscal_reference_loads_pkey PRIMARY KEY (load_id)');
    expect(quoted(block(table, 'CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN (', '))'))).toEqual(B1_TYPES);
    expect(table).toContain("file_sha256 ~ '^[0-9a-f]{64}$'");
    expect(table).toMatch(/row_count >= 1/u);
    expect(table).toMatch(/inserted_rows >= 0 AND updated_rows >= 0 AND closed_rows >= 0/u);
    expect(sql).toContain('CREATE INDEX idx_fiscal_reference_loads_type_loaded ON public.fiscal_reference_loads (code_type, loaded_at DESC);');
  });

  it('RLS ligado e forçado; app só LÊ e só com escopo de inquilino; migrador tem política própria', () => {
    expect(sql).toContain('ALTER TABLE public.fiscal_reference_loads ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.fiscal_reference_loads FORCE ROW LEVEL SECURITY;');
    const select = block(sql, 'CREATE POLICY fiscal_reference_loads_app_select ON public.fiscal_reference_loads', ';');
    expect(select).toContain('FOR SELECT TO dz23_app');
    expect(select).toContain("USING (COALESCE(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) <> ''::text)");
    expect(select).not.toMatch(/USING \(true\)/u);
    expect(sql).not.toMatch(/CREATE POLICY fiscal_reference_loads_app_(insert|update|delete)/u);
    expect(sql).toContain('CREATE POLICY fiscal_reference_loads_migrator ON public.fiscal_reference_loads TO dz23_migrator\n  USING (true) WITH CHECK (true);');
    expect(sql).toMatch(/Dado público sem inquilino/u);
  });

  it('privilégio mínimo: PUBLIC e papéis de execução sem nada; dz23_app só SELECT', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.fiscal_reference_loads FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.fiscal_reference_loads FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    const grants = [...sql.matchAll(/^GRANT (.+) ON TABLE (public\.\w+) TO (\w+);$/gmu)].map((m) => `${m[1]} ${m[2]} ${m[3]}`);
    expect(grants).toEqual(['SELECT public.fiscal_reference_loads dz23_app']);
    // A tabela de códigos mantém o privilégio da F2 (nenhum GRANT novo sobre ela).
    expect(sql).not.toMatch(/GRANT [^\n]* ON TABLE public\.fiscal_reference_codes/u);
  });

  it('só-inserção: UPDATE, DELETE e TRUNCATE recusados por gatilho, até do dono', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.fiscal_reference_loads_reject_mutation() RETURNS trigger', '$reject$;');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain("RAISE EXCEPTION 'DZ23_FISCAL_REFERENCE_LOADS_APPEND_ONLY' USING ERRCODE = '42501'");
    expect(fn).not.toMatch(/SECURITY DEFINER/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.fiscal_reference_loads_reject_mutation() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.fiscal_reference_loads_reject_mutation() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_fiscal_reference_loads_append_only BEFORE UPDATE OR DELETE ON public.fiscal_reference_loads FOR EACH ROW EXECUTE FUNCTION dz23_private.fiscal_reference_loads_reject_mutation();');
    expect(sql).toContain('CREATE TRIGGER trg_fiscal_reference_loads_no_truncate BEFORE TRUNCATE ON public.fiscal_reference_loads FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fiscal_reference_loads_reject_mutation();');
  });

  it('conferência final: colunas, CHECK, RLS, políticas, privilégios, gatilhos e dono/search_path da função', () => {
    const check = block(sql, 'DO $f4_tabelas_fiscais_check$', '$f4_tabelas_fiscais_check$;');
    for (const code of [
      'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_COLUMNS_MISSING', 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_CHECK_MISSING',
      'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_RLS_MISSING', 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_POLICY_MISSING',
      'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_PRIVILEGE', 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_APP_ACCESS_MISSING',
      'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_TRIGGER_MISSING', 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_FUNCTION',
    ]) expect(check, code).toContain(code);
    expect(check).toContain('proowner');
    expect(check).toContain('proconfig');
  });
});

describe(`down/${name}`, () => {
  it('existe, exige migrador e roda à mão, numa transação', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_MIGRATION_ROLE:%'");
    expect(down).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('recusa quando há dado que se perderia, salvo com a chave da transação, antes de qualquer mudança', () => {
    const guard = down.indexOf("RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_DOWN_HAS_ROWS'");
    expect(guard).toBeGreaterThan(-1);
    expect(down).toContain("pg_catalog.current_setting('dz23.allow_fiscal_reference_down_data_loss', true)");
    expect(down).toContain('EXISTS (SELECT 1 FROM public.fiscal_reference_loads)');
    expect(guard).toBeLessThan(down.indexOf('DROP TABLE public.fiscal_reference_loads;'));
  });

  it('apaga as linhas dos tipos novos antes de devolver os CHECK da F2, tira as colunas e a tabela de cargas', () => {
    const deleteAt = down.indexOf("DELETE FROM public.fiscal_reference_codes WHERE code_type NOT IN ('ncm', 'cest', 'nbs', 'cclasstrib');");
    expect(deleteAt).toBeGreaterThan(-1);
    const checkAt = down.indexOf('ADD CONSTRAINT fiscal_reference_codes_type_check');
    expect(checkAt).toBeGreaterThan(deleteAt);
    expect(down).toContain("ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib'))");
    for (const legacy of f2.match(/\(code_type = '\w+' AND code ~ '[^']+'\)/gu) ?? []) expect(down).toContain(legacy);
    expect(down).toContain('DROP INDEX public.idx_fiscal_reference_codes_type_parent;');
    expect(down).toContain('DROP COLUMN attributes');
    expect(down).toContain('DROP COLUMN parent_code');
    expect(down).toContain('DROP TABLE public.fiscal_reference_loads;');
    expect(down).toContain('DROP FUNCTION dz23_private.fiscal_reference_loads_reject_mutation();');
    expect(down).toContain('DROP CONSTRAINT fiscal_reference_codes_attributes_check');
    expect(down).toContain('DROP CONSTRAINT fiscal_reference_codes_parent_code_check');
  });
});
