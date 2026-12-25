import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import {
  ADDED_IN_F5J2FIX,
  presetGrantCountsAtF5A1,
  presetGrantCountsWithin,
  presetGrantRowsBeforeF6,
  presetGrantRowsWithin,
} from './helpers/access-matrix-history.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-J2-FIX: migração 20261213001300_f5_catalogo_caixa_tecnico.sql (teste estático; o efeito no banco fica em
 * f5-catalogo-caixa-tecnico.integration.test.ts, banco descartável dz23_f5_j2fix).
 *   1. products [view] (sem "só os seus") nos perfis PRONTOS operador_caixa, tecnico e estoquista de todas as empresas; concessão de
 *      products já existente e diferente nesses perfis prontos → para antes de mudar qualquer coisa.
 *   2. dz23_private.provision_company_access_presets recriada com a matriz inteira de presets.ts (a da 20261213000100 +
 *      ADDED_IN_F5J2FIX), mesma validação de escopo, SECURITY DEFINER, dono, search_path e ACL.
 *   3. Bloco final: contagens, quadro inteiro dos três perfis, products de cada perfil pronto, 11 perfis, função.
 *   down/: tira as três concessões dos perfis prontos e volta a função ao corpo idêntico ao da 20261213000100.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213001300_f5_catalogo_caixa_tecnico.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const f5a1 = read(new URL('20261213000100_f5_recursos_de_acesso.sql', scriptsDir));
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

function counts(values: string) {
  return [...values.matchAll(/\('(\w+)', (\d+)\)/gu)].map((match) => [match[1], Number(match[2])]);
}

