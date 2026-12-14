import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import {
  ADDED_IN_F4A1,
  CHANGED_IN_F4A1,
  F4_ACCESS_RESOURCES,
  PRE_F4_ACCESS_RESOURCES,
  PRE_F5_ACCESS_RESOURCES,
  PRE_F5_PRESET_PROFILE_KEYS,
  presetGrantCountsBeforeF5,
  presetGrantRowsBeforeF5,
} from './helpers/access-matrix-history.js';

/*
 * F4-A1: migração 20261210000100_f4_recursos_de_acesso.sql (teste estático; o efeito no banco fica em
 * f4-recursos-de-acesso.integration.test.ts, banco descartável dz23_f4_a1).
 *   1. O CHECK de access_profile_grants.resource passa a ser ACCESS_RESOURCES (com fiscal_setup e
 *      fiscal_received no fim).
 *   2. Perfis prontos de toda empresa existente: `fiscal` do financeiro e do contador vai para o quadro
 *      da F4 (UPDATE só em perfil pronto); entram as concessões da F4 e o `fiscal` "só os seus" do
 *      vendedor (ON CONFLICT DO NOTHING).
 *   3. dz23_private.provision_company_access_presets é recriada com a matriz inteira, mantendo a
 *      validação da F2/F3 (empresa existe e é do inquilino passado; sem current_setting).
 *   Bloco final: CHECK, contagens, dono/search_path/ACL da função e dono de TODA SECURITY DEFINER.
 *   4. down/ apaga as concessões novas, devolve `fiscal` da F3 aos perfis prontos e volta o CHECK e a
 *      função da F3 (corpo idêntico ao da 20261203000100).
 * F5-A1: a 20261213000100 acrescenta service_orders, 3 perfis prontos e muda compras/estoque/caixa/agenda;
 * a migração da F4 (imutável) compara com a matriz de antes da F5 (PRE_F5_ACCESS_RESOURCES,
 * PRE_F5_PRESET_PROFILE_KEYS, presetGrantRowsBeforeF5).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000100_f4_recursos_de_acesso.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const f3 = read(new URL('20261203000100_f3_recursos_de_acesso.sql', scriptsDir));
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

/** Concessões que a F4-A1 acrescenta: as dos recursos da F4 e as de ADDED_IN_F4A1, na ordem de presets.ts. */
function f4Backfill() {
  const f4 = new Set<string>(F4_ACCESS_RESOURCES);
  return presetGrantRowsBeforeF5(PRE_F5_ACCESS_RESOURCES).filter((row) => f4.has(row.resource)
    || ADDED_IN_F4A1.some((added) => added.key === row.key && added.resource === row.resource));
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_ACESSO_MIGRATION_ROLE");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_ACESSO_DEPENDENCY_MISSING");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|TRUNCATE/u);
  });

  it('CHECK da migração é igual a ACCESS_RESOURCES', () => {
    expect(sql).toContain('ALTER TABLE public.access_profile_grants DROP CONSTRAINT access_profile_grants_resource_check;');
    expect(resourceCheck(sql)).toEqual([...PRE_F5_ACCESS_RESOURCES]);
  });

  it('perfis prontos existentes: `fiscal` do financeiro e do contador vai para o quadro da F4, só em perfil pronto', () => {
    const update = block(sql, '-- 2a.', '-- 2b.');
    expect(update).toMatch(/UPDATE public\.access_profile_grants AS grant_row/u);
    expect(update).toContain('profile.is_system');
    expect(update).toContain('grant_row.resource = preset_change.resource');
    const values = block(update, '(VALUES', ') AS preset_change(preset_key, resource, actions, own_only)');
    expect(grantRows(values)).toEqual(CHANGED_IN_F4A1.map(({ key, resource, after, ownOnly }) => ({ key, resource, actions: after, ownOnly })));
    // A mudança bate com presets.ts.
    for (const change of CHANGED_IN_F4A1) {
      expect(PRESET_PROFILES[change.key].grants.find((grant) => grant.resource === change.resource)?.actions).toEqual(change.after);
    }
  });

  it('perfis prontos existentes ganham só as concessões da F4 (e o vendedor, fiscal só as suas), sem duplicar', () => {
    const backfill = block(sql, '-- 2b.', '-- 3.');
    expect(backfill).toMatch(/INSERT INTO public\.access_profile_grants[\s\S]*ON CONFLICT \(profile_id, resource\) DO NOTHING;/u);
    expect(backfill).toContain('profile.is_system');
    const values = block(backfill, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    const rows = grantRows(values);
    expect(rows).toEqual(f4Backfill());
    expect(rows).toContainEqual({ key: 'vendedor', resource: 'fiscal', actions: ['view'], ownOnly: true });
    expect(rows.filter((row) => row.key === 'somente_leitura').map((row) => row.resource)).toEqual(['fiscal_received']);
    expect(rows.filter((row) => row.key === 'atendente')).toEqual([]);
    // Nenhum DELETE na subida; o único UPDATE é o do trecho 2a.
    expect(withoutComments(sql)).not.toMatch(/DELETE FROM/u);
    expect(withoutComments(sql).match(/UPDATE public\.access_profile/gu)).toHaveLength(1);
  });

  it('a função de provisionamento: SECURITY DEFINER, search_path fixo, dono dz23_migrator, só dz23_app executa', () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });

  it('a função mantém a validação da F2/F3: sem current_setting, empresa existe e é do inquilino passado', () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(withoutComments(fn)).not.toContain('current_setting');
    expect(fn).toMatch(/FROM public\.companies AS company\s+WHERE company\.id::text = p_company_id\s+AND company\.tenant_id = p_tenant_id/u);
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_SCOPE_MISMATCH'");
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_INCOMPLETE'");
    // Igual à da F3 fora da matriz de concessões.
    const f3Fn = block(f3, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    const outsideMatrix = (text: string) => text.replace(/JOIN \(VALUES[\s\S]*?\) AS preset_grant/u, 'JOIN (VALUES …) AS preset_grant');
    expect(outsideMatrix(fn)).toBe(outsideMatrix(f3Fn));
  });

  it('a função grava os 8 perfis e a matriz inteira de presets.ts', () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    const presets = block(fn, 'FROM (VALUES', ') AS preset(preset_key, name)');
    const names = [...presets.matchAll(/\('(\w+)', '([^']+)'\)/gu)].map((match) => [match[1], match[2]]);
    expect(names).toEqual(PRE_F5_PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].name]));
    const values = block(fn, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    expect(grantRows(values)).toEqual(presetGrantRowsBeforeF5(PRE_F5_ACCESS_RESOURCES));
  });

  it('a conferência final falha fechada (CHECK, contagens, `fiscal` dos perfis prontos, função, dono de toda SECURITY DEFINER)', () => {
    const check = sql.slice(sql.indexOf('DO $f4a1_check$'));
    expect(check.length).toBeGreaterThan(0);
    for (const code of [
      'DZ23_F4_ACESSO_RESOURCE_CHECK', 'DZ23_F4_ACESSO_PRESET_GRANTS_MISMATCH', 'DZ23_F4_ACESSO_FISCAL_GRANTS_MISMATCH',
      'DZ23_F4_ACESSO_FUNCTION_UNSAFE', 'DZ23_F4_ACESSO_FUNCTION_PRIVILEGE', 'DZ23_F4_ACESSO_FUNCTION_READS_SESSION',
      'DZ23_F4_ACESSO_SECURITY_DEFINER_OWNER',
    ]) {
      expect(check, code).toContain(`RAISE EXCEPTION '${code}`);
    }
    const counts = block(check, 'JOIN (VALUES', ') AS expected(preset_key, grant_count)');
    const rows = [...counts.matchAll(/\('(\w+)', (\d+)\)/gu)].map((match) => [match[1], Number(match[2])]);
    expect(rows).toEqual(presetGrantCountsBeforeF5(PRE_F5_ACCESS_RESOURCES));
    expect(quotedList(block(check, 'expected_resources text[] := ARRAY[', ']::text[]'))).toEqual([...PRE_F5_ACCESS_RESOURCES]);
    // `fiscal` de cada perfil pronto igual a presets.ts.
    const fiscal = block(check, 'LEFT JOIN (VALUES', ') AS expected_fiscal(preset_key, resource, actions, own_only)');
    expect(grantRows(fiscal)).toEqual(presetGrantRowsBeforeF5(['fiscal']));
    expect(check).toContain('function_row.proowner = v_migrator');
    expect(check).toContain("'search_path=pg_catalog' = ANY (function_row.proconfig)");
    expect(check).toMatch(/aclexplode\(function_row\.proacl\)[\s\S]*grantee <> v_app/u);
    expect(check).toMatch(/p\.prosecdef AND n\.nspname IN \('public', 'dz23_private', 'dz23_api'\)\s+AND p\.proowner IS DISTINCT FROM v_migrator/u);
  });

  it('down/ apaga as concessões novas, devolve `fiscal` da F3 e volta o CHECK e a função da F3', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    const removeResources = down.indexOf('DELETE FROM public.access_profile_grants WHERE resource IN');
    const restore = down.indexOf('ADD CONSTRAINT access_profile_grants_resource_check');
    expect(removeResources).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(removeResources);
    expect(quotedList(block(down, 'DELETE FROM public.access_profile_grants WHERE resource IN', ';'))).toEqual([...F4_ACCESS_RESOURCES]);
    // O fiscal "só os seus" do vendedor sai só dos perfis PRONTOS (perfil próprio é decisão da empresa).
    expect(down).toMatch(/DELETE FROM public\.access_profile_grants AS grant_row\s+USING public\.access_profiles AS profile[\s\S]*profile\.is_system[\s\S]*profile\.preset_key = 'vendedor'[\s\S]*grant_row\.resource = 'fiscal';/u);
    // Financeiro e contador PRONTOS voltam ao `fiscal` da F3.
    const revert = block(down, 'UPDATE public.access_profile_grants AS grant_row', ';');
    expect(revert).toContain('profile.is_system');
    const values = block(revert, '(VALUES', ') AS preset_change(preset_key, resource, actions, own_only)');
    expect(grantRows(values)).toEqual(CHANGED_IN_F4A1.map(({ key, resource, before, ownOnly }) => ({ key, resource, actions: before, ownOnly })));
    expect(resourceCheck(down)).toEqual([...PRE_F4_ACCESS_RESOURCES]);
    // A função volta exatamente como na 20261203000100 (corpo idêntico).
    const f3Body = block(f3, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(down).toContain(f3Body);
    expect(down).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(down).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(down).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });
});
