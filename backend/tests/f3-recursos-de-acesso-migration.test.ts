import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import {
  ADDED_IN_F3A1,
  F3_ACCESS_RESOURCES,
  PRE_F3_ACCESS_RESOURCES,
  PRE_F4_ACCESS_RESOURCES,
  presetGrantCountsBeforeF4,
  presetGrantRowsBeforeF4,
} from './helpers/access-matrix-history.js';

/*
 * F3-A1: migração 20261203000100_f3_recursos_de_acesso.sql (teste estático; o efeito no banco fica em
 * f3-recursos-de-acesso.integration.test.ts, banco descartável dz23_f3_a1).
 *   1. O CHECK de access_profile_grants.resource passa a ser ACCESS_RESOURCES (com os 4 da F3).
 *   2. Perfis prontos de toda empresa existente ganham as concessões da F3 e o vendedor ganha contas a
 *      receber "só os seus" (idempotente).
 *   3. dz23_private.provision_company_access_presets é recriada com a matriz inteira, mantendo a
 *      validação da F2-A2 (empresa existe e é do inquilino passado; sem current_setting).
 *   Bloco final: CHECK, contagens, dono/search_path/ACL da função e dono de TODA SECURITY DEFINER.
 *   4. down/ apaga as concessões novas dos perfis prontos e dos recursos novos, volta o CHECK e a função
 *      da F2-FIX18.
 * F4-A1: a 20261210000100 acrescenta os recursos da F4 e muda `fiscal`; esta migração (imutável) compara
 * com a matriz de antes da F4 (PRE_F4_ACCESS_RESOURCES / presetGrantRowsBeforeF4).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261203000100_f3_recursos_de_acesso.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const fix18 = read(new URL('20261202003400_f2_fix18_vendedor_credito_guardas.sql', scriptsDir));
const signature = 'dz23_private.provision_company_access_presets(p_tenant_id text, p_company_id text)';

function quotedList(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);
}

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

function withoutComments(text: string): string {
  return text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
}

function grantRows(values: string) {
  return [...values.matchAll(/\('(\w+)', '(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
    .map((match) => ({ key: match[1], resource: match[2], actions: quotedList(match[3]!), ownOnly: match[4] === 'true' }));
}

function resourceCheck(source: string): string[] {
  const match = /ADD CONSTRAINT access_profile_grants_resource_check CHECK \(resource IN \(([^)]*)\)\)/u.exec(source);
  expect(match, 'CHECK de recurso').not.toBeNull();
  return quotedList(match![1]!);
}

/** Concessões que a F3-A1 acrescenta: as dos recursos da F3 e as de ADDED_IN_F3A1, na ordem de presets.ts. */
function f3Backfill() {
  const f3 = new Set<string>(F3_ACCESS_RESOURCES);
  return presetGrantRowsBeforeF4(PRE_F4_ACCESS_RESOURCES).filter((row) => f3.has(row.resource)
    || ADDED_IN_F3A1.some((added) => added.key === row.key && added.resource === row.resource));
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_ACESSO_MIGRATION_ROLE");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_ACESSO_DEPENDENCY_MISSING");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|TRUNCATE/u);
  });

  it('o CHECK de recurso é igual a ACCESS_RESOURCES (troca o antigo)', () => {
    expect(sql).toContain('ALTER TABLE public.access_profile_grants DROP CONSTRAINT access_profile_grants_resource_check;');
    expect(resourceCheck(sql)).toEqual([...PRE_F4_ACCESS_RESOURCES]);
  });

  it('perfis prontos existentes ganham só as concessões da F3 (e o vendedor, contas a receber só as suas), sem duplicar', () => {
    const backfill = block(sql, '-- 2. Concessões da F3', '-- 3.');
    expect(backfill).toMatch(/INSERT INTO public\.access_profile_grants[\s\S]*ON CONFLICT \(profile_id, resource\) DO NOTHING;/u);
    expect(backfill).toContain('profile.is_system');
    const values = block(backfill, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    const rows = grantRows(values);
    expect(rows).toEqual(f3Backfill());
    expect(rows).toContainEqual({ key: 'vendedor', resource: 'charges', actions: ['view', 'create'], ownOnly: true });
    expect(rows).toContainEqual({ key: 'vendedor', resource: 'finance_receivables', actions: ['view'], ownOnly: true });
    expect(rows.filter((row) => row.key === 'somente_leitura').map((row) => row.resource)).toEqual(['charges', 'reconciliation']);
    // Nenhum DELETE nem UPDATE de concessão na subida: só acrescenta.
    expect(withoutComments(sql)).not.toMatch(/DELETE FROM|UPDATE public\.access_profile/u);
  });

  it('a função de provisionamento: SECURITY DEFINER, search_path fixo, dono dz23_migrator, só dz23_app executa', () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });

  it('a função mantém a validação da F2-A2: sem current_setting, empresa existe e é do inquilino passado', () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(withoutComments(fn)).not.toContain('current_setting');
    expect(fn).toMatch(/FROM public\.companies AS company\s+WHERE company\.id::text = p_company_id\s+AND company\.tenant_id = p_tenant_id/u);
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_SCOPE_MISMATCH'");
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_INCOMPLETE'");
    expect(fn).toMatch(/INSERT INTO public\.access_profiles[\s\S]*ON CONFLICT DO NOTHING;/u);
    expect(fn).toMatch(/INSERT INTO public\.access_profile_grants[\s\S]*ON CONFLICT \(profile_id, resource\) DO NOTHING;/u);
    // Igual à da F2-FIX18 fora da matriz de concessões.
    const fix18Fn = block(fix18, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    const outsideMatrix = (text: string) => text.replace(/JOIN \(VALUES[\s\S]*?\) AS preset_grant/u, 'JOIN (VALUES …) AS preset_grant');
    expect(outsideMatrix(fn)).toBe(outsideMatrix(fix18Fn));
  });

  it('a função grava os 8 perfis e a matriz inteira de presets.ts', () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    const presets = block(fn, 'FROM (VALUES', ') AS preset(preset_key, name)');
    const names = [...presets.matchAll(/\('(\w+)', '([^']+)'\)/gu)].map((match) => [match[1], match[2]]);
    expect(names).toEqual(PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].name]));
    const values = block(fn, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    expect(grantRows(values)).toEqual(presetGrantRowsBeforeF4(PRE_F4_ACCESS_RESOURCES));
  });

  it('a conferência final falha fechada (CHECK, contagens, função, dono de toda SECURITY DEFINER)', () => {
    const check = sql.slice(sql.indexOf('DO $f3a1_check$'));
    expect(check.length).toBeGreaterThan(0);
    for (const code of [
      'DZ23_F3_ACESSO_RESOURCE_CHECK', 'DZ23_F3_ACESSO_PRESET_GRANTS_MISMATCH', 'DZ23_F3_ACESSO_FUNCTION_UNSAFE',
      'DZ23_F3_ACESSO_FUNCTION_PRIVILEGE', 'DZ23_F3_ACESSO_FUNCTION_READS_SESSION', 'DZ23_F3_ACESSO_SECURITY_DEFINER_OWNER',
    ]) {
      expect(check, code).toContain(`RAISE EXCEPTION '${code}`);
    }
    const counts = block(check, 'JOIN (VALUES', ') AS expected(preset_key, grant_count)');
    const rows = [...counts.matchAll(/\('(\w+)', (\d+)\)/gu)].map((match) => [match[1], Number(match[2])]);
    expect(rows).toEqual(presetGrantCountsBeforeF4(PRE_F4_ACCESS_RESOURCES));
    expect(quotedList(block(check, 'expected_resources text[] := ARRAY[', ']::text[]'))).toEqual([...PRE_F4_ACCESS_RESOURCES]);
    // Dono, search_path e ACL da função recriada; dono de toda SECURITY DEFINER dos esquemas da aplicação.
    expect(check).toContain('function_row.proowner = v_migrator');
    expect(check).toContain("'search_path=pg_catalog' = ANY (function_row.proconfig)");
    expect(check).toMatch(/aclexplode\(function_row\.proacl\)[\s\S]*grantee <> v_app/u);
    expect(check).toMatch(/p\.prosecdef AND n\.nspname IN \('public', 'dz23_private', 'dz23_api'\)\s+AND p\.proowner IS DISTINCT FROM v_migrator/u);
  });

  it('down/ apaga as concessões novas antes de voltar o CHECK e a função da F2-FIX18', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    const removeResources = down.indexOf('DELETE FROM public.access_profile_grants WHERE resource IN');
    const restore = down.indexOf('ADD CONSTRAINT access_profile_grants_resource_check');
    expect(removeResources).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(removeResources);
    expect(quotedList(block(down, 'DELETE FROM public.access_profile_grants WHERE resource IN', ';'))).toEqual([...F3_ACCESS_RESOURCES]);
    // A concessão nova do vendedor sai só dos perfis PRONTOS (perfil próprio é decisão da empresa).
    expect(down).toMatch(/DELETE FROM public\.access_profile_grants AS grant_row\s+USING public\.access_profiles AS profile[\s\S]*profile\.is_system[\s\S]*profile\.preset_key = 'vendedor'[\s\S]*grant_row\.resource = 'finance_receivables';/u);
    expect(resourceCheck(down)).toEqual([...PRE_F3_ACCESS_RESOURCES]);
    // A função volta exatamente como na 20261202003400 (corpo idêntico).
    const fix18Body = block(fix18, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(down).toContain(fix18Body);
    expect(down).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(down).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(down).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });
});
