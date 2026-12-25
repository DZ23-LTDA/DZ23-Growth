import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';

/*
 * FIX-PEND-89: migração 20261222000300_fix_pend_89_atendente_agenda_os.sql (teste estático; o efeito no banco fica em
 * fix-pend-89-atendente-agenda-os.integration.test.ts, banco descartável dz23_fixp89).
 *   1. Perfil PRONTO atendente de todas as empresas: service_orders de [view] para [view, edit], sem "só os seus" (agendar
 *      a OS exige service_orders.edit + calendar.create; o atendente já criava na agenda). Concessão divergente (nem a de
 *      antes nem a nova) → para antes de mudar.
 *   2. dz23_private.provision_company_access_presets recriada com a matriz inteira de presets.ts (a da 20261221000100 com a
 *      linha nova do atendente), mesma validação de escopo, SECURITY DEFINER, dono dz23_migrator, search_path fixo,
 *      EXECUTE só para dz23_app.
 *   3. Sem recurso novo nem ação nova: o CHECK de recursos (e qualquer outra estrutura) não muda.
 *   down/: devolve [view] SÓ onde a linha ainda é exatamente a que o up gravou; função volta ao corpo idêntico ao da
 *   20261221000100.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261222000300_fix_pend_89_atendente_agenda_os.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(NAME, scriptsDir));
const down = read(new URL(`down/${NAME}`, scriptsDir));
const f6a1 = read(new URL('20261221000100_f6_acesso_relatorios.sql', scriptsDir));
const signature = 'dz23_private.provision_company_access_presets(p_tenant_id text, p_company_id text)';

const DOWN_MARKER = "SELECT pg_catalog.set_config('dz23.fixp89_down_xid', pg_catalog.txid_current()::text, true);";
const DOWN_GUARD = "IF pg_catalog.txid_current_if_assigned() IS NULL\n     OR pg_catalog.current_setting('dz23.fixp89_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN";

const OLD_ROW = "      ('atendente', 'service_orders', ARRAY['view']::text[], false),";
const NEW_ROW = "      ('atendente', 'service_orders', ARRAY['view', 'edit']::text[], false),";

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

function serviceOrderRows(source: string) {
  return [...block(source, 'LEFT JOIN (VALUES', ') AS expected_orders(preset_key, actions, own_only)')
    .matchAll(/\('(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
    .map((match) => ({ key: match[1], actions: quotedList(match[2]!), ownOnly: match[3] === 'true' }));
}

const currentRows = () => PRESET_PROFILE_KEYS.flatMap((key) => PRESET_PROFILES[key].grants
  .map((grant) => ({ key, resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })));
const currentCounts = () => PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].grants.length]);
/** service_orders de cada perfil pronto que tem a concessão, na ordem de PRESET_PROFILE_KEYS. */
const currentServiceOrders = () => currentRows().filter((row) => row.resource === 'service_orders')
  .map((row) => ({ key: row.key, actions: row.actions, ownOnly: row.ownOnly }));
