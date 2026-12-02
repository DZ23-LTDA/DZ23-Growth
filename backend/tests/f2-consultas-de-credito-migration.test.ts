import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CREDIT_PROVIDER_IDS, CREDIT_RECOMMENDATIONS, CREDIT_RISK_BANDS } from '../api/src/credit/index.js';

/*
 * F2-B5: migração 20261202001000_f2_consultas_de_credito.sql (tabela credit_checks: histórico das
 * consultas de crédito por pessoa). Teste estático; o efeito no banco real (RLS por empresa, app só
 * lê e insere, chave de idempotência única, FK para a pessoa da mesma empresa) fica em
 * credit-checks.integration.test.ts, banco dz23_f2_b5.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202001000_f2_consultas_de_credito.sql';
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

function listIn(table: string, constraint: string): string[] {
  const match = table.match(new RegExp(`CONSTRAINT ${constraint} CHECK \\(\\w+ IN \\(([^)]*)\\)\\)`, 'u'));
  expect(match, constraint).not.toBeNull();
  return match![1]!.split(',').map((value) => value.trim().replace(/'/gu, ''));
}

const TENANT = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_CREDITO_MIGRATION_ROLE:%'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_CREDITO_DEPENDENCY_MISSING'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|INSERT INTO|ALTER TABLE public\.(?!credit_checks )/u);
  });

  it('credit_checks: colunas padrão, resultado resumido (sem JSON bruto do provedor) e base legal', () => {
    const table = block(sql, 'CREATE TABLE public.credit_checks (', '\n);');
    for (const column of [
      'id uuid NOT NULL,',
      'tenant_id text NOT NULL,',
      'company_id text NOT NULL,',
      'party_id uuid NOT NULL,',
      'provider text NOT NULL,',
      'protocol text NOT NULL,',
      'checked_at timestamp with time zone NOT NULL,',
      'score integer,',
      'risk_band text NOT NULL,',
      'negative_count integer NOT NULL,',
      'negative_total numeric(14,2) NOT NULL,',
      'protest_count integer NOT NULL,',
      'protest_total numeric(14,2) NOT NULL,',
      'lawsuit_count integer,',
      'bankruptcy boolean,',
      'recommendation text NOT NULL,',
      "legal_basis text DEFAULT 'protecao_credito_lgpd_art7_x'::text NOT NULL,",
      'requested_by text NOT NULL,',
      'idempotency_key text NOT NULL,',
      'created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,',
      'updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,',
      'created_by text NOT NULL,',
      'updated_by text NOT NULL,',
      'deleted_at timestamp with time zone,',
    ]) expect(table).toContain(`\n    ${column}`);
    expect(table, 'nunca o JSON bruto do provedor').not.toMatch(/jsonb|json\b|raw/u);
    expect(table).toContain('CONSTRAINT credit_checks_pkey PRIMARY KEY (id)');
    expect(table).toContain('CONSTRAINT credit_checks_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(table).toContain('CONSTRAINT credit_checks_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key)');
    expect(listIn(table, 'credit_checks_provider_check')).toEqual([...CREDIT_PROVIDER_IDS]);
    expect(listIn(table, 'credit_checks_risk_band_check')).toEqual([...CREDIT_RISK_BANDS]);
    expect(listIn(table, 'credit_checks_recommendation_check')).toEqual([...CREDIT_RECOMMENDATIONS]);
    expect(table).toContain('CONSTRAINT credit_checks_score_check CHECK (((score IS NULL) OR ((score >= 0) AND (score <= 1000))))');
    expect(table).toContain('CONSTRAINT credit_checks_amounts_check CHECK (((negative_count >= 0) AND (negative_total >= (0)::numeric) AND (protest_count >= 0) AND (protest_total >= (0)::numeric) AND ((lawsuit_count IS NULL) OR (lawsuit_count >= 0))))');
    expect(table).toContain('CONSTRAINT credit_checks_idempotency_key_check CHECK (((pg_catalog.char_length(idempotency_key) >= 8) AND (pg_catalog.char_length(idempotency_key) <= 200)))');
    expect(table).toContain('CONSTRAINT credit_checks_legal_basis_check');
  });

  it('índice do histórico com o escopo primeiro', () => {
    expect(sql).toContain('CREATE INDEX idx_credit_checks_party ON public.credit_checks USING btree (tenant_id, company_id, party_id, checked_at DESC) WHERE (deleted_at IS NULL);');
  });

  it('RLS ligado e forçado; app só lê e insere, pela empresa da transação; migrador; sem update/delete do app', () => {
    expect(sql).toContain('ALTER TABLE public.credit_checks ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.credit_checks FORCE ROW LEVEL SECURITY;');
    const select = block(sql, 'CREATE POLICY credit_checks_app_select ON public.credit_checks', ';');
    expect(select).toContain('FOR SELECT TO dz23_app');
    expect(select).toContain(`USING (${TENANT})`);
    const insert = block(sql, 'CREATE POLICY credit_checks_app_insert ON public.credit_checks', ';');
    expect(insert).toContain('FOR INSERT TO dz23_app');
    expect(insert).toContain(`WITH CHECK (${TENANT})`);
    expect(sql).not.toMatch(/CREATE POLICY credit_checks_app_(update|delete)/u);
    expect(sql).toContain('CREATE POLICY credit_checks_migrator ON public.credit_checks TO dz23_migrator\n  USING (true) WITH CHECK (true);');
  });

  it('privilégio mínimo: PUBLIC e demais papéis sem nada; dz23_app só SELECT e INSERT', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.credit_checks FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.credit_checks FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    const grants = [...sql.matchAll(/^GRANT (.+) ON TABLE public\.credit_checks TO (\w+);$/gmu)].map((m) => `${m[1]} ${m[2]}`);
    expect(grants).toEqual(['SELECT, INSERT dz23_app']);
  });

  it('conferência final que falha fechada: RLS, políticas exatas e privilégio efetivo', () => {
    const check = block(sql, 'DO $f2_credito_check$', '$f2_credito_check$;');
    for (const code of [
      'DZ23_F2_CREDITO_RLS_MISSING',
      'DZ23_F2_CREDITO_POLICY_MISSING',
      'DZ23_F2_CREDITO_PRIVILEGE:%',
      'DZ23_F2_CREDITO_APP_ACCESS_MISSING',
    ]) expect(check).toContain(code);
    for (const policy of ['credit_checks_app_select', 'credit_checks_app_insert', 'credit_checks_migrator']) expect(check).toContain(`'${policy}'`);
  });

  it('down: só como migrador, apaga a tabela e volta o search_path', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DROP TABLE public.credit_checks;');
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(down).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/imu);
  });
});
