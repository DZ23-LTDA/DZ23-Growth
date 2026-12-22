import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS, type PresetProfileKey } from '../shared/src/access-control.js';
import {
  ADDED_IN_F5A1,
  CHANGED_IN_F5A1,
  F5_ACCESS_RESOURCES,
  F5_PRESET_PROFILE_KEYS,
  PRE_F5_ACCESS_RESOURCES,
  PRE_F5_PRESET_PROFILE_KEYS,
  presetGrantCountsAtF5A1,
  presetGrantRowsAtF5A1,
  presetGrantRowsBeforeFixPend89,
} from './helpers/access-matrix-history.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-A1: migração 20261213000100_f5_recursos_de_acesso.sql (teste estático; o efeito no banco fica em
 * f5-recursos-de-acesso.integration.test.ts, banco descartável dz23_f5_a1).
 *   1. O CHECK de access_profile_grants.resource passa a ser ACCESS_RESOURCES (service_orders no fim) e o de
 *      access_profiles.preset_key passa a ser PRESET_PROFILE_KEYS (operador_caixa, tecnico, estoquista no fim).
 *   2. Perfis prontos de toda empresa: as concessões da F5 dos 8 perfis antigos mudam (UPDATE só em perfil
 *      pronto); os 3 presets novos nascem (is_system) e todas as concessões da F5 entram (ON CONFLICT DO NOTHING).
 *   3. dz23_private.provision_company_access_presets é recriada com os 11 perfis e a matriz inteira, mantendo a
 *      validação da F2/F3/F4 (empresa existe e é do inquilino passado; sem current_setting).
 *   Bloco final: CHECKs, contagens, quadro da F5 de cada perfil pronto, 11 perfis por empresa, dono/search_path/ACL
 *   da função e dono de TODA SECURITY DEFINER.
 *   4. down/ tira os presets novos (membros vão para "Somente leitura"), apaga as concessões novas, devolve o que
 *      mudou e volta os CHECKs e a função da F4 (corpo idêntico ao da 20261210000100).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000100_f5_recursos_de_acesso.sql';
// FIX-F5-O1: arquivo sumido FALHA (antes devolvia '' e as asserções negativas passavam sozinhas).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const f4 = read(new URL('20261210000100_f4_recursos_de_acesso.sql', scriptsDir));
const signature = 'dz23_private.provision_company_access_presets(p_tenant_id text, p_company_id text)';
const F5_AREA = ['purchases', 'inventory', 'pos', 'calendar', 'service_orders'] as const;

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

function checkList(source: string, constraint: string, column: string): string[] {
  const pattern = new RegExp(`ADD CONSTRAINT ${constraint} CHECK \\(${column === 'preset_key' ? '\\(preset_key IS NULL\\) OR \\(preset_key IN' : 'resource IN'} \\(([^)]*)\\)\\)`, 'u');
  const match = pattern.exec(source);
  expect(match, `CHECK ${constraint}`).not.toBeNull();
  return quotedList(match![1]!);
}

