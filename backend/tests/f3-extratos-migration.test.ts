import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-D1: a migração 20261203000400 (texto). O comportamento no Postgres está em
 * statements.integration.test.ts (banco descartável dz23_f3_d1).
 *   - fin_statement_imports e fin_bank_transactions no bloco padrão da F3 (RLS forçado, políticas por
 *     empresa, FK compostas, privilégio mínimo sem DELETE/TRUNCATE);
 *   - sem duplicar: UNIQUE do arquivo por conta e da chave de repetição por conta;
 *   - lançamento: valor em centavos diferente de zero, origem obrigatória, nasce pendente e no
 *     UPDATE só muda a situação (gatilho que vale até para o dono);
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000400_f3_extratos.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const TABLES = ['fin_statement_imports', 'fin_bank_transactions'] as const;

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

describe(`F3-D1: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_EXTRATOS_MIGRATION_ROLE");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_EXTRATOS_DEPENDENCY_MISSING");
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_bank_accounts') IS NULL");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE|LANGUAGE \w+ SECURITY DEFINER/u);
  });

  it('cada tabela: colunas padrão, UNIQUE (tenant_id, company_id, id), FK composta da conta, RLS forçado e políticas por empresa', () => {
    for (const table of TABLES) {
      const create = block(sql, `CREATE TABLE public.${table} (`, '\n);');
      expect(create, table).toContain('id uuid DEFAULT gen_random_uuid() NOT NULL');
      expect(create, table).toContain('tenant_id text NOT NULL');
      expect(create, table).toContain('company_id text NOT NULL');
      expect(create, table).toContain('bank_account_id uuid NOT NULL');
      expect(create, table).toContain('created_at timestamp with time zone DEFAULT now() NOT NULL');
      expect(create, table).toContain('created_by text NOT NULL');
      expect(create, table).toContain(`CONSTRAINT ${table}_tenant_company_id_key UNIQUE (tenant_id, company_id, id)`);
      expect(create, table).toContain(`CONSTRAINT ${table}_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id)`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      for (const policy of ['app_select', 'app_insert', 'migrator']) {
        expect(sql, `${table}_${policy}`).toContain(`CREATE POLICY ${table}_${policy} ON public.${table}`);
      }
      expect(sql, table).not.toContain(`CREATE POLICY ${table}_app_delete`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(sql, table).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    }
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
    expect(sql).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
    // Importação é só inserção para o app; lançamento só muda a situação.
    expect(sql).not.toContain('CREATE POLICY fin_statement_imports_app_update');
    expect(sql).not.toMatch(/GRANT UPDATE[^;]*fin_statement_imports/u);
    expect(sql).toContain('CREATE POLICY fin_bank_transactions_app_update ON public.fin_bank_transactions FOR UPDATE TO dz23_app');
    expect(sql).toContain('GRANT UPDATE (status, updated_at, updated_by) ON TABLE public.fin_bank_transactions TO dz23_app;');
  });

  it('importação: fonte, arquivo por sha256 único por conta, período, contagens que fecham e saldo do extrato em centavos', () => {
    const imports = block(sql, 'CREATE TABLE public.fin_statement_imports (', '\n);');
    expect(imports).toContain("source = ANY (ARRAY['ofx'::text, 'csv'::text, 'open_finance'::text])");
    expect(imports).toContain('CONSTRAINT fin_statement_imports_file_key UNIQUE (tenant_id, company_id, bank_account_id, file_sha256)');
    expect(imports).toContain('CONSTRAINT fin_statement_imports_account_id_key UNIQUE (tenant_id, company_id, bank_account_id, id)');
    expect(imports).toContain("file_sha256 ~ '^[0-9a-f]{64}$'::text");
    expect(imports).toContain('CHECK (period_from <= period_to)');
    expect(imports).toContain('(new_lines + duplicate_lines) = total_lines');
    expect(imports).toContain('statement_balance_cents bigint');
    expect(imports).toContain('statement_balance_on date');
    expect(imports).not.toContain('updated_at');
  });

  it('lançamento: centavos ≠ 0, chave de repetição única por conta, importação da MESMA conta, origem e situação', () => {
    const lines = block(sql, 'CREATE TABLE public.fin_bank_transactions (', '\n);');
    expect(lines).toContain('amount_cents bigint NOT NULL');
    expect(lines).toContain('CHECK (amount_cents <> 0 AND amount_cents BETWEEN (-9007199254740991) AND 9007199254740991)');
    expect(lines).toContain('posted_on date NOT NULL');
    expect(lines).toContain('dedupe_key text NOT NULL');
    expect(lines).toContain('CONSTRAINT fin_bank_transactions_dedupe_key UNIQUE (tenant_id, company_id, bank_account_id, dedupe_key)');
    expect(lines).toContain('CONSTRAINT fin_bank_transactions_import_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id, import_id) REFERENCES public.fin_statement_imports(tenant_id, company_id, bank_account_id, id)');
    expect(lines).toContain("status = ANY (ARRAY['pendente'::text, 'conciliada'::text, 'ignorada'::text])");
    expect(lines).toContain("status text DEFAULT 'pendente'::text NOT NULL");
    expect(lines).toContain('CHECK ((import_id IS NOT NULL) OR (connection_id IS NOT NULL))');
    expect(lines).toContain('CHECK ((connection_id IS NULL) = (provider_tx_id IS NULL))');
    expect(lines).toContain("dedupe_key ~ '^(fitid|hash|provider):'::text");
    for (const column of ['counterparty_name text', 'counterparty_document text', 'fitid text', 'provider_tx_id text', 'balance_after_cents bigint', 'retention_until date', 'search_text text']) {
      expect(lines, column).toContain(column);
    }
    expect(sql).not.toMatch(/\b(real|double precision|float|numeric)\b/u);
  });

  it('guarda do lançamento: nasce pendente, só a situação muda (vale até para o dono), busca e updated_at', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.fin_bank_transaction_guard()', '$guard$;');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    expect(guard).not.toContain('SECURITY DEFINER');
    for (const code of ['BANK_TRANSACTION_STATUS_INVALID', 'BANK_TRANSACTION_IMMUTABLE']) {
      expect(guard, code).toContain(`'${code}'`);
      expect(guard, code).toContain(`HINT = 'DZ23_${code}'`);
    }
    for (const column of ['amount_cents', 'posted_on', 'dedupe_key', 'bank_account_id', 'import_id', 'fitid', 'provider_tx_id', 'created_by']) {
      expect(guard, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    }
    expect(guard).toContain("AND CURRENT_USER <> 'dz23_migrator'");
    expect(guard).toContain('NEW.updated_at := pg_catalog.now();');
    expect(guard).toContain("NEW.search_text := dz23_private.search_normalize(pg_catalog.concat_ws(' ', NEW.description, NEW.counterparty_name));");
    expect(sql).toContain('ALTER FUNCTION dz23_private.fin_bank_transaction_guard() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.fin_bank_transaction_guard() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_fin_bank_transactions_guard BEFORE INSERT OR UPDATE ON public.fin_bank_transactions FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_bank_transaction_guard();');
  });

  it('índices por (tenant_id, company_id, conta, data) e dos pendentes', () => {
    expect(sql).toContain('CREATE INDEX fin_bank_transactions_account_posted_idx ON public.fin_bank_transactions USING btree (tenant_id, company_id, bank_account_id, posted_on DESC);');
    expect(sql).toContain("CREATE INDEX fin_bank_transactions_pending_idx ON public.fin_bank_transactions USING btree (tenant_id, company_id, bank_account_id, posted_on) WHERE (status = 'pendente'::text);");
    expect(sql).toContain('CREATE INDEX fin_statement_imports_account_created_idx ON public.fin_statement_imports USING btree (tenant_id, company_id, bank_account_id, created_at DESC);');
  });

  it('bloco final falha fechado: RLS, políticas, privilégios, gatilho, função e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3d1_check$', '$f3d1_check$;');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'APP_ACCESS_MISSING', 'TRIGGER_MISSING', 'FUNCTION_UNSAFE', 'FUNCTION_PUBLIC', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`'DZ23_F3_EXTRATOS_${code}`);
    }
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain("a.attname NOT IN ('status', 'updated_at', 'updated_by')");
  });

  it('down: apaga as tabelas (lançamentos antes das importações) e a guarda, sem tocar no resto', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    for (const statement of ['DROP TABLE public.fin_bank_transactions;', 'DROP TABLE public.fin_statement_imports;', 'DROP FUNCTION dz23_private.fin_bank_transaction_guard();']) {
      expect(down, statement).toContain(statement);
    }
    expect(down.indexOf('DROP TABLE public.fin_bank_transactions;')).toBeLessThan(down.indexOf('DROP TABLE public.fin_statement_imports;'));
    expect(down).not.toMatch(/fin_bank_accounts|fin_categories/u);
  });
});