const functionOf = (source: string) => block(source, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
const bodyOf = (source: string) => {
  const start = source.indexOf('AS $provision$') + 'AS $provision$'.length;
  return source.slice(start, source.indexOf('$provision$;', start));
};

describe(`migração ${NAME}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_FIX_PEND_89_MIGRATION_ROLE");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_FIX_PEND_89_DEPENDENCY_MISSING");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|TRUNCATE|SECURITY INVOKER/u);
  });

  it('não muda estrutura nem apaga dado: só o UPDATE do atendente e a função de provisionamento', () => {
    const code = withoutComments(sql);
    expect(code).not.toMatch(/ALTER TABLE|CONSTRAINT|CREATE TABLE|DROP |DELETE FROM/u);
    expect(code).not.toContain('access_profile_grants_resource_check');
    expect(code.match(/UPDATE public\./gu)).toHaveLength(1);
    expect(code.match(/INSERT INTO public\.access_profile_grants/gu)).toHaveLength(1);
    const outside = code.replace(functionOf(code), '');
    expect(outside).not.toMatch(/INSERT INTO/u);
  });

  it('concessão divergente já existente para ANTES de qualquer mudança (falha fechada, mensagem clara)', () => {
    const guard = block(sql, 'DO $fixp89_role$', '$fixp89_role$;\n');
    expect(guard).toContain("RAISE EXCEPTION 'DZ23_FIX_PEND_89_GRANT_DIVERGENTE");
    expect(guard).toContain("profile.preset_key = 'atendente'");
    expect(guard).toContain("grant_row.resource = 'service_orders'");
    expect(guard).toContain('profile.is_system');
    expect(guard).toContain("NOT ((grant_row.actions = ARRAY['view']::text[] AND grant_row.own_only = false)");
    expect(guard).toContain("OR (grant_row.actions = ARRAY['view', 'edit']::text[] AND grant_row.own_only = false))");
    expect(guard).toMatch(/a migração parou sem mudar nada/u);
    // Depende do provisionamento da F6-A1 (20261221000100).
    expect(guard).toContain("'(''financeiro'', ''reports'', ARRAY[''view'', ''create'', ''edit'', ''delete'']::text[], true)'");
    expect(sql.indexOf('DO $fixp89_role$')).toBeLessThan(sql.indexOf('UPDATE public.access_profile_grants'));
  });

  it('o UPDATE muda só service_orders do atendente PRONTO, só a linha exatamente igual à de antes, para o quadro de presets.ts', () => {
    const update = block(sql, 'UPDATE public.access_profile_grants AS grant_row', ';');
    expect(update).toContain("SET actions = ARRAY['view', 'edit']::text[]");
    expect(update).toContain('own_only = false');
    expect(update).toContain('profile.is_system');
    expect(update).toContain("AND profile.preset_key = 'atendente'");
    expect(update).toContain("AND grant_row.resource = 'service_orders'");
    expect(update).toContain("AND grant_row.actions = ARRAY['view']::text[]");
    expect(update).toContain('AND grant_row.own_only = false');
    const current = PRESET_PROFILES.atendente.grants.find((grant) => grant.resource === 'service_orders');
    expect({ actions: current?.actions, ownOnly: current?.ownOnly }).toEqual({ actions: ['view', 'edit'], ownOnly: false });
  });

  it('função com search_path = pg_catalog e dono dz23_migrator; SECURITY DEFINER; só dz23_app executa', () => {
    const fn = functionOf(sql);
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });

  it('a matriz da função é igual a PRESET_PROFILES atual; o resto do corpo é o da 20261221000100 sem tirar nem pôr', () => {
    const fn = functionOf(sql);
    expect(withoutComments(fn)).not.toContain('current_setting');
    const values = block(fn, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    expect(grantRows(values)).toEqual(currentRows());
    const names = [...block(fn, 'FROM (VALUES', ') AS preset(preset_key, name)').matchAll(/\('(\w+)', '([^']+)'\)/gu)].map((match) => [match[1], match[2]]);
    expect(names).toEqual(PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].name]));
    expect(fn.split(NEW_ROW)).toHaveLength(2);
    expect(fn).not.toContain(OLD_ROW);
    // Trocando a linha nova pela de antes, o corpo é exatamente o da 20261221000100.
    expect(fn.replace(NEW_ROW, OLD_ROW)).toBe(functionOf(f6a1));
  });

  it('a conferência final falha fechada (contagens, service_orders de cada perfil pronto, 11 perfis, função)', () => {
    const check = sql.slice(sql.indexOf('DO $fixp89_check$'));
    for (const code of ['GRANTS_MISMATCH', 'SERVICE_ORDERS_MISMATCH', 'PRESETS_INCOMPLETE', 'FUNCTION_UNSAFE', 'FUNCTION_PRIVILEGE', 'FUNCTION_BODY']) {
      expect(check, code).toContain(`RAISE EXCEPTION 'DZ23_FIX_PEND_89_${code}`);
    }
    expect(counts(block(check, 'JOIN (VALUES', ') AS expected(preset_key, grant_count)'))).toEqual(currentCounts());
    expect(serviceOrderRows(check)).toEqual(currentServiceOrders());
    expect(check).toContain('HAVING pg_catalog.count(*) <> 11');
    expect(check).toContain('function_row.proowner = v_migrator');
    expect(check).toContain("'search_path=pg_catalog' = ANY (function_row.proconfig)");
    expect(check).toMatch(/aclexplode\(function_row\.proacl\)[\s\S]*grantee <> v_app/u);
    expect(check).toContain("pg_catalog.strpos(function_row.prosrc, 'current_setting') > 0");
    expect(check).toContain("(''atendente'', ''service_orders'', ARRAY[''view'', ''edit'']::text[], false)') = 0");
    expect(check).toContain("(''atendente'', ''service_orders'', ARRAY[''view'']::text[], false)') > 0");
  });

  it('down/: guarda de papel e de transação no MESMO bloco DO, antes de qualquer mudança', () => {
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    const code = withoutComments(down);
    const guard = `${DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_FIX_PEND_89_DOWN_NOT_IN_TRANSACTION'`;
    expect(code).toContain(guard);
    expect(code.indexOf(DOWN_MARKER)).toBeGreaterThan(-1);
    expect(code.indexOf(DOWN_MARKER)).toBeLessThan(code.indexOf(guard));
    expect(code.indexOf("RAISE EXCEPTION 'DZ23_FIX_PEND_89_MIGRATION_ROLE")).toBeLessThan(code.indexOf(guard));
    for (const change of ['UPDATE public.', 'CREATE OR REPLACE FUNCTION', 'ALTER FUNCTION']) {
      expect(code.indexOf(change), change).toBeGreaterThan(code.indexOf(guard));
    }
  });

  it('down/: volta só a concessão EXATA que o up gravou; divergente para antes; função = corpo da 20261221000100', () => {
    const code = withoutComments(down);
    expect(code).not.toMatch(/DELETE FROM|ALTER TABLE|DROP /u);
    expect(code.replace(functionOf(code), '')).not.toMatch(/INSERT INTO/u);
    const revert = block(down, 'UPDATE public.access_profile_grants AS grant_row', ';');
    expect(revert).toContain('profile.is_system');
    expect(revert).toContain("SET actions = ARRAY['view']::text[]");
    expect(revert).toContain('own_only = false');
    expect(revert).toContain("AND grant_row.actions = ARRAY['view', 'edit']::text[]");
    expect(revert).toContain('AND grant_row.own_only = false');
    expect(revert).toContain("AND profile.preset_key = 'atendente'");
    expect(revert).toContain("AND grant_row.resource = 'service_orders'");
    const divergent = code.indexOf("RAISE EXCEPTION 'DZ23_FIX_PEND_89_DOWN_GRANT_DIVERGENTE");
    expect(divergent).toBeGreaterThan(code.indexOf("RAISE EXCEPTION 'DZ23_FIX_PEND_89_DOWN_NOT_IN_TRANSACTION'"));
    expect(divergent).toBeLessThan(code.indexOf('UPDATE public.'));
    expect(down).toContain(functionOf(f6a1));
    expect(down).toContain(OLD_ROW);
    expect(down).not.toContain(NEW_ROW);
    expect(down).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(down).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(down).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });

  it('down/: conferência final falha fechada (service_orders como na F6-A1, contagens, função = corpo da 20261221000100 por md5)', () => {
    const check = down.slice(down.indexOf('<<fixp89_down_check>>'));
    expect(down.indexOf('<<fixp89_down_check>>')).toBeGreaterThan(down.indexOf('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets'));
    for (const code of ['DOWN_SERVICE_ORDERS_MISMATCH', 'DOWN_GRANTS_MISMATCH', 'DOWN_FUNCTION_UNSAFE', 'DOWN_FUNCTION_PRIVILEGE', 'DOWN_FUNCTION_NOT_F6A1']) {
      expect(check, code).toContain(`RAISE EXCEPTION 'DZ23_FIX_PEND_89_${code}`);
    }
    expect(counts(block(check, 'JOIN (VALUES', ') AS expected(preset_key, grant_count)'))).toEqual(currentCounts());
    // O quadro de service_orders de antes: o atual com o atendente só vendo.
    expect(serviceOrderRows(check)).toEqual(currentServiceOrders()
      .map((row) => (row.key === 'atendente' ? { ...row, actions: ['view'] } : row)));
    expect(check).toContain(`pg_catalog.md5(function_row.prosrc) <> '${createHash('md5').update(bodyOf(f6a1)).digest('hex')}'`);
    expect(check).toContain("'IF presets <> 11 THEN'");
  });
});
