import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-C3: a migração 20261203001000 (texto). O comportamento no Postgres está em
 * f3-migra-financeiro-legado.integration.test.ts (banco descartável dz23_f3_c3).
 *   - dz23_private.f3_sync_legacy_finance(inquilino, empresa): SECURITY DEFINER, dono dz23_migrator,
 *     search_path fixo, EXECUTE só para dz23_migrator (nem PUBLIC, nem dz23_app, nem os outros papéis);
 *   - copia finance/finance-categories/finance-cost-centers de workspace_records para o razão, com o
 *     MESMO id na parcela, ids derivados por HKDF (dz23_private.deterministic_uuid) e sem apagar nada;
 *   - grava o relatório em legacy_migration_reports (migration = '20261203001000'); erro_banco derruba;
 *   - bloco final confere dono, search_path e ACL das funções e o dono de toda SECURITY DEFINER.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001000_f3_migra_financeiro_legado.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

const FUNCTIONS = [
  'dz23_private.f3_c3_date(jsonb)',
  'dz23_private.f3_c3_cents(jsonb)',
  'dz23_private.f3_c3_method(text)',
  'dz23_private.f3_c3_category(text, text, uuid, text, text, uuid, text)',
  'dz23_private.f3_c3_write_report(text, text, jsonb)',
  'dz23_private.f3_sync_legacy_finance(text, text)',
];

describe(`F3-C3: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_MIGRATION_ROLE");
    for (const dependency of ['public.workspace_records', 'public.fin_documents', 'public.fin_installments', 'public.fin_settlements', 'public.fin_ledger_entries',
      'public.legacy_migration_reports', 'public.sales_receivable_links', 'public.commission_payouts', 'public.pos_finance_ledger_entries']) {
      expect(sql).toContain(`'${dependency}'`);
    }
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(code).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DROP COLUMN|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
    // Nada de travas "falha se houver linha" sem LOCK (guarda da F0): consultas por PERFORM + FOUND.
    expect(sql).not.toMatch(/^\s*IF (?:NOT )?EXISTS \(SELECT 1 FROM (public|dz23_[a-z_]+)\./mu);
  });

  it('função de entrada: SECURITY DEFINER, search_path fixo, dono e EXECUTE só do migrador, trava por empresa', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.f3_sync_legacy_finance(p_tenant_id text, p_company_id text) RETURNS jsonb', '$sync$;');
    expect(fn).toContain('LANGUAGE plpgsql SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain('pg_catalog.pg_advisory_xact_lock(');
    expect(fn).not.toContain('current_setting');
    expect(sql).toContain('ALTER FUNCTION dz23_private.f3_sync_legacy_finance(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_sync_legacy_finance(text, text) FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_sync_legacy_finance(text, text) FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f3_sync_legacy_finance(text, text) TO dz23_migrator;');
    expect(sql).not.toMatch(/GRANT EXECUTE ON FUNCTION [^;]* TO (PUBLIC|dz23_app)/u);
  });

  it('mesmo id na parcela, ids derivados por HKDF (mesma derivação do TypeScript) e idempotência', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.f3_sync_legacy_finance(p_tenant_id text, p_company_id text) RETURNS jsonb', '$sync$;');
    for (const info of ["'dz23:f3:legacy-finance-document:v1'", "'dz23:f3:legacy-finance-settlement:v1'", "'dz23:f3:legacy-finance-category:v1'",
      "'dz23:f3:legacy-finance-bank-account:v1'", "'dz23:fin-entry:v1'"]) {
      expect(sql).toContain(info);
    }
    expect(fn).toContain('dz23_private.deterministic_uuid(');
    expect(fn).toContain('ON CONFLICT (id) DO NOTHING');
    // A parcela herda o id do registro antigo.
    expect(fn).toMatch(/INSERT INTO public\.fin_installments \(id,[\s\S]*VALUES \(v_item\.rid,/u);
    // Baixa da migração, só inserção, com source 'migracao' e referência = id do registro antigo.
    expect(fn).toContain("'migracao'");
    expect(fn).toContain("legacy_source");
    expect(fn).toContain("'__migratedTo', 'fin_installments'");
  });

  it('vínculos antigos ganham fin_installment_id (venda, comissão, PDV) e o relatório tem migration = 20261203001000', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.f3_sync_legacy_finance(p_tenant_id text, p_company_id text) RETURNS jsonb', '$sync$;');
    expect(fn).toContain('UPDATE public.sales_receivable_links');
    expect(fn).toContain('UPDATE public.commission_payouts');
    expect(fn).toContain('UPDATE public.pos_finance_ledger_entries');
    expect(fn).toContain("'Migrado, confira: '");
    expect(sql).toContain("'20261203001000'");
    expect(sql).toContain('INSERT INTO public.legacy_migration_reports');
    expect(sql).toContain("'erro_banco'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_DB_ERRORS'");
    expect(sql).toContain('ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;');
    expect(sql).toContain('ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;');
  });

  it('auditoria na mesma transação quando a cópia grava algo', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.f3_sync_legacy_finance(p_tenant_id text, p_company_id text) RETURNS jsonb', '$sync$;');
    expect(fn).toContain('INSERT INTO public.audit_trail');
    expect(fn).toContain("'finance.legacy.migrate'");
  });

  it('bloco final falha fechado: dono, search_path e ACL das funções novas e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3c3_check$', '$f3c3_check$;');
    for (const fn of FUNCTIONS) expect(check).toContain(`'${fn}'`);
    for (const codeName of ['FUNCTION_UNSAFE', 'FUNCTION_EXPOSED', 'SECURITY_DEFINER_OWNER', 'ACTIVITY_TRIGGER_OFF', 'RLS_MISSING']) {
      expect(check, codeName).toContain(`DZ23_F3_MIGRA_FINANCEIRO_LEGADO_${codeName}`);
    }
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain("'search_path=pg_catalog' = ANY (p.proconfig)");
    expect(check).toContain('acl.grantee = 0');
  });

  it('down: papel do migrador, apaga só o legado (legacy_source workspace e baixas da migração), solta vínculos, tira a marca e a função', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_MIGRATION_ROLE");
    expect(down).toContain("legacy_source = 'workspace'");
    expect(down).toContain("source = 'migracao'");
    expect(down).toContain('UPDATE public.sales_receivable_links');
    expect(down).toContain('UPDATE public.commission_payouts');
    expect(down).toContain('UPDATE public.pos_finance_ledger_entries');
    expect(down).toContain("data - '__migratedTo'");
    expect(down).toContain("DELETE FROM public.legacy_migration_reports");
    const order = [
      'DELETE FROM public.fin_ledger_entries',
      'DELETE FROM public.fin_settlements',
      'DELETE FROM public.fin_installments',
      'DELETE FROM public.fin_allocations',
      'DELETE FROM public.fin_documents',
      'DROP FUNCTION dz23_private.f3_sync_legacy_finance(text, text);',
    ];
    const positions = order.map((statement) => down.indexOf(statement));
    expect(positions.every((position) => position >= 0), JSON.stringify(positions)).toBe(true);
    expect([...positions].sort((left, right) => left - right)).toEqual(positions);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
