import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DEFAULT_DRE_LAYOUT_NAME, DEFAULT_DRE_LINES } from '../api/src/finance/dre/default-layout.js';
import { DRE_GROUPS } from '../shared/src/finance.js';

/*
 * F3-B7: a migração 20261203000700 (texto). O comportamento no Postgres está em dre.integration.test.ts
 * (banco descartável dz23_f3_b7).
 *   - fin_dre_layouts e fin_dre_lines no bloco padrão da F3 (RLS forçado, políticas por empresa, FK
 *     composta da linha para o layout, privilégio mínimo; linhas trocadas por inteiro — sem UPDATE);
 *   - um padrão por empresa (índice parcial + conferência adiada) e o padrão não é apagado;
 *   - nova versão de dz23_private.f3_provision_finance_defaults: tudo da B1 MAIS o layout padrão, com a
 *     MESMA lista de default-layout.ts; ids por HKDF; chamada para toda empresa;
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação;
 *   - down/: volta a função da B1 e apaga as duas tabelas.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000700_f3_dre_gerencial.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const b1 = read(resolve(scripts, '20261203000200_f3_cadastros_financeiros.sql'));
const TABLES = ['fin_dre_layouts', 'fin_dre_lines'] as const;

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

/** Linhas `(posição, 'chave', 'Rótulo', 'tipo', ARRAY[...]::text[] | NULL::text[], '{json}'::jsonb | NULL::jsonb, bool)` da função. */
function layoutRows(text: string) {
  const rows = [...text.matchAll(/\((\d+), '([a-z0-9_]+)', '([^']+)', '(grupos|categorias|formula|titulo)', (ARRAY\[[^\]]*\]::text\[\]|NULL::text\[\]), ('[^']*'::jsonb|NULL::jsonb), (true|false)\)/gu)];
  return rows.map((row) => ({
    position: Number(row[1]),
    key: row[2]!,
    label: row[3]!,
    kind: row[4]!,
    dreGroups: row[5]!.startsWith('NULL') ? null : [...row[5]!.matchAll(/'([a-z_]+)'/gu)].map((match) => match[1]!),
    formula: row[6]!.startsWith('NULL') ? null : JSON.parse(row[6]!.slice(1, -'\'::jsonb'.length)),
    showPercent: row[7] === 'true',
  }));
}