function presetNames(text: string): string[][] {
  return [...text.matchAll(/\('(\w+)', '([^']+)'\)/gu)].map((match) => [match[1]!, match[2]!]);
}

/**
 * Concessões que a F5-A1 acrescenta aos perfis prontos: service_orders, ADDED_IN_F5A1 e tudo dos presets novos.
 * F5-J2-FIX: a base é a matriz como a F5-A1 gravou (sem ADDED_IN_F5J2FIX, que a 20261213001300 acrescenta).
 */
function f5Backfill() {
  const f5Resources = new Set<string>(F5_ACCESS_RESOURCES);
  const f5Keys = new Set<string>(F5_PRESET_PROFILE_KEYS);
  return presetGrantRowsAtF5A1(ACCESS_RESOURCES).filter((row) => f5Resources.has(row.resource)
    || f5Keys.has(row.key)
    || ADDED_IN_F5A1.some((added) => added.key === row.key && added.resource === row.resource));
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F5_ACESSO_MIGRATION_ROLE");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F5_ACESSO_DEPENDENCY_MISSING");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|TRUNCATE/u);
  });

  it('CHECK da migração é igual a ACCESS_RESOURCES', () => {
    expect(sql).toContain('ALTER TABLE public.access_profile_grants DROP CONSTRAINT access_profile_grants_resource_check;');
    expect(checkList(sql, 'access_profile_grants_resource_check', 'resource')).toEqual([...ACCESS_RESOURCES]);
  });

  it('CHECK de preset_key é igual a PRESET_PROFILE_KEYS (os 3 novos no fim)', () => {
    expect(sql).toContain('ALTER TABLE public.access_profiles DROP CONSTRAINT access_profiles_preset_key_check;');
    expect(checkList(sql, 'access_profiles_preset_key_check', 'preset_key')).toEqual([...PRESET_PROFILE_KEYS]);
  });

  it('perfis prontos existentes: o que muda no quadro da F5 (CHANGED_IN_F5A1), só em perfil pronto', () => {
    const update = block(sql, '-- 2a.', '-- 2b.');
    expect(update).toMatch(/UPDATE public\.access_profile_grants AS grant_row/u);
    expect(update).toContain('profile.is_system');
    expect(update).toContain('grant_row.resource = preset_change.resource');
    const values = block(update, '(VALUES', ') AS preset_change(preset_key, resource, actions, own_only)');
    expect(grantRows(values)).toEqual(CHANGED_IN_F5A1.map(({ key, resource, after }) => ({ key, resource, actions: after.actions, ownOnly: after.ownOnly })));
    for (const change of CHANGED_IN_F5A1) {
      const current = PRESET_PROFILES[change.key].grants.find((grant) => grant.resource === change.resource);
      expect({ actions: current?.actions, ownOnly: current?.ownOnly }, `${change.key}.${change.resource}`).toEqual(change.after);
    }
  });

  it('presets novos nascem em toda empresa que já tem perfis prontos, sem duplicar e sem tomar o nome de perfil próprio', () => {
    const presets = block(sql, '-- 2b.', '-- 2c.');
    expect(presets).toMatch(/INSERT INTO public\.access_profiles \(tenant_id, company_id, name, preset_key, is_system\)/u);
    expect(presets).toContain('ON CONFLICT DO NOTHING;');
    expect(presets).toMatch(/SELECT DISTINCT profile\.tenant_id, profile\.company_id\s+FROM public\.access_profiles AS profile\s+WHERE profile\.is_system/u);
    // Nome ocupado por perfil próprio: o preset nasce com o sufixo, sem renomear o perfil da empresa.
    expect(presets).toContain("|| ' (perfil pronto)'");
    expect(presetNames(block(presets, '(VALUES', ') AS preset(preset_key, name)')))
      .toEqual(F5_PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].name]));
  });

  it('perfis prontos ganham só as concessões da F5 (service_orders, ADDED_IN_F5A1 e os presets novos), sem duplicar', () => {
    const backfill = block(sql, '-- 2c.', '-- 3.');
    expect(backfill).toMatch(/INSERT INTO public\.access_profile_grants[\s\S]*ON CONFLICT \(profile_id, resource\) DO NOTHING;/u);
    expect(backfill).toContain('profile.is_system');
    const rows = grantRows(block(backfill, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)'));
    expect(rows).toEqual(f5Backfill());
    expect(rows).toContainEqual({ key: 'tecnico', resource: 'service_orders', actions: ['view', 'edit'], ownOnly: true });
    expect(rows).toContainEqual({ key: 'operador_caixa', resource: 'pos', actions: ['view', 'create', 'edit'], ownOnly: true });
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

  it('a função mantém a validação da F4: sem current_setting, empresa existe e é do inquilino passado', () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(withoutComments(fn)).not.toContain('current_setting');
    expect(fn).toMatch(/FROM public\.companies AS company\s+WHERE company\.id::text = p_company_id\s+AND company\.tenant_id = p_tenant_id/u);
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_SCOPE_MISMATCH'");
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_INCOMPLETE'");
    expect(fn).toContain(`IF presets <> ${PRESET_PROFILE_KEYS.length} THEN`);
    // A validação de escopo é a mesma da F4, linha por linha.
    const scopeCheck = (text: string) => block(text, 'IF p_tenant_id IS NULL', 'END IF;');
    const f4Fn = block(f4, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(scopeCheck(fn)).toBe(scopeCheck(f4Fn));
  });

  it(`a função grava os ${PRESET_PROFILE_KEYS.length} perfis e a matriz inteira de presets.ts`, () => {
    const fn = block(sql, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(presetNames(block(fn, 'FROM (VALUES', ') AS preset(preset_key, name)')))
      .toEqual(PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].name]));
    expect(fn).toContain("|| ' (perfil pronto)'");
    const values = block(fn, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    // F5-J2-FIX: a matriz como a F5-A1 gravou (a 20261213001300 recria a função com ADDED_IN_F5J2FIX).
    expect(grantRows(values)).toEqual(presetGrantRowsAtF5A1(ACCESS_RESOURCES));
  });

  it('a conferência final falha fechada (CHECKs, contagens, quadro da F5, 11 perfis por empresa, função, dono de toda SECURITY DEFINER)', () => {
    const check = sql.slice(sql.indexOf('DO $f5a1_check$'));
    expect(check.length).toBeGreaterThan(0);
    for (const code of [
      'DZ23_F5_ACESSO_RESOURCE_CHECK', 'DZ23_F5_ACESSO_PRESET_KEY_CHECK', 'DZ23_F5_ACESSO_PRESET_GRANTS_MISMATCH',
      'DZ23_F5_ACESSO_AREA_GRANTS_MISMATCH', 'DZ23_F5_ACESSO_PRESETS_INCOMPLETE', 'DZ23_F5_ACESSO_FUNCTION_UNSAFE',
      'DZ23_F5_ACESSO_FUNCTION_PRIVILEGE', 'DZ23_F5_ACESSO_FUNCTION_READS_SESSION', 'DZ23_F5_ACESSO_SECURITY_DEFINER_OWNER',
    ]) {
      expect(check, code).toContain(`RAISE EXCEPTION '${code}`);
    }
    const counts = block(check, 'JOIN (VALUES', ') AS expected(preset_key, grant_count)');
    const rows = [...counts.matchAll(/\('(\w+)', (\d+)\)/gu)].map((match) => [match[1], Number(match[2])]);
    expect(rows).toEqual(presetGrantCountsAtF5A1(ACCESS_RESOURCES));
    expect(quotedList(block(check, 'expected_resources text[] := ARRAY[', ']::text[]'))).toEqual([...ACCESS_RESOURCES]);
    expect(quotedList(block(check, 'expected_presets text[] := ARRAY[', ']::text[]'))).toEqual([...PRESET_PROFILE_KEYS]);
    // Quadro da F5 de cada perfil pronto igual a presets.ts (perfil sem a concessão no quadro não pode tê-la).
    const area = block(check, 'LEFT JOIN (VALUES', ') AS expected_area(preset_key, resource, actions, own_only)');
    // FIX-PEND-89: a 20261222000300 (depois desta, imutável) mudou service_orders do atendente; o quadro da F5 é o de antes.
    expect(grantRows(area)).toEqual(presetGrantRowsBeforeFixPend89(F5_AREA));
    expect(quotedList(block(check, 'CROSS JOIN (VALUES', ') AS area(resource)'))).toEqual([...F5_AREA]);
    expect(check).toContain('function_row.proowner = v_migrator');
    expect(check).toContain("'search_path=pg_catalog' = ANY (function_row.proconfig)");
    expect(check).toMatch(/aclexplode\(function_row\.proacl\)[\s\S]*grantee <> v_app/u);
    expect(check).toMatch(/p\.prosecdef AND n\.nspname IN \('public', 'dz23_private', 'dz23_api'\)\s+AND p\.proowner IS DISTINCT FROM v_migrator/u);
  });

  it('FIX-F5-O0: a conferência final olha também proconfig (search_path fixo) e ACL (nada para PUBLIC) de TODA SECURITY DEFINER', () => {
    const check = sql.slice(sql.indexOf('DO $f5a1_check$'));
    for (const code of ['DZ23_F5_ACESSO_SECURITY_DEFINER_CONFIG', 'DZ23_F5_ACESSO_SECURITY_DEFINER_ACL']) {
      expect(check, code).toContain(`RAISE EXCEPTION '${code}`);
    }
    const config = block(check, '-- Toda SECURITY DEFINER: search_path fixo', "RAISE EXCEPTION 'DZ23_F5_ACESSO_SECURITY_DEFINER_CONFIG");
    expect(config).toMatch(/p\.prosecdef AND n\.nspname IN \('public', 'dz23_private', 'dz23_api'\)/u);
    // FIX-F5-O1: exatamente pg_catalog (ou pg_catalog, pg_temp); o prefixo aceitava 'pg_catalog, public' e afins.
    expect(config).toContain("config.setting IN ('search_path=pg_catalog', 'search_path=pg_catalog, pg_temp')");
    expect(config).not.toContain('LIKE');
    const acl = block(check, '-- Toda SECURITY DEFINER: ACL explícita', "RAISE EXCEPTION 'DZ23_F5_ACESSO_SECURITY_DEFINER_ACL");
    expect(acl).toMatch(/p\.prosecdef AND n\.nspname IN \('public', 'dz23_private', 'dz23_api'\)/u);
    // ACL nula = EXECUTE padrão para PUBLIC; grantee 0 = PUBLIC.
    expect(acl).toContain('p.proacl IS NULL');
    expect(acl).toMatch(/aclexplode\(p\.proacl\) AS acl WHERE acl\.grantee = 0/u);
  });

  it('FIX-F5-O1: as 3 SECURITY DEFINER antigas com search_path "pg_catalog, public" passam a pg_catalog (antes do portão) e o down devolve', () => {
    const code = withoutComments(sql);
    const downCode = withoutComments(down);
    for (const fn of ['public.record_workspace_activity()', 'dz23_private.list_active_automation_scopes()', 'public.create_provisioning_tenant(uuid, text, text)']) {
      const up = code.indexOf(`ALTER FUNCTION ${fn} SET search_path TO 'pg_catalog';`);
      expect(up, fn).toBeGreaterThan(-1);
      expect(up, fn).toBeLessThan(code.indexOf('DO $f5a1_check$'));
      expect(downCode, fn).toContain(`ALTER FUNCTION ${fn} SET search_path TO 'pg_catalog', 'public';`);
    }
  });

  it('FIX-F5-O1: down/ recusa fora de transação explícita ANTES de mudar qualquer coisa', () => {
    const code = withoutComments(down);
    // FIX-F5-O2 (item 9): guarda sem relógio — o marcador da transação vem antes e a condição confere a mesma transação.
    const guard = `${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_ACESSO_DOWN_NOT_IN_TRANSACTION'`;
    expect(code).toContain(guard);
    expect(code).not.toContain('transaction_timestamp');
    const at = code.indexOf(guard);
    expect(code.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(code.indexOf(F5_DOWN_MARKER)).toBeLessThan(at);
    for (const change of ['UPDATE public.', 'DELETE FROM public.', 'ALTER TABLE public.', 'CREATE OR REPLACE FUNCTION', 'DROP ']) {
      const first = code.indexOf(change);
      if (first !== -1) expect(first, change).toBeGreaterThan(at);
    }
    expect(code.indexOf('UPDATE public.')).toBeGreaterThan(-1);
  });

  it('FIX-F5-O0: down/ confere ANTES de mudar qualquer coisa que toda pessoa com preset novo tem para onde ir (mensagem clara)', () => {
    const guard = down.indexOf('DZ23_F5_ACESSO_DOWN_SEM_SOMENTE_LEITURA');
    expect(guard).toBeGreaterThan(-1);
    // A conferência vem antes de qualquer UPDATE/DELETE/ALTER (aborta sem mudar nada; antes era um 23503 obscuro no DELETE).
    const firstWrite = Math.min(...['UPDATE public.', 'DELETE FROM public.', 'ALTER TABLE public.']
      .map((statement) => withoutComments(down).indexOf(statement)).filter((index) => index >= 0));
    expect(withoutComments(down).indexOf('DZ23_F5_ACESSO_DOWN_SEM_SOMENTE_LEITURA')).toBeLessThan(firstWrite);
    const guardBlock = block(down, '<<f5a1_down_guard>>', 'END f5a1_down_guard;');
    expect(guardBlock).toContain("fallback.preset_key = 'somente_leitura'");
    expect(guardBlock).toContain("profile.preset_key IN ('operador_caixa', 'tecnico', 'estoquista')");
    expect(guardBlock).toMatch(/a reversão parou sem mudar nada/u);
    expect(guardBlock).toMatch(/HINT = '[^']*Somente leitura/u);
  });

  it('FIX-F5-O0: down/ termina com conferência falha fechada (CHECKs da F4 com 31 recursos e 8 presets, nada da F5, função igual à da F4)', () => {
    const check = down.slice(down.indexOf('<<f5a1_down_check>>'));
    expect(down.indexOf('<<f5a1_down_check>>')).toBeGreaterThan(down.indexOf('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets'));
    for (const code of [
      'DZ23_F5_ACESSO_DOWN_RESOURCE_CHECK', 'DZ23_F5_ACESSO_DOWN_PRESET_KEY_CHECK', 'DZ23_F5_ACESSO_DOWN_F5_LEFT',
      'DZ23_F5_ACESSO_DOWN_FUNCTION_UNSAFE', 'DZ23_F5_ACESSO_DOWN_FUNCTION_PRIVILEGE', 'DZ23_F5_ACESSO_DOWN_FUNCTION_NOT_F4',
    ]) {
      expect(check, code).toContain(`RAISE EXCEPTION '${code}`);
    }
    const resources = quotedList(block(check, 'expected_resources text[] := ARRAY[', ']::text[]'));
    expect(resources).toEqual([...PRE_F5_ACCESS_RESOURCES]);
    expect(resources).toHaveLength(31);
    const presets = quotedList(block(check, 'expected_presets text[] := ARRAY[', ']::text[]'));
    expect(presets).toEqual([...PRE_F5_PRESET_PROFILE_KEYS]);
    expect(presets).toHaveLength(8);
    // A função tem de ser a da F4: o corpo do banco (prosrc) igual ao corpo da 20261210000100, guardado no próprio down.
    expect(check).toContain('function_row.prosrc');
    const f4Source = f4.slice(f4.indexOf('AS $provision$') + 'AS $provision$'.length, f4.indexOf('$provision$;', f4.indexOf('AS $provision$')));
    expect(check).toContain(`pg_catalog.md5(function_row.prosrc) <> '${createHash('md5').update(f4Source).digest('hex')}'`);
    expect(check).toContain("'IF presets <> 8 THEN'");
    expect(check).toContain("'service_orders'");
    expect(check).toContain('function_row.proowner = v_migrator');
    expect(check).toContain("'search_path=pg_catalog' = ANY (function_row.proconfig)");
    expect(check).toMatch(/aclexplode\(function_row\.proacl\)[\s\S]*grantee <> v_app/u);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('down/ tira os presets novos (membros para "Somente leitura"), apaga as concessões novas e volta CHECKs e função da F4', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    // Membros com perfil novo vão para o "Somente leitura" pronto da mesma empresa (menor acesso) antes do DELETE.
    const moveMembers = down.indexOf('UPDATE public.company_memberships AS membership');
    const removePresets = down.indexOf('DELETE FROM public.access_profiles AS profile');
    expect(moveMembers).toBeGreaterThan(-1);
    expect(removePresets).toBeGreaterThan(moveMembers);
    expect(block(down, 'UPDATE public.company_memberships AS membership', ';')).toContain("fallback.preset_key = 'somente_leitura'");
    expect(quotedList(block(down, 'profile.preset_key IN (', ')'))).toEqual([...F5_PRESET_PROFILE_KEYS]);
    // service_orders sai de todos os perfis antes do CHECK antigo voltar.
    const removeResources = down.indexOf('DELETE FROM public.access_profile_grants WHERE resource IN');
    const restore = down.indexOf('ADD CONSTRAINT access_profile_grants_resource_check');
    expect(removeResources).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(removeResources);
    expect(quotedList(block(down, 'DELETE FROM public.access_profile_grants WHERE resource IN', ';'))).toEqual([...F5_ACCESS_RESOURCES]);
    // As concessões acrescentadas nos 8 perfis antigos saem só dos perfis PRONTOS.
    const added = block(down, '-- 3.', '-- 4.');
    expect(added).toContain('profile.is_system');
    expect(grantRows(added)).toEqual(ADDED_IN_F5A1.map(({ key, resource, actions, ownOnly }) => ({ key, resource, actions, ownOnly })));
    // O que mudou volta ao quadro da F4, só em perfil PRONTO.
    const revert = block(down, 'UPDATE public.access_profile_grants AS grant_row', ';');
    expect(revert).toContain('profile.is_system');
    const values = block(revert, '(VALUES', ') AS preset_change(preset_key, resource, actions, own_only)');
    expect(grantRows(values)).toEqual(CHANGED_IN_F5A1.map(({ key, resource, before }) => ({ key, resource, actions: before.actions, ownOnly: before.ownOnly })));
    expect(checkList(down, 'access_profile_grants_resource_check', 'resource')).toEqual([...PRE_F5_ACCESS_RESOURCES]);
    expect(checkList(down, 'access_profiles_preset_key_check', 'preset_key')).toEqual([...PRE_F5_PRESET_PROFILE_KEYS]);
    // A função volta exatamente como na 20261210000100 (corpo idêntico).
    const f4Body = block(f4, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
    expect(down).toContain(f4Body);
    expect(down).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(down).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(down).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });

  it('presets antigos (os 8) continuam com o mesmo nome; os novos não são dono', () => {
    const keys: readonly PresetProfileKey[] = PRE_F5_PRESET_PROFILE_KEYS;
    expect(keys.map((key) => PRESET_PROFILES[key].name)).toEqual([
      'Dono', 'Administrador', 'Financeiro', 'Vendedor', 'Comprador', 'Atendente', 'Contador', 'Somente leitura',
    ]);
    for (const key of F5_PRESET_PROFILE_KEYS) expect(PRESET_PROFILES[key].isOwner, key).toBe(false);
  });
});
