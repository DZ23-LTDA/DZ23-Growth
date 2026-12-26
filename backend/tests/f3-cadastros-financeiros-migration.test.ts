import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DEFAULT_BANK_ACCOUNT, DEFAULT_CHART } from '../api/src/finance/setup/default-chart.js';
import { DRE_GROUPS } from '../shared/src/finance.js';

/*
 * F3-B1: a migração 20261203000200 (texto). O comportamento no Postgres está em
 * f3-cadastros-financeiros.integration.test.ts (banco descartável dz23_f3_b1).
 *   - fin_categories, fin_cost_centers, fin_bank_accounts e fin_settings no bloco padrão da F3
 *     (RLS forçado, políticas por empresa, FK compostas, privilégio mínimo sem DELETE/TRUNCATE);
 *   - categorias: nome único por (empresa, pai, nome), profundidade até 3, sem ciclo, pai do mesmo
 *     tipo; categoria de sistema travada; uma só conta padrão por empresa;
 *   - dz23_private.f3_provision_finance_defaults: plano padrão IGUAL ao de default-chart.ts, conta
 *     "Caixa da empresa" e configurações, idempotente (ids por HKDF), chamada para toda empresa;
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000200_f3_cadastros_financeiros.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const TABLES = ['fin_categories', 'fin_cost_centers', 'fin_bank_accounts', 'fin_settings'] as const;

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

/** Linhas `('chave', 'Nome', 'tipo', 'grupo', 'chave_sistema' | NULL, posição)` da lista da função. */
function chartRows(text: string): Array<{ key: string; name: string; kind: string; dreGroup: string; systemKey: string | null; position: number }> {
  const rows = [...text.matchAll(/\('([a-z0-9_]+)', '([^']+)', '(receita|despesa)', '([a-z_]+)', (NULL|'[a-z0-9_]+'), (\d+)\)/gu)];
  return rows.map((row) => ({
    key: row[1]!,
    name: row[2]!,
    kind: row[3]!,
    dreGroup: row[4]!,
    systemKey: row[5] === 'NULL' ? null : row[5]!.slice(1, -1),
    position: Number(row[6]),
  }));
}

describe(`F3-B1: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_MIGRATION_ROLE");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('cada tabela: colunas padrão, UNIQUE (tenant_id, company_id, id) para as FKs compostas, RLS forçado e políticas por empresa', () => {
    for (const table of TABLES) {
      const create = block(sql, `CREATE TABLE public.${table} (`, '\n);');
      expect(create, table).toContain('tenant_id text NOT NULL');
      expect(create, table).toContain('company_id text NOT NULL');
      expect(create, table).toContain('updated_at timestamp with time zone DEFAULT now() NOT NULL');
      if (table === 'fin_settings') {
        expect(create).toContain('CONSTRAINT fin_settings_pkey PRIMARY KEY (tenant_id, company_id)');
      } else {
        expect(create, table).toContain('id uuid DEFAULT gen_random_uuid() NOT NULL');
        expect(create, table).toContain('created_by text NOT NULL');
        expect(create, table).toContain(`CONSTRAINT ${table}_tenant_company_id_key UNIQUE (tenant_id, company_id, id)`);
        expect(create, table).toContain('legacy_source text');
      }
      expect(sql, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      for (const policy of ['app_select', 'app_insert', 'app_update', 'migrator']) {
        expect(sql, `${table}_${policy}`).toContain(`CREATE POLICY ${table}_${policy} ON public.${table}`);
      }
      expect(sql, table).not.toContain(`CREATE POLICY ${table}_app_delete`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(sql, table).toMatch(new RegExp(`GRANT SELECT, INSERT ON TABLE public\\.${table} TO dz23_app;`, 'u'));
      expect(sql, table).toMatch(new RegExp(`GRANT UPDATE \\([a-z_, ]+\\) ON TABLE public\\.${table} TO dz23_app;`, 'u'));
    }
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
    expect(sql).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
  });

  it('dinheiro em bigint centavos; CHECKs de tipo, grupo do DRE, banco, juros e multa', () => {
    const accounts = block(sql, 'CREATE TABLE public.fin_bank_accounts (', '\n);');
    expect(accounts).toContain('opening_balance_cents bigint DEFAULT 0 NOT NULL');
    expect(accounts).toContain('opening_date date NOT NULL');
    expect(accounts).toContain("kind = ANY (ARRAY['corrente'::text, 'poupanca'::text, 'caixa'::text, 'cartao_credito'::text, 'aplicacao'::text, 'pagamento'::text])");
    expect(accounts).toContain("bank_code ~ '^[0-9]{3}$'::text");
    expect(accounts).toContain('opening_balance_cents BETWEEN (-9007199254740991) AND 9007199254740991');
    expect(accounts).toContain('CHECK ((NOT is_default) OR active)');
    const categories = block(sql, 'CREATE TABLE public.fin_categories (', '\n);');
    expect(categories).toContain("kind = ANY (ARRAY['receita'::text, 'despesa'::text])");
    // R27: `tributos_cobrados` entra pela 20261228000300 (r27-tributos-cobrados-migration.test.ts compara a lista inteira).
    expect(categories).toContain(`dre_group = ANY (ARRAY[${DRE_GROUPS.filter((group) => group !== 'tributos_cobrados').map((group) => `'${group}'::text`).join(', ')}])`);
    expect(categories).toContain('CONSTRAINT fin_categories_parent_fkey FOREIGN KEY (tenant_id, company_id, parent_id) REFERENCES public.fin_categories(tenant_id, company_id, id)');
    expect(categories).toContain('search_text text');
    const settings = block(sql, 'CREATE TABLE public.fin_settings (', '\n);');
    expect(settings).toContain('default_fine_bp integer DEFAULT 200 NOT NULL');
    expect(settings).toContain('default_interest_monthly_bp integer DEFAULT 100 NOT NULL');
    expect(settings).toContain('CHECK (default_fine_bp BETWEEN 0 AND 1000)');
    expect(settings).toContain('CHECK (default_interest_monthly_bp BETWEEN 0 AND 1000)');
    for (const column of ['pos_cash_account_id', 'pos_card_account_id', 'charges_account_id', 'payment_batch_account_id']) {
      expect(settings, column).toContain(`FOREIGN KEY (tenant_id, company_id, ${column}) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id)`);
    }
    expect(sql).not.toMatch(/\b(real|double precision|float|numeric)\b/u);
  });

  it('únicos: categoria por (empresa, pai, nome), sistema por empresa, centro por nome, uma conta padrão por empresa', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX fin_categories_name_key ON public.fin_categories USING btree (tenant_id, company_id, parent_id, pg_catalog.lower(pg_catalog.btrim(name))) NULLS NOT DISTINCT;');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_categories_system_key_key ON public.fin_categories USING btree (tenant_id, company_id, system_key) WHERE (system_key IS NOT NULL);');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_cost_centers_name_key ON public.fin_cost_centers USING btree (tenant_id, company_id, pg_catalog.lower(pg_catalog.btrim(name)));');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_bank_accounts_default_key ON public.fin_bank_accounts USING btree (tenant_id, company_id) WHERE is_default;');
  });

  it('guarda das categorias: ciclo, profundidade, tipo do pai, sistema travado, chaves imutáveis, busca e updated_at', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.fin_category_guard()', '$guard$;');
    expect(guard).not.toContain('SECURITY DEFINER');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    for (const code of ['FINANCE_CATEGORY_CYCLE', 'FINANCE_CATEGORY_DEPTH', 'FINANCE_CATEGORY_KIND_MISMATCH', 'FINANCE_SYSTEM_CATEGORY_LOCKED', 'FINANCE_SETUP_KEY_IMMUTABLE']) {
      expect(guard, code).toContain(`'${code}'`);
      expect(guard, code).toContain(`HINT = 'DZ23_${code}'`);
    }
    expect(guard).toContain('pg_catalog.pg_advisory_xact_lock');
    expect(guard).toContain('NEW.search_text := dz23_private.search_normalize(NEW.name);');
    expect(guard).toContain('NEW.updated_at := pg_catalog.now();');
    expect(sql).toContain('CREATE TRIGGER trg_fin_categories_guard BEFORE INSERT OR UPDATE ON public.fin_categories FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_category_guard();');
    for (const table of ['fin_cost_centers', 'fin_bank_accounts', 'fin_settings']) {
      expect(sql, table).toContain(`CREATE TRIGGER trg_${table}_guard BEFORE UPDATE ON public.${table} FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_setup_row_guard();`);
    }
  });

  it('id por HKDF em SQL: dz23_private.deterministic_uuid (sha256 puro, IMMUTABLE, sem PUBLIC)', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.deterministic_uuid(p_info text, p_parts text[]) RETURNS uuid', '$hkdf$;');
    expect(fn).toContain('IMMUTABLE');
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn).toContain('dz23_private.f3_hmac_sha256(');
    const hmac = block(sql, 'CREATE FUNCTION dz23_private.f3_hmac_sha256(p_key bytea, p_message bytea) RETURNS bytea', '$hmac$;');
    expect(hmac).toContain('pg_catalog.sha256');
    expect(hmac).not.toContain('SECURITY DEFINER');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.deterministic_uuid(text, text[]) FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_hmac_sha256(bytea, bytea) FROM PUBLIC;');
  });

  it('plano padrão da função é IGUAL a default-chart.ts (22 categorias), com a conta Caixa e as configurações', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void', '$provision$;');
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\s+SET search_path TO 'pg_catalog'/u);
    expect(fn).not.toContain('current_setting');
    expect(fn).toContain("RAISE EXCEPTION 'FINANCE_DEFAULTS_SCOPE_MISMATCH'");
    expect(fn).toContain("'dz23:f3:finance-default-category:v1'");
    expect(fn).toContain("'dz23:f3:finance-default-account:v1'");
    expect(fn).toContain('ON CONFLICT DO NOTHING');
    expect(fn).toContain(`'${DEFAULT_BANK_ACCOUNT.name}'`);
    expect(fn).toContain("pg_catalog.timezone('America/Sao_Paulo', pg_catalog.now())");
    const rows = chartRows(fn);
    expect(DEFAULT_CHART).toHaveLength(22);
    expect(rows).toEqual(DEFAULT_CHART.map((entry) => ({
      key: entry.key, name: entry.name, kind: entry.kind, dreGroup: entry.dreGroup, systemKey: entry.systemKey, position: entry.position,
    })));
    expect(sql).toContain('ALTER FUNCTION dz23_private.f3_provision_finance_defaults(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) TO dz23_app;');
    // A migração roda a função para todas as empresas que já existem.
    expect(sql).toMatch(/PERFORM dz23_private\.f3_provision_finance_defaults\(company\.tenant_id, company\.id::text\)\s+FROM public\.companies AS company/u);
  });

  it('bloco final falha fechado: RLS, políticas, privilégios, gatilhos, função e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3b1_check$', '$f3b1_check$;');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'APP_ACCESS_MISSING', 'TRIGGER_MISSING', 'FUNCTION_UNSAFE',
      'FUNCTION_PRIVILEGE', 'FUNCTION_PUBLIC', 'DEFAULTS_MISSING', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`'DZ23_F3_CADASTROS_FINANCEIROS_${code}`);
    }
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
  });

  it('down: apaga funções e tabelas da B1 na ordem certa, sem tocar no resto', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    for (const statement of [
      'DROP FUNCTION dz23_private.f3_provision_finance_defaults(text, text);',
      'DROP TABLE public.fin_settings;',
      'DROP TABLE public.fin_bank_accounts;',
      'DROP TABLE public.fin_cost_centers;',
      'DROP TABLE public.fin_categories;',
      'DROP FUNCTION dz23_private.fin_category_guard();',
      'DROP FUNCTION dz23_private.fin_setup_row_guard();',
      'DROP FUNCTION dz23_private.deterministic_uuid(text, text[]);',
      'DROP FUNCTION dz23_private.f3_hmac_sha256(bytea, bytea);',
    ]) {
      expect(down, statement).toContain(statement);
    }
    expect(down.indexOf('DROP TABLE public.fin_settings;')).toBeLessThan(down.indexOf('DROP TABLE public.fin_bank_accounts;'));
  });
});