describe(`F3-B7: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_MIGRATION_ROLE");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('cada tabela: colunas padrão, UNIQUE (tenant_id, company_id, id), RLS forçado e políticas por empresa', () => {
    for (const table of TABLES) {
      const create = block(sql, `CREATE TABLE public.${table} (`, '\n);');
      expect(create, table).toContain('id uuid DEFAULT gen_random_uuid() NOT NULL');
      expect(create, table).toContain('tenant_id text NOT NULL');
      expect(create, table).toContain('company_id text NOT NULL');
      expect(create, table).toContain('created_by text NOT NULL');
      expect(create, table).toContain('updated_at timestamp with time zone DEFAULT now() NOT NULL');
      expect(create, table).toContain(`CONSTRAINT ${table}_tenant_company_id_key UNIQUE (tenant_id, company_id, id)`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      for (const policy of ['app_select', 'app_insert', 'app_delete', 'migrator']) {
        expect(sql, `${table}_${policy}`).toContain(`CREATE POLICY ${table}_${policy} ON public.${table}`);
      }
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(sql, table).toContain(`GRANT SELECT, INSERT, DELETE ON TABLE public.${table} TO dz23_app;`);
    }
    // Políticas leem a empresa da transação.
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
  });

  it('layout: nome único por empresa, um só padrão (índice parcial), UPDATE só em nome, padrão e autor', () => {
    const create = block(sql, 'CREATE TABLE public.fin_dre_layouts (', '\n);');
    expect(create).toContain('is_default boolean DEFAULT false NOT NULL');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_dre_layouts_default_key ON public.fin_dre_layouts USING btree (tenant_id, company_id) WHERE is_default;');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_dre_layouts_name_key ON public.fin_dre_layouts USING btree (tenant_id, company_id, pg_catalog.lower(pg_catalog.btrim(name)));');
    expect(sql).toContain('GRANT UPDATE (name, is_default, updated_by) ON TABLE public.fin_dre_layouts TO dz23_app;');
    expect(sql).toContain('CREATE POLICY fin_dre_layouts_app_update ON public.fin_dre_layouts');
    expect(sql).not.toContain('CREATE POLICY fin_dre_lines_app_update');
    expect(sql).not.toMatch(/GRANT UPDATE[^;]*ON TABLE public\.fin_dre_lines/u);
    // O padrão não é apagado; ao fim da transação, a empresa com layout tem um padrão.
    expect(sql).toContain("HINT = 'DZ23_DRE_LAYOUT_DEFAULT_LOCKED'");
    expect(sql).toContain("HINT = 'DZ23_DRE_LAYOUT_DEFAULT_REQUIRED'");
    expect(sql).toMatch(/CREATE CONSTRAINT TRIGGER trg_fin_dre_layouts_default_check AFTER INSERT OR UPDATE ON public\.fin_dre_layouts DEFERRABLE INITIALLY DEFERRED/u);
  });

  it('linha: FK composta para o layout (apaga junto), chave e posição únicas no layout, forma por tipo', () => {
    const create = block(sql, 'CREATE TABLE public.fin_dre_lines (', '\n);');
    expect(create).toContain('CONSTRAINT fin_dre_lines_layout_fkey FOREIGN KEY (tenant_id, company_id, layout_id) REFERENCES public.fin_dre_layouts(tenant_id, company_id, id) ON DELETE CASCADE');
    expect(create).toContain('CONSTRAINT fin_dre_lines_layout_key_key UNIQUE (layout_id, key)');
    expect(create).toContain('CONSTRAINT fin_dre_lines_layout_position_key UNIQUE (layout_id, "position")');
    expect(create).toContain("key ~ '^[a-z0-9_]{1,40}$'::text");
    expect(create).toContain("kind = ANY (ARRAY['grupos'::text, 'categorias'::text, 'formula'::text, 'titulo'::text])");
    // R27: `tributos_cobrados` entra pela 20261228000300 (r27-tributos-cobrados-migration.test.ts compara a lista inteira).
    for (const group of DRE_GROUPS.filter((entry) => entry !== 'tributos_cobrados')) expect(create, group).toContain(`'${group}'::text`);
    expect(create).toContain('dre_groups text[]');
    expect(create).toContain('category_ids uuid[]');
    expect(create).toContain('formula jsonb');
    // Categorias da mesma empresa e fórmula bem formada (gatilho).
    expect(sql).toContain("HINT = 'DZ23_DRE_LAYOUT_CATEGORY_UNKNOWN'");
    expect(sql).toContain("HINT = 'DZ23_DRE_LAYOUT_FORMULA_INVALID'");
  });

  it('nova versão da função de padrões: o corpo da B1 inteiro MAIS o layout padrão; mesmo dono, search_path e EXECUTE', () => {
    const fn = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void', '$provision$;');
    const original = block(b1, 'CREATE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void', '$provision$;');
    // O que a B1 fazia continua igual (categorias, conta padrão, configurações).
    const b1Body = original.slice(original.indexOf('BEGIN'), original.lastIndexOf('END;'));
    const b1Steps = b1Body.slice(0, b1Body.lastIndexOf('ON CONFLICT DO NOTHING;') + 'ON CONFLICT DO NOTHING;'.length);
    expect(fn).toContain(b1Steps);
    expect(fn).toContain('SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).not.toContain('current_setting');
    expect(fn).toContain("dz23_private.deterministic_uuid('dz23:f3:dre-default-layout:v1', ARRAY[p_tenant_id, p_company_id])");
    expect(fn).toContain("dz23_private.deterministic_uuid('dz23:f3:dre-default-line:v1', ARRAY[p_tenant_id, p_company_id, line.key])");
    expect(fn).toContain(`'${DEFAULT_DRE_LAYOUT_NAME}'`);
    // As linhas só entram quando o layout acabou de nascer (não refaz o que a empresa mudou).
    expect(fn).toMatch(/RETURNING id INTO v_layout;\s+IF v_layout IS NOT NULL THEN/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.f3_provision_finance_defaults(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) TO dz23_app;');
    expect(sql).toMatch(/PERFORM dz23_private\.f3_provision_finance_defaults\(company\.tenant_id, company\.id::text\)\s+FROM public\.companies AS company;/u);
  });

  it('o layout padrão da função é IGUAL a default-layout.ts (ordem, chaves, rótulos, grupos, fórmulas e percentual)', () => {
    const fn = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults', '$provision$;');
    const rows = layoutRows(fn);
    expect(rows).toEqual(DEFAULT_DRE_LINES.map((line, position) => ({
      position, key: line.key, label: line.label, kind: line.kind, dreGroups: line.dreGroups, formula: line.formula, showPercent: line.showPercent,
    })));
  });

  it('bloco final confere RLS, políticas, privilégios, gatilhos, funções, padrão em toda empresa e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3b7_check$', '$f3b7_check$;');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'TRIGGER_MISSING', 'FUNCTION_UNSAFE', 'FUNCTION_PUBLIC', 'FUNCTION_PRIVILEGE',
      'DEFAULTS_MISSING', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`DZ23_F3_DRE_GERENCIAL_${code}`);
    }
    expect(check).toContain("n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('p.proowner IS DISTINCT FROM v_migrator');
  });

  it('down/: volta a função da B1 (sem o layout) e apaga gatilhos, tabelas e funções da B7', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_MIGRATION_ROLE");
    const restored = block(down, 'CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void', '$provision$;');
    const original = block(b1, 'CREATE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void', '$provision$;');
    expect(restored.slice(restored.indexOf(' RETURNS void'))).toBe(original.slice(original.indexOf(' RETURNS void')));
    expect(down).not.toContain('fin_dre_layouts (id');
    for (const statement of ['DROP TABLE public.fin_dre_lines;', 'DROP TABLE public.fin_dre_layouts;', 'DROP FUNCTION dz23_private.fin_dre_line_guard();',
      'DROP FUNCTION dz23_private.fin_dre_layout_guard();', 'DROP FUNCTION dz23_private.fin_dre_default_check();']) {
      expect(down, statement).toContain(statement);
    }
    expect(down.indexOf('DROP TABLE public.fin_dre_lines;')).toBeLessThan(down.indexOf('DROP TABLE public.fin_dre_layouts;'));
    expect(down.indexOf('CREATE OR REPLACE FUNCTION')).toBeLessThan(down.indexOf('DROP TABLE public.fin_dre_layouts;'));
  });
});
