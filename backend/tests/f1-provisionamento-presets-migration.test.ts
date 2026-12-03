import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import { F1_ACCESS_RESOURCES, presetGrantRowsBeforeF3 } from './helpers/access-matrix-history.js';

/*
 * F1-C3 (decisão do coordenador após a auditoria do FIX1): migração
 * 20261201160000_f1_provisionamento_presets.sql. Teste estático; o efeito no banco real (contorno
 * com UPDATE updated_at, dentro e fora de SAVEPOINT, empresa nova) fica em
 * f1-provisionamento-presets.integration.test.ts, banco descartável dz23_f1_c3.
 *
 * 1. dz23_private.provision_company_access_presets(p_tenant_id, p_company_id): SECURITY DEFINER,
 *    search_path fixo, sem EXECUTE para PUBLIC, só dz23_app executa; idempotente; confere o escopo
 *    da transação (dz23.tenant_id/dz23.company_id) e grava os 8 perfis e as concessões de presets.ts.
 * 2. Os gatilhos deixam de usar xmin: para quem não é dono da tabela (migrador ou superusuário),
 *    qualquer INSERT/UPDATE/DELETE de concessão ou escopo de perfil pronto é recusado; a aplicação
 *    também não cria perfil marcado como pronto.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261201160000_f1_provisionamento_presets.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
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

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
  });

  it('função de provisionamento: SECURITY DEFINER, search_path fixo, só dz23_app executa', () => {
    const fn = block(sql, `CREATE FUNCTION ${signature}`, '$provision$;');
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain(`REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;`);
    expect(sql).toContain(`GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;`);
    expect(sql.match(/GRANT EXECUTE ON FUNCTION dz23_private\.provision_company_access_presets/gu)).toHaveLength(1);
  });

  it('a função confere o escopo da transação e falha se for outro', () => {
    const fn = block(sql, `CREATE FUNCTION ${signature}`, '$provision$;');
    expect(fn).toContain("pg_catalog.current_setting('dz23.tenant_id', true)");
    expect(fn).toContain("pg_catalog.current_setting('dz23.company_id', true)");
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_SCOPE_MISMATCH'");
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_INCOMPLETE'");
  });

  it('é idempotente: ON CONFLICT DO NOTHING em perfis e concessões', () => {
    const fn = block(sql, `CREATE FUNCTION ${signature}`, '$provision$;');
    expect(fn).toMatch(/INSERT INTO public\.access_profiles[\s\S]*ON CONFLICT DO NOTHING;/u);
    expect(fn).toMatch(/INSERT INTO public\.access_profile_grants[\s\S]*ON CONFLICT \(profile_id, resource\) DO NOTHING;/u);
  });

  it('grava os 8 perfis prontos com os nomes de presets.ts', () => {
    const values = block(sql, 'FROM (VALUES', ') AS preset(preset_key, name)');
    const rows = [...values.matchAll(/\('(\w+)', '([^']+)'\)/gu)].map((match) => [match[1], match[2]]);
    expect(rows).toEqual(PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].name]));
  });

  // F2-A2: a 20261202000100 recria a função com a matriz inteira; esta gravou a parte da F1.
  it('as concessões são exatamente as de presets.ts nos recursos da F1', () => {
    const values = block(sql, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    const rows = [...values.matchAll(/\('(\w+)', '(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
      .map((match) => ({ key: match[1], resource: match[2], actions: quotedList(match[3]!), ownOnly: match[4] === 'true' }));
    expect(rows).toEqual(presetGrantRowsBeforeF3(F1_ACCESS_RESOURCES));
  });

  it('gatilhos sem xmin: concessão e escopo de perfil pronto só para o dono da tabela', () => {
    const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
    expect(code).not.toContain('xmin');
    expect(code).not.toContain('pg_current_xact_id');
    const grants = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.guard_system_access_profile_grants()', '$$;');
    expect(grants).toContain('relowner');
    expect(grants).toContain("'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE'");
    const scopes = block(sql, 'CREATE FUNCTION dz23_private.guard_system_access_profile_scopes()', '$$;');
    expect(scopes).toContain('relowner');
    expect(scopes).toContain("'ACCESS_PROFILE_SYSTEM_SCOPES_IMMUTABLE'");
    expect(sql).toContain('CREATE TRIGGER trg_access_profile_scopes_system_guard BEFORE INSERT OR UPDATE OR DELETE ON public.access_profile_scopes FOR EACH ROW EXECUTE FUNCTION dz23_private.guard_system_access_profile_scopes();');
    const insert = block(sql, 'CREATE FUNCTION dz23_private.guard_system_access_profile_insert()', '$$;');
    expect(insert).toContain('NEW.is_system');
    expect(sql).toContain('CREATE TRIGGER trg_access_profiles_system_insert_guard BEFORE INSERT ON public.access_profiles FOR EACH ROW EXECUTE FUNCTION dz23_private.guard_system_access_profile_insert();');
    for (const guard of [grants, scopes, insert]) {
      expect(guard).not.toContain('SECURITY DEFINER');
    }
  });

  it('a conferência final falha fechada', () => {
    const check = sql.slice(sql.indexOf('DO $f1c3_check$'));
    for (const code of ['DZ23_F1C3_FUNCTION_UNSAFE', 'DZ23_F1C3_FUNCTION_PRIVILEGE', 'DZ23_F1C3_TRIGGER_MISSING']) {
      expect(check, code).toContain(`RAISE EXCEPTION '${code}`);
    }
  });

  it('down/ desfaz: tira a função, o gatilho de escopos e o de inserção e volta o de concessões', () => {
    expect(down).toContain('DROP FUNCTION dz23_private.provision_company_access_presets(text, text);');
    expect(down).toContain('DROP TRIGGER trg_access_profile_scopes_system_guard ON public.access_profile_scopes;');
    expect(down).toContain('DROP TRIGGER trg_access_profiles_system_insert_guard ON public.access_profiles;');
    expect(down).toContain('CREATE OR REPLACE FUNCTION dz23_private.guard_system_access_profile_grants()');
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
  });
});