const functionOf = (source: string) => block(source, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F5_CATALOGO_CAIXA_TECNICO_MIGRATION_ROLE");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F5_CATALOGO_CAIXA_TECNICO_DEPENDENCY_MISSING");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|TRUNCATE/u);
    // Não mexe em CHECK, em outros recursos nem apaga dado: só a concessão nova e a função.
    const code = withoutComments(sql);
    expect(code).not.toMatch(/DELETE FROM|UPDATE public\.|ALTER TABLE|DROP /u);
    expect(code.match(/INSERT INTO public\.access_profile_grants/gu)).toHaveLength(2);
    // Fora da função (que regrava a matriz inteira), nada de fiscal nem de outro recurso além de products.
    const outsideFunction = code.replace(functionOf(code), '');
    expect(outsideFunction).not.toMatch(/'fiscal/u);
    expect([...outsideFunction.matchAll(/\('\w+', '(\w+)', ARRAY/gu)].map((match) => match[1]).filter((resource) => resource !== 'products'))
      .toEqual(['pos', 'inventory', 'calendar', 'inventory', 'service_orders', 'inventory', 'purchases']);
  });

  it('a concessão divergente já existente para ANTES de qualquer mudança (falha fechada, mensagem clara)', () => {
    const guard = block(sql, 'DO $f5j2fix_role$', '$f5j2fix_role$;\n');
    expect(guard).toContain("RAISE EXCEPTION 'DZ23_F5_CATALOGO_CAIXA_TECNICO_GRANT_DIVERGENTE");
    expect(guard).toContain("profile.preset_key IN ('operador_caixa', 'tecnico', 'estoquista')");
    expect(guard).toContain("grant_row.resource = 'products'");
    expect(guard).toContain("grant_row.actions IS DISTINCT FROM ARRAY['view']::text[] OR grant_row.own_only IS DISTINCT FROM false");
    expect(guard).toContain('profile.is_system');
    expect(guard).toMatch(/a migração parou sem mudar nada/u);
    expect(sql.indexOf('DO $f5j2fix_role$')).toBeLessThan(sql.indexOf('INSERT INTO public.access_profile_grants'));
  });

  it('perfis prontos ganham exatamente ADDED_IN_F5J2FIX (operador de caixa, técnico e estoquista, products só ver), sem duplicar', () => {
    const backfill = block(sql, '-- 1. Concessão products [view] nos perfis PRONTOS operador_caixa', '-- 2. ');
    expect(backfill).toMatch(/INSERT INTO public\.access_profile_grants[\s\S]*ON CONFLICT \(profile_id, resource\) DO NOTHING;/u);
    expect(backfill).toContain('WHERE profile.is_system');
    const rows = grantRows(block(backfill, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)'));
    expect(rows).toEqual(ADDED_IN_F5J2FIX.map(({ key, resource, actions, ownOnly }) => ({ key, resource, actions, ownOnly })));
    for (const row of rows) {
      const current = PRESET_PROFILES[row.key as 'operador_caixa' | 'tecnico' | 'estoquista'].grants.find((grant) => grant.resource === row.resource);
      expect({ actions: current?.actions, ownOnly: current?.ownOnly }, `${row.key}.${row.resource}`).toEqual({ actions: row.actions, ownOnly: row.ownOnly });
    }
  });

  it('a função: SECURITY DEFINER, search_path fixo, dono dz23_migrator, só dz23_app executa', () => {
    const fn = functionOf(sql);
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });

  it('a função mantém a validação de escopo da F5-A1 linha por linha (sem current_setting)', () => {
    const fn = functionOf(sql);
    expect(withoutComments(fn)).not.toContain('current_setting');
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_SCOPE_MISMATCH'");
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_INCOMPLETE'");
    expect(fn).toContain(`IF presets <> ${PRESET_PROFILE_KEYS.length} THEN`);
    const scopeCheck = (text: string) => block(text, 'IF p_tenant_id IS NULL', 'END IF;');
    expect(scopeCheck(fn)).toBe(scopeCheck(functionOf(f5a1)));
  });

  it('a matriz da função é igual a PRESET_PROFILES atual; o resto do corpo é o da F5-A1 sem tirar nem pôr', () => {
    const fn = functionOf(sql);
    const values = block(fn, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    // F6-A1: a 20261221000100 trocou reports do financeiro e do contador depois; a 001300 (imutável) grava a de antes.
    expect(grantRows(values)).toEqual(presetGrantRowsBeforeF6(ACCESS_RESOURCES));
    const names = [...block(fn, 'FROM (VALUES', ') AS preset(preset_key, name)').matchAll(/\('(\w+)', '([^']+)'\)/gu)].map((match) => [match[1], match[2]]);
    expect(names).toEqual(PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].name]));
    // Tirando as três linhas novas, o corpo é exatamente o da 20261213000100 (a do estoquista é a última do VALUES: a
    // vírgula passa para a linha de antes).
    let withoutAdded = fn;
    for (const { key, resource } of ADDED_IN_F5J2FIX) {
      const row = `      ('${key}', '${resource}', ARRAY['view']::text[], false)`;
      const middle = `${row},\n`;
      const last = `,\n${row}\n  ) AS preset_grant`;
      expect(withoutAdded.includes(middle) || withoutAdded.includes(last), row).toBe(true);
      withoutAdded = withoutAdded.includes(middle) ? withoutAdded.replace(middle, '') : withoutAdded.replace(last, '\n  ) AS preset_grant');
    }
    expect(withoutAdded).toBe(functionOf(f5a1));
  });

  it('a conferência final falha fechada (contagens, quadro dos três perfis, products de cada perfil pronto, 11 perfis, função)', () => {
    const check = sql.slice(sql.indexOf('DO $f5j2fix_check$'));
    for (const code of [
      'GRANTS_MISMATCH', 'QUADRO_MISMATCH', 'PRODUCTS_MISMATCH', 'PRESETS_INCOMPLETE', 'FUNCTION_UNSAFE', 'FUNCTION_PRIVILEGE', 'FUNCTION_BODY',
    ]) {
      expect(check, code).toContain(`RAISE EXCEPTION 'DZ23_F5_CATALOGO_CAIXA_TECNICO_${code}`);
    }
    expect(counts(block(check, 'JOIN (VALUES', ') AS expected(preset_key, grant_count)'))).toEqual(presetGrantCountsWithin(ACCESS_RESOURCES));
    const quadro = grantRows(block(check, ') AS expected(preset_key, grant_count)', ') AS expected_grant(preset_key, resource, actions, own_only)'));
    expect(quadro).toEqual(presetGrantRowsWithin(ACCESS_RESOURCES).filter((row) => row.key === 'operador_caixa' || row.key === 'tecnico' || row.key === 'estoquista'));
    const products = [...block(check, 'LEFT JOIN (VALUES', ') AS expected_products(preset_key, actions, own_only)')
      .matchAll(/\('(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
      .map((match) => ({ key: match[1], resource: 'products', actions: quotedList(match[2]!), ownOnly: match[3] === 'true' }));
    expect(products).toEqual(presetGrantRowsWithin(['products']));
    expect(check).toContain('HAVING pg_catalog.count(*) <> 11');
    expect(check).toContain('function_row.proowner = v_migrator');
    expect(check).toContain("'search_path=pg_catalog' = ANY (function_row.proconfig)");
    expect(check).toMatch(/aclexplode\(function_row\.proacl\)[\s\S]*grantee <> v_app/u);
    expect(check).toContain("pg_catalog.strpos(function_row.prosrc, 'current_setting') > 0");
  });

  it('down/: guarda de papel e de transação no MESMO bloco DO, antes de qualquer mudança', () => {
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    const code = withoutComments(down);
    const guard = `${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_CATALOGO_CAIXA_TECNICO_DOWN_NOT_IN_TRANSACTION'`;
    expect(code).toContain(guard);
    expect(code.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(code.indexOf(F5_DOWN_MARKER)).toBeLessThan(code.indexOf(guard));
    expect(code.indexOf("RAISE EXCEPTION 'DZ23_F5_CATALOGO_CAIXA_TECNICO_MIGRATION_ROLE")).toBeLessThan(code.indexOf(guard));
    for (const change of ['DELETE FROM public.', 'CREATE OR REPLACE FUNCTION', 'ALTER FUNCTION']) {
      expect(code.indexOf(change), change).toBeGreaterThan(code.indexOf(guard));
    }
  });

  it('down/: tira só ADDED_IN_F5J2FIX dos perfis PRONTOS e volta a função ao corpo idêntico ao da 20261213000100', () => {
    const removal = block(down, 'DELETE FROM public.access_profile_grants AS grant_row', ';');
    expect(removal).toContain('profile.is_system');
    // F5-J2C (T1): apaga só a concessão exata que o up pôs; uma divergente faz o down parar ANTES do DELETE.
    expect(removal).toContain('AND grant_row.actions = preset_added.actions');
    expect(removal).toContain('AND grant_row.own_only = preset_added.own_only');
    const code = withoutComments(down);
    const divergent = code.indexOf("RAISE EXCEPTION 'DZ23_F5_CATALOGO_CAIXA_TECNICO_DOWN_GRANT_DIVERGENTE");
    expect(divergent).toBeGreaterThan(code.indexOf("RAISE EXCEPTION 'DZ23_F5_CATALOGO_CAIXA_TECNICO_DOWN_NOT_IN_TRANSACTION'"));
    expect(divergent).toBeLessThan(code.indexOf('DELETE FROM public.'));
    expect(grantRows(removal)).toEqual(ADDED_IN_F5J2FIX.map(({ key, resource, actions, ownOnly }) => ({ key, resource, actions, ownOnly })));
    expect(withoutComments(down).match(/DELETE FROM/gu)).toHaveLength(1);
    expect(withoutComments(down)).not.toMatch(/UPDATE public\.|ALTER TABLE|DROP /u);
    expect(down).toContain(functionOf(f5a1));
    expect(down).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(down).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(down).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });

  it('down/: conferência final falha fechada (sem products nos três, contagens da F5-A1, função = corpo da 20261213000100)', () => {
    const check = down.slice(down.indexOf('<<f5j2fix_down_check>>'));
    expect(down.indexOf('<<f5j2fix_down_check>>')).toBeGreaterThan(down.indexOf('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets'));
    for (const code of ['DOWN_LEFT', 'DOWN_GRANTS_MISMATCH', 'DOWN_FUNCTION_UNSAFE', 'DOWN_FUNCTION_PRIVILEGE', 'DOWN_FUNCTION_NOT_F5A1']) {
      expect(check, code).toContain(`RAISE EXCEPTION 'DZ23_F5_CATALOGO_CAIXA_TECNICO_${code}`);
    }
    expect(counts(block(check, 'JOIN (VALUES', ') AS expected(preset_key, grant_count)'))).toEqual(presetGrantCountsAtF5A1(ACCESS_RESOURCES));
    const body = f5a1.slice(f5a1.indexOf('AS $provision$') + 'AS $provision$'.length, f5a1.indexOf('$provision$;', f5a1.indexOf('AS $provision$')));
    expect(check).toContain(`pg_catalog.md5(function_row.prosrc) <> '${createHash('md5').update(body).digest('hex')}'`);
    expect(check).toContain("'IF presets <> 11 THEN'");
  });
});
