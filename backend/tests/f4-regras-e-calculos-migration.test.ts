import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { TAX_KINDS, TAX_REGIMES, TAX_RULE_MATCH_KEYS } from '../api/src/fiscal/tax-rules/index.js';
import { MONEY_ROUNDING_RULE_VERSION } from '../shared/src/rounding.js';
import { UFS } from '../shared/src/state-registration.js';

/*
 * F4-C1: migração 20261210000400_f4_regras_e_calculos.sql (teste estático; o efeito no banco fica em
 * f4-regras-e-calculos.integration.test.ts, banco descartável dz23_f4_c1).
 *   1. fiscal_tax_rules (catálogo sem inquilino, só o migrador escreve) e fiscal_company_tax_rules (RLS por empresa):
 *      vigência × conhecimento, fonte obrigatória (oficial exige ato, URL e SHA-256), ppm integer com faixa, EXCLUDE
 *      com btree_gist NÃO adiável (correção fecha antes de inserir), gatilho de imutabilidade e de cadeia de versões.
 *   2. fiscal_tax_calculations: só-inserção, RLS, total = soma dos itens no gatilho.
 *   3. Domínios do banco iguais aos do TS (impostos, regimes, chaves do match, UFs, regra de arredondamento).
 *   4. down/ recusa apagar prova e desfaz tudo.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000400_f4_regras_e_calculos.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

const quoted = (text: string) => [...text.matchAll(/'([^']+)'/gu)].map((match) => match[1]);

describe('F4-C1: migração das regras e dos cálculos (estático)', () => {
  it('existe com o down/, ordena depois da B1 e confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000250_f4_tabelas_fiscais_ampliadas.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_MIGRATION_ROLE:%'");
    expect(code).toContain("pg_catalog.to_regclass('public.company_establishments') IS NULL");
    expect(code).toContain("extname = 'btree_gist'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('as duas tabelas de regras: vigência × conhecimento, fonte e ppm com faixa', () => {
    for (const [table, prefix] of [['public.fiscal_tax_rules', 'fiscal_tax_rules'], ['public.fiscal_company_tax_rules', 'fiscal_company_tax_rules']] as const) {
      const body = block(code, `CREATE TABLE ${table} (`, '\n);');
      for (const column of ['version integer NOT NULL', 'tax_kind text NOT NULL', 'match jsonb', 'rate_ppm integer', 'base_reduction_ppm integer DEFAULT 0 NOT NULL',
        'mva_ppm integer', 'valid_from date NOT NULL', 'valid_to date', 'recorded_at timestamp with time zone DEFAULT now() NOT NULL',
        'superseded_at timestamp with time zone', 'source_status text NOT NULL', 'source_act text NOT NULL', 'source_url text', 'source_article text',
        'source_published_on date', 'source_captured_on date NOT NULL', 'source_document_sha256 text', 'validated_by text', 'scenarios text[]',
        'created_by text NOT NULL', 'match_key text GENERATED ALWAYS AS (match::text) STORED']) {
        expect(body, `${table}: ${column}`).toContain(column);
      }
      expect(body).toContain(`${prefix}_rate_ppm_check CHECK ((rate_ppm IS NULL) OR (rate_ppm BETWEEN 0 AND 1000000))`);
      expect(body).toContain(`${prefix}_base_reduction_ppm_check CHECK (base_reduction_ppm BETWEEN 0 AND 1000000)`);
      expect(body).toContain(`${prefix}_mva_ppm_check CHECK ((mva_ppm IS NULL) OR (mva_ppm BETWEEN 0 AND 10000000))`);
      expect(body).toContain(`${prefix}_validity_check CHECK ((valid_to IS NULL) OR (valid_to > valid_from))`);
      // oficial exige ato, URL e SHA-256 do documento.
      const oficial = block(body, `${prefix}_oficial_check CHECK`, '),\n');
      expect(oficial).toContain('source_url IS NOT NULL');
      expect(oficial).toContain('source_document_sha256 IS NOT NULL');
      expect(oficial).toContain('pg_catalog.btrim(source_act)');
      expect(body).toContain(`${prefix}_pending_check CHECK ((source_status <> 'pendente_fonte'::text) OR (rate_ppm IS NULL AND mva_ppm IS NULL))`);
      expect(body).toContain(`${prefix}_match_check CHECK (dz23_private.f4_tax_rule_match_is_valid(match))`);
      // Impostos do banco = TAX_KINDS do TS.
      const kinds = /_tax_kind_check CHECK \(tax_kind = ANY \(ARRAY\[([^\]]+)\]/u.exec(body)?.[1] ?? '';
      expect(quoted(kinds)).toEqual([...TAX_KINDS]);
      // Exclusão com btree_gist, NÃO adiável: empate com vigência e conhecimento sobrepostos.
      const exclusionStart = body.indexOf(`CONSTRAINT ${prefix}_no_overlap EXCLUDE USING gist (`);
      expect(exclusionStart, `${prefix}_no_overlap`).toBeGreaterThan(-1);
      const exclusion = body.slice(exclusionStart);
      expect(exclusion).toContain('scope_key WITH =, tax_kind WITH =, match_key WITH =');
      expect(exclusion).toContain("pg_catalog.daterange(valid_from, valid_to, '[)'::text) WITH &&");
      expect(exclusion).toContain("pg_catalog.tstzrange(recorded_at, superseded_at, '[)'::text) WITH &&");
      expect(exclusion).not.toMatch(/DEFERRABLE/u);
    }
    const catalog = block(code, 'CREATE TABLE public.fiscal_tax_rules (', '\n);');
    expect(catalog).toContain("fiscal_tax_rules_source_status_check CHECK (source_status = ANY (ARRAY['oficial'::text, 'pendente_fonte'::text]))");
    expect(catalog).toContain('source_document_file IS NOT NULL');
    expect(catalog).not.toContain('tenant_id');
    const ufs = /scope_uf = ANY \(ARRAY\[([^\]]+)\]/u.exec(catalog)?.[1] ?? '';
    expect(quoted(ufs)).toEqual([...UFS]);
    const company = block(code, 'CREATE TABLE public.fiscal_company_tax_rules (', '\n);');
    expect(company).toContain("ARRAY['oficial'::text, 'configurada_empresa'::text, 'pendente_fonte'::text]");
    expect(company).toContain("fiscal_company_tax_rules_configured_check CHECK ((source_status <> 'configurada_empresa'::text)");
    expect(company).toContain('FOREIGN KEY (tenant_id, company_id, establishment_id)\n      REFERENCES public.company_establishments (tenant_id, company_id, id)');
    expect(company).toContain('tenant_id WITH =, company_id WITH =, scope_key WITH =');
  });

  it('critérios (match) no banco: mesmas chaves, regimes e UFs do TS', () => {
    const fn = block(code, 'CREATE FUNCTION dz23_private.f4_tax_rule_match_is_valid(p_match jsonb) RETURNS boolean', '$match$;');
    expect(fn).toContain('IMMUTABLE');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    const keys = [...fn.matchAll(/WHEN '([A-Za-z0-9]+)' THEN/gu)].map((match) => match[1]);
    expect(keys).toEqual([...TAX_RULE_MATCH_KEYS]);
    expect(fn).toContain('ELSE false');
    const regimes = /'regime' THEN[^\n]*\n\s*AND \(e\.value #>> '\{\}'\) = ANY \(ARRAY\[([^\]]+)\]/u.exec(fn)?.[1] ?? '';
    expect(quoted(regimes)).toEqual([...TAX_REGIMES]);
    const ufs = /'ufOrigin' THEN[^\n]*\n\s*AND \(e\.value #>> '\{\}'\) = ANY \(ARRAY\[([^\]]+)\]/u.exec(fn)?.[1] ?? '';
    expect(quoted(ufs)).toEqual([...UFS, 'EX']);
    expect(code).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f4_tax_rule_match_is_valid(jsonb) TO dz23_app;');
  });

  it('gatilho das regras: instante do banco, cadeia de versões (fecha antes de inserir), conteúdo imutável, sem DELETE', () => {
    const fn = block(code, 'CREATE FUNCTION dz23_private.f4_tax_rule_guard() RETURNS trigger', '$guard$;');
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn).toContain('NEW.recorded_at := pg_catalog.now();');
    expect(fn).toContain('NEW.superseded_at := NULL;');
    expect(fn).toContain('NEW.superseded_at := pg_catalog.now();');
    expect(fn).toContain('v_previous.superseded_at IS DISTINCT FROM pg_catalog.now()');
    expect(fn).toContain('v_previous.version <> NEW.version - 1');
    expect(fn).toContain("IF TG_OP = 'DELETE' THEN");
    expect(fn).toContain('OLD.superseded_at IS NOT NULL OR NEW.superseded_at IS NULL');
    expect(fn).toContain("(pg_catalog.to_jsonb(NEW) - v_ignored) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_ignored)");
    for (const trigger of [
      'CREATE TRIGGER trg_fiscal_tax_rules_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_tax_rules',
      'CREATE TRIGGER trg_fiscal_tax_rules_no_truncate BEFORE TRUNCATE ON public.fiscal_tax_rules',
      'CREATE TRIGGER trg_fiscal_company_tax_rules_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_company_tax_rules',
      'CREATE TRIGGER trg_fiscal_company_tax_rules_no_truncate BEFORE TRUNCATE ON public.fiscal_company_tax_rules',
    ]) {
      expect(code, trigger).toContain(trigger);
    }
  });

  it('snapshot só-inserção com hash do insumo, versão do motor e total = soma dos itens', () => {
    const table = block(code, 'CREATE TABLE public.fiscal_tax_calculations (', '\n);');
    for (const column of ['id uuid NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL', 'establishment_id uuid NOT NULL',
      'input_sha256 text NOT NULL', 'fact_date date NOT NULL', 'known_at timestamp with time zone NOT NULL', 'engine_version text NOT NULL',
      'rounding_rule text NOT NULL', 'rules jsonb NOT NULL', 'result jsonb NOT NULL', 'total_cents bigint NOT NULL', 'created_by text NOT NULL']) {
      expect(table, column).toContain(column);
    }
    expect(table).not.toContain('updated_at');
    expect(table).toContain(`rounding_rule = '${MONEY_ROUNDING_RULE_VERSION}'::text`);
    expect(table).toContain("engine_version ~ '^fiscal-engine:v[1-9][0-9]{0,3}$'::text");
    expect(table).toContain('total_cents BETWEEN 0 AND 9007199254740991');
    const fn = block(code, 'CREATE FUNCTION dz23_private.f4_tax_calculation_check() RETURNS trigger', '$calc$;');
    expect(fn).toContain("'TAX_CALCULATION_TOTAL_MISMATCH'");
    expect(fn).toContain('v_sum <> NEW.total_cents');
    expect(fn).toContain("pg_catalog.date_trunc('milliseconds', NEW.known_at)");
    expect(code).toContain('CREATE TRIGGER trg_fiscal_tax_calculations_check BEFORE INSERT ON public.fiscal_tax_calculations');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_tax_calculations_append_only BEFORE UPDATE OR DELETE ON public.fiscal_tax_calculations');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_tax_calculations_no_truncate BEFORE TRUNCATE ON public.fiscal_tax_calculations');
  });

  it('RLS ENABLE + FORCE, catálogo só leitura para o app, empresa só fecha versão, cálculo só insere', () => {
    for (const table of ['public.fiscal_tax_rules', 'public.fiscal_company_tax_rules', 'public.fiscal_tax_calculations']) {
      expect(code, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code, table).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
    }
    expect(code).toContain("USING (COALESCE(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) <> ''::text)");
    expect(code).toContain("(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))");
    expect(code).toContain('GRANT SELECT ON TABLE public.fiscal_tax_rules TO dz23_app;');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_company_tax_rules TO dz23_app;');
    expect(code).toContain('GRANT UPDATE (superseded_at, superseded_by) ON TABLE public.fiscal_company_tax_rules TO dz23_app;');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_tax_calculations TO dz23_app;');
    expect(code).not.toMatch(/GRANT[^;]*(DELETE|TRUNCATE)[^;]*fiscal_(company_)?tax_/u);
    expect(code).not.toMatch(/GRANT (INSERT|UPDATE)[^;]*ON TABLE public\.fiscal_tax_rules TO dz23_app/u);
  });

  it('bloco final confere RLS, políticas, privilégios, gatilhos, exclusões, funções e o dono de toda SECURITY DEFINER', () => {
    const check = block(code, 'DO $f4c1_check$', '$f4c1_check$;');
    for (const marker of ['DZ23_F4_REGRAS_E_CALCULOS_RLS_MISSING', 'DZ23_F4_REGRAS_E_CALCULOS_POLICY_MISSING', 'DZ23_F4_REGRAS_E_CALCULOS_PRIVILEGE',
      'DZ23_F4_REGRAS_E_CALCULOS_TRIGGER_MISSING', 'DZ23_F4_REGRAS_E_CALCULOS_EXCLUSION_MISSING', 'DZ23_F4_REGRAS_E_CALCULOS_FUNCTION_UNSAFE',
      'DZ23_F4_REGRAS_E_CALCULOS_SECURITY_DEFINER_OWNER']) {
      expect(check, marker).toContain(marker);
    }
    expect(check).toContain('NOT c.condeferrable');
    expect(check).toContain("n.nspname IN ('public', 'dz23_private', 'dz23_api')");
  });

  it('down/ recusa apagar regra da empresa ou cálculo e desfaz tabelas e funções', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_MIGRATION_ROLE:%'");
    const guard = down.indexOf("RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_DOWN_HAS_ROWS:%'");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(down.indexOf('DROP TABLE public.fiscal_tax_calculations;'));
    for (const statement of ['DROP TABLE public.fiscal_tax_calculations;', 'DROP TABLE public.fiscal_company_tax_rules;', 'DROP TABLE public.fiscal_tax_rules;',
      'DROP FUNCTION dz23_private.f4_tax_calculation_check();', 'DROP FUNCTION dz23_private.f4_fiscal_reject_mutation();',
      'DROP FUNCTION dz23_private.f4_tax_rule_guard();', 'DROP FUNCTION dz23_private.f4_tax_rule_match_is_valid(jsonb);']) {
      expect(down, statement).toContain(statement);
    }
  });
});
