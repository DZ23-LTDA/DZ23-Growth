import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import {
  F1_ACCESS_RESOURCES,
  F2_ACCESS_RESOURCES,
  PRE_F3_ACCESS_RESOURCES,
  presetGrantCountsAtF2A2,
  presetGrantRowsAtF2A2,
} from './helpers/access-matrix-history.js';

/*
 * F2-A2: migração 20261202000100_f2_recursos_de_acesso.sql (teste estático; o efeito no banco fica em
 * f2-recursos-de-acesso.integration.test.ts, banco descartável dz23_f2_a2).
 *   1. O CHECK de access_profile_grants.resource passa a ser ACCESS_RESOURCES (com os 5 da F2).
 *   2. Perfis prontos de toda empresa existente ganham as concessões da F2 (idempotente).
 *   3. dz23_private.provision_company_access_presets é recriada com a matriz inteira e SEM ler
 *      current_setting('dz23.*') (o dz23_app define essas variáveis): confere que a empresa existe e é
 *      do inquilino passado e só cria o que falta (achado MÉDIO da F1).
 *   4. down/ apaga as concessões da F2, volta o CHECK e a função da F1.
 * F2-FIX18: a matriz desta migração é a de então (com credit_checks no vendedor, que a 20261202003400
 * retira): compara com presetGrantRowsAtF2A2, não com a matriz atual.
 * F3-A1: os recursos de então são os de antes da F3 (PRE_F3_ACCESS_RESOURCES); a 20261203000100 acrescenta os da F3.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202000100_f2_recursos_de_acesso.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const f1c3 = read(new URL('20261201160000_f1_provisionamento_presets.sql', scriptsDir));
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

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2A2_MIGRATION_ROLE");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|TRUNCATE/u);
  });

  it('o CHECK de recurso é igual a ACCESS_RESOURCES (troca o antigo)', () => {
    expect(sql).toContain('ALTER TABLE public.access_profile_grants DROP CONSTRAINT access_profile_grants_resource_check;');
    expect(resourceCheck(sql)).toEqual([...PRE_F3_ACCESS_RESOURCES]);
  });

  it('perfis prontos existentes ganham só as concessões da F2, sem duplicar', () => {
    const backfill = block(sql, '-- 2. Concessões da F2', '-- 3.');
    expect(backfill).toMatch(/INSERT INTO public\.access_profile_grants[\s\S]*ON CONFLICT \(profile_id, resource\) DO NOTHING;/u);
    expect(backfill).toContain('profile.is_system');
    const values = block(backfill, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    expect(grantRows(values)).toEqual(presetGrantRowsAtF2A2(F2_ACCESS_RESOURCES));
  });

  it('a função de provisionamento: SECURITY DEFINER, search_path fixo, só dz23_app executa', () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });

  it('a função NÃO lê current_setting: confere que a empresa existe e é do inquilino passado', () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(withoutComments(fn)).not.toContain('current_setting');
    expect(fn).toMatch(/FROM public\.companies AS company\s+WHERE company\.id::text = p_company_id\s+AND company\.tenant_id = p_tenant_id/u);
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_SCOPE_MISMATCH'");
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_INCOMPLETE'");
    expect(fn).toMatch(/INSERT INTO public\.access_profiles[\s\S]*ON CONFLICT DO NOTHING;/u);
    expect(fn).toMatch(/INSERT INTO public\.access_profile_grants[\s\S]*ON CONFLICT \(profile_id, resource\) DO NOTHING;/u);
  });

  it('a função grava os 8 perfis e a matriz inteira de presets.ts', () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    const presets = block(fn, 'FROM (VALUES', ') AS preset(preset_key, name)');
    const names = [...presets.matchAll(/\('(\w+)', '([^']+)'\)/gu)].map((match) => [match[1], match[2]]);
    expect(names).toEqual(PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].name]));
    const values = block(fn, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    expect(grantRows(values)).toEqual(presetGrantRowsAtF2A2(PRE_F3_ACCESS_RESOURCES));
  });

  it('a conferência final falha fechada (CHECK, contagens por perfil, função sem current_setting)', () => {
    const check = sql.slice(sql.indexOf('DO $f2a2_check$'));
    for (const code of [
      'DZ23_F2A2_RESOURCE_CHECK', 'DZ23_F2A2_PRESET_GRANTS_MISMATCH', 'DZ23_F2A2_FUNCTION_UNSAFE',
      'DZ23_F2A2_FUNCTION_PRIVILEGE', 'DZ23_F2A2_FUNCTION_READS_SESSION',
    ]) {
      expect(check, code).toContain(`RAISE EXCEPTION '${code}`);
    }
    const counts = block(check, 'JOIN (VALUES', ') AS expected(preset_key, grant_count)');
    const rows = [...counts.matchAll(/\('(\w+)', (\d+)\)/gu)].map((match) => [match[1], Number(match[2])]);
    expect(rows).toEqual(presetGrantCountsAtF2A2(PRE_F3_ACCESS_RESOURCES));
    expect(quotedList(block(check, 'expected_resources text[] := ARRAY[', ']::text[]'))).toEqual([...PRE_F3_ACCESS_RESOURCES]);
  });

  it('down/ apaga as concessões da F2 antes de voltar o CHECK e a função da F1', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    const remove = down.indexOf('DELETE FROM public.access_profile_grants');
    const restore = down.indexOf('ADD CONSTRAINT access_profile_grants_resource_check');
    expect(remove).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(remove);
    expect(quotedList(block(down, 'DELETE FROM public.access_profile_grants', ';'))).toEqual([...F2_ACCESS_RESOURCES]);
    expect(resourceCheck(down)).toEqual([...F1_ACCESS_RESOURCES]);
    // A função volta exatamente como na 20261201160000 (corpo idêntico).
    const f1Body = block(f1c3, `CREATE FUNCTION ${signature}`, '$provision$;').replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
    expect(down).toContain(f1Body);
    expect(down).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(down).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });
});
