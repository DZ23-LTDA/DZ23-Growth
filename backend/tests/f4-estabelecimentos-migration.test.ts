import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { UFS } from '../shared/src/state-registration.js';

/*
 * F4-A3: migração 20261210000200_f4_estabelecimentos.sql (teste estático; o efeito no banco fica em
 * f4-estabelecimentos.integration.test.ts, banco descartável dz23_f4_a3).
 *   1. public.company_establishments no padrão F4: colunas padrão, UNIQUE (tenant_id, company_id, cnpj), uma só matriz
 *      por empresa (índice parcial), CNPJ conferido no banco pela mesma regra do TS (NTC 2025.001), fuso IANA, matriz
 *      sempre ativa, RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id, sem DELETE, UPDATE só em colunas editáveis.
 *   2. Backfill: uma "Matriz" por empresa com CNPJ, IE, IM, município, UF e endereço de company_settings e o fuso de
 *      companies.timezone; empresa sem CNPJ válido não ganha estabelecimento e entra em legacy_migration_reports.
 *   3. Bloco final confere RLS, políticas, privilégios, gatilho, funções e o dono de TODA SECURITY DEFINER.
 *   4. down/ desfaz tudo (tabela, funções e o relatório desta migração).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000200_f4_estabelecimentos.sql';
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

describe('F4-A3: migração dos estabelecimentos (estático)', () => {
  it('existe com o down/, ordena depois da A1 e confere o papel e as dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000100_f4_recursos_de_acesso.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_MIGRATION_ROLE:%'");
    expect(code).toMatch(/to_regclass\('public\.legacy_migration_reports'\)/u);
    expect(code).toMatch(/to_regprocedure\('dz23_private\.is_business_time_zone\(text\)'\)/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('tabela com colunas padrão, chaves e regras no banco', () => {
    const table = block(code, 'CREATE TABLE public.company_establishments (', '\n);');
    for (const column of ['id uuid DEFAULT gen_random_uuid() NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL',
      'is_head_office boolean DEFAULT false NOT NULL', 'name text NOT NULL', 'cnpj text NOT NULL', 'state_registration text',
      'state_registration_uf text', 'municipal_registration text', 'city_ibge text', 'uf text', 'street text', 'address_number text',
      'district text', 'postal_code text', 'complement text', 'time_zone text NOT NULL', 'active boolean DEFAULT true NOT NULL',
      'create_request_sha256 text', 'legacy_source text', 'created_at timestamp with time zone DEFAULT now() NOT NULL',
      'updated_at timestamp with time zone DEFAULT now() NOT NULL', 'created_by text NOT NULL', 'updated_by text']) {
      expect(table, column).toContain(column);
    }
    expect(table).toContain('CONSTRAINT company_establishments_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(table).toContain('CONSTRAINT company_establishments_cnpj_key UNIQUE (tenant_id, company_id, cnpj)');
    expect(table).toMatch(/company_establishments_cnpj_check CHECK \(dz23_private\.f4_cnpj_normalized\(cnpj\) IS NOT DISTINCT FROM cnpj\)/u);
    expect(table).toMatch(/company_establishments_time_zone_check CHECK \(dz23_private\.is_business_time_zone\(time_zone\)\)/u);
    expect(table).toMatch(/company_establishments_head_office_active_check CHECK \(\(NOT is_head_office\) OR active\)/u);
    expect(table).toContain("company_establishments_state_registration_check CHECK ((state_registration IS NULL) OR (state_registration ~ '^(ISENTO|P?[0-9]{2,14})$'::text))");
    expect(table).toContain('company_establishments_state_registration_uf_check CHECK ((state_registration IS NULL) = (state_registration_uf IS NULL))');
    expect(table).toContain("company_establishments_city_ibge_check CHECK ((city_ibge IS NULL) OR (city_ibge ~ '^[0-9]{7}$'::text))");
    expect(table).toContain("company_establishments_postal_code_check CHECK ((postal_code IS NULL) OR (postal_code ~ '^[0-9]{8}$'::text))");
    // A lista de UF do banco é a mesma do TS (backend/shared/src/state-registration.ts).
    const ufList = /company_establishments_uf_check CHECK \(\(uf IS NULL\) OR \(uf = ANY \(ARRAY\[([^\]]+)\]/u.exec(table)?.[1] ?? '';
    expect([...ufList.matchAll(/'([A-Z]{2})'/gu)].map((match) => match[1])).toEqual([...UFS]);
    expect(code).toContain('CREATE UNIQUE INDEX company_establishments_head_office_key ON public.company_establishments USING btree (tenant_id, company_id) WHERE is_head_office;');
  });

  it('CNPJ no banco: mesma regra da NTC 2025.001 / IN RFB 2.229/2024 (ASCII − 48, pesos 2..9, letras só nas 12 primeiras)', () => {
    const fn = block(code, 'CREATE FUNCTION dz23_private.f4_cnpj_normalized(p_raw text) RETURNS text', '$cnpj$;');
    expect(fn).toContain('IMMUTABLE');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain("'^[0-9A-Z]{12}[0-9]{2}$'");
    expect(fn).toContain('pg_catalog.ascii(');
    expect(fn).toContain('- 48');
    expect(code).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f4_cnpj_normalized(text) TO dz23_app;');
  });

  it('RLS ligado e forçado, políticas pela empresa da transação, sem DELETE, UPDATE só nas colunas editáveis', () => {
    expect(code).toContain('ALTER TABLE public.company_establishments ENABLE ROW LEVEL SECURITY;');
    expect(code).toContain('ALTER TABLE public.company_establishments FORCE ROW LEVEL SECURITY;');
    for (const policy of ['company_establishments_app_select', 'company_establishments_app_insert', 'company_establishments_app_update', 'company_establishments_migrator']) {
      expect(code, policy).toContain(`CREATE POLICY ${policy} ON public.company_establishments`);
    }
    expect(code).toContain("(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))");
    expect(code).toContain('REVOKE ALL ON TABLE public.company_establishments FROM PUBLIC;');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.company_establishments TO dz23_app;');
    const update = /GRANT UPDATE \(([^)]+)\) ON TABLE public\.company_establishments TO dz23_app;/u.exec(code)?.[1] ?? '';
    const columns = update.split(',').map((column) => column.trim());
    expect(columns).toEqual(['name', 'cnpj', 'state_registration', 'state_registration_uf', 'municipal_registration', 'city_ibge', 'uf', 'street',
      'address_number', 'district', 'postal_code', 'complement', 'time_zone', 'active', 'updated_by']);
    for (const frozen of ['id', 'tenant_id', 'company_id', 'is_head_office', 'created_at', 'created_by', 'create_request_sha256', 'legacy_source', 'updated_at']) {
      expect(columns, frozen).not.toContain(frozen);
    }
    expect(code).not.toMatch(/GRANT[^;]*DELETE[^;]*company_establishments/u);
    expect(code).toContain('CREATE TRIGGER trg_company_establishments_guard BEFORE UPDATE ON public.company_establishments');
  });

  it('backfill: matriz por empresa a partir de company_settings e companies.timezone; sem CNPJ válido vai para o relatório', () => {
    const fn = block(code, 'CREATE FUNCTION dz23_private.f4_a3_backfill_establishments(p_tenant_id text DEFAULT NULL) RETURNS integer', '$backfill$;');
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn).toContain('FROM public.companies AS company');
    expect(fn).toContain('public.company_settings');
    expect(fn).toContain('settings.deleted_at IS NULL');
    expect(fn).toContain('company.timezone');
    expect(fn).toContain('v_cnpj := dz23_private.f4_cnpj_normalized(r.cnpj);');
    expect(fn).toContain("dz23_private.deterministic_uuid('dz23:f4:establishment-head-office:v1', ARRAY[r.tenant_id, r.company_id])");
    for (const column of ['settings.state_registration', 'settings.municipal_registration', 'settings.municipality_code', 'settings.state',
      'settings.address', 'settings.address_number', 'settings.neighborhood', 'settings.postal_code', 'settings.complement']) {
      expect(fn, column).toContain(column);
    }
    expect(fn).toContain("'Matriz'");
    expect(fn).toContain('ON CONFLICT DO NOTHING');
    expect(fn).toContain('INSERT INTO public.legacy_migration_reports');
    expect(fn).toContain("'20261210000200'");
    expect(fn).toContain("'CNPJ_AUSENTE'");
    expect(fn).toContain("'CNPJ_INVALIDO'");
    expect(fn).toContain("'fiscal_setup.establishment.backfill'");
    expect(code).toContain('REVOKE ALL ON FUNCTION dz23_private.f4_a3_backfill_establishments(text) FROM PUBLIC;');
    expect(code).not.toMatch(/GRANT EXECUTE ON FUNCTION dz23_private\.f4_a3_backfill_establishments/u);
    expect(code).toContain('PERFORM dz23_private.f4_a3_backfill_establishments(NULL);');
  });

  it('bloco final confere RLS, políticas, privilégios, gatilho, funções e o dono de toda SECURITY DEFINER', () => {
    const check = block(code, 'DO $f4a3_check$', '$f4a3_check$;');
    for (const marker of ['DZ23_F4_ESTABELECIMENTOS_RLS_MISSING', 'DZ23_F4_ESTABELECIMENTOS_POLICY_MISSING', 'DZ23_F4_ESTABELECIMENTOS_PRIVILEGE',
      'DZ23_F4_ESTABELECIMENTOS_TRIGGER_MISSING', 'DZ23_F4_ESTABELECIMENTOS_FUNCTION_UNSAFE', 'DZ23_F4_ESTABELECIMENTOS_SECURITY_DEFINER_OWNER',
      'DZ23_F4_ESTABELECIMENTOS_BACKFILL_INCOMPLETE']) {
      expect(check, marker).toContain(marker);
    }
    expect(check).toContain("n.nspname IN ('public', 'dz23_private', 'dz23_api')");
  });

  it('down/ desfaz tabela, funções e o relatório desta migração', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_MIGRATION_ROLE:%'");
    // Recusa antes de apagar dado que a up não refaz (cadastro ou alteração feitos pela API).
    const guard = down.indexOf("RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_DOWN_HAS_ROWS:%'");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(down.indexOf('DROP TABLE public.company_establishments;'));
    expect(down).toContain("WHERE establishment.legacy_source IS NULL\n      OR establishment.updated_by IS DISTINCT FROM 'system:migracao-f4-a3';");
    expect(down).toContain("DELETE FROM public.legacy_migration_reports WHERE migration = '20261210000200';");
    expect(down).toContain('DROP TABLE public.company_establishments;');
    expect(down).toContain('DROP FUNCTION dz23_private.f4_a3_backfill_establishments(text);');
    expect(down).toContain('DROP FUNCTION dz23_private.company_establishments_guard();');
    expect(down).toContain('DROP FUNCTION dz23_private.f4_cnpj_normalized(text);');
  });
});
