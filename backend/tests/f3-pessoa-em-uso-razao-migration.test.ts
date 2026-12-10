import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-C4: a migração 20261203001480 (texto). O comportamento no Postgres está em
 * f3-pessoa-em-uso-razao.integration.test.ts (banco descartável dz23_f3_c4).
 *   - a guarda da exclusão de pessoa (party_delete_guard) passa a olhar o RAZÃO (fin_documents.party_id,
 *     menos o título de demonstração) e deixa de ler o JSON antigo de workspace_records;
 *   - SECURITY INVOKER, dono dz23_migrator, search_path fixo, sem PUBLIC/app;
 *   - bloco final: confere a função, o gatilho, o RLS de fin_documents e o dono de toda SECURITY DEFINER;
 *   - o down volta a versão da F2-FIX17.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001480_f3_pessoa_em_uso_razao.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

describe(`F3-C4: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT nem dado', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_MIGRATION_ROLE");
    expect(sql).toContain("'public.fin_documents'");
    expect(sql).toContain("pg_catalog.to_regprocedure('dz23_private.party_delete_guard()') IS NULL");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DROP COLUMN|DELETE FROM|UPDATE public\.|INSERT INTO|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE|GRANT /u);
  });

  it('a guarda lê o título do razão (menos demonstração) e não lê mais o JSON antigo; venda, contrato e oportunidade seguem', () => {
    const guard = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.party_delete_guard() RETURNS trigger', '$party_delete$;');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    expect(guard).not.toContain('SECURITY DEFINER');
    expect(guard).toContain('SELECT 1 FROM public.fin_documents f');
    expect(guard).toContain('f.tenant_id = OLD.tenant_id AND f.company_id = OLD.company_id AND f.party_id = OLD.id');
    expect(guard).toContain("f.legacy_source IS DISTINCT FROM 'demo'");
    expect(guard).not.toContain('workspace_records');
    expect(guard).not.toContain("'finance'");
    for (const table of ['sales_documents d', 'sales_contracts c', 'crm_opportunities o']) expect(guard).toContain(`FROM public.${table}`);
    expect(guard).toContain("MESSAGE = 'PARTY_IN_USE'");
    expect(guard).toContain("ERRCODE = '23503'");
    // Trava a pessoa antes de conferir (a corrida com quem grava título ou venda espera o commit).
    expect(guard).toMatch(/PERFORM 1 FROM public\.parties p\n\s+WHERE p\.tenant_id = OLD\.tenant_id AND p\.company_id = OLD\.company_id AND p\.id = OLD\.id\n\s+FOR UPDATE;/u);
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.party_delete_guard() FROM PUBLIC;');
    expect(sql).toContain('ALTER FUNCTION dz23_private.party_delete_guard() OWNER TO dz23_migrator;');
  });

  it('bloco final falha fechado: função, ACL, gatilho, RLS de fin_documents e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3c4_check$', '$f3c4_check$;');
    expect(check).toContain("AND NOT p.prosecdef AND p.proowner = v_migrator");
    expect(check).toContain("AND p.proconfig @> ARRAY['search_path=pg_catalog']");
    expect(check).toContain("pg_catalog.strpos(p.prosrc, 'public.fin_documents') > 0");
    expect(check).toContain("pg_catalog.strpos(p.prosrc, 'public.workspace_records') = 0");
    expect(check).toContain('acl.grantee IN (0, v_app)');
    expect(check).toContain("t.tgname = 'trg_parties_delete_guard'");
    expect(check).toContain("c.oid = 'public.fin_documents'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity");
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_SECURITY_DEFINER_OWNER:%'");
  });

  it('o down volta a guarda da F2-FIX17 (JSON antigo), como dz23_migrator, sem BEGIN/COMMIT', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_MIGRATION_ROLE");
    const guard = block(down, 'CREATE OR REPLACE FUNCTION dz23_private.party_delete_guard() RETURNS trigger', '$party_delete$;');
    expect(guard).toContain('FROM public.workspace_records w');
    expect(guard).not.toContain('fin_documents');
    expect(down).toContain('ALTER FUNCTION dz23_private.party_delete_guard() OWNER TO dz23_migrator;');
    expect(down).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
  });
});
