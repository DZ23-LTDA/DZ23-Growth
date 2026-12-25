import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import { presetGrantRowsBeforeFixPend89 } from './helpers/access-matrix-history.js';

/*
 * F6-A1: migração 20261221000100_f6_acesso_relatorios.sql (teste estático; o efeito no banco fica em
 * f6-acesso-relatorios.integration.test.ts, banco descartável dz23_f6_a1).
 *   1. Perfis PRONTOS financeiro e contador de todas as empresas: reports de [view] para [view, create, edit, delete] com
 *      "só os seus" (own_only = true). Uma linha por (perfil, recurso) — o modelo de access_profile_grants tem a chave
 *      única (profile_id, resource) —, então o "só os seus" vale para a concessão inteira; a biblioteca e a DRE (sem
 *      registro com dono) continuam abertas a view. Concessão divergente (nem a da F5 nem a nova) → para antes de mudar.
 *   2. dz23_private.provision_company_access_presets recriada com a matriz inteira de presets.ts (a da 20261213001300
 *      com as duas linhas novas), mesma validação de escopo, SECURITY DEFINER, dono dz23_migrator, search_path fixo,
 *      EXECUTE só para dz23_app.
 *   3. Sem recurso novo: o CHECK de recursos (e qualquer outra estrutura) não muda.
 *   down/: devolve [view] sem "só os seus" SÓ onde a linha ainda é exatamente a que o up gravou; função volta ao corpo
 *   idêntico ao da 20261213001300.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261221000100_f6_acesso_relatorios.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(NAME, scriptsDir));
const down = read(new URL(`down/${NAME}`, scriptsDir));
const f5 = read(new URL('20261213001300_f5_catalogo_caixa_tecnico.sql', scriptsDir));
const signature = 'dz23_private.provision_company_access_presets(p_tenant_id text, p_company_id text)';

const DOWN_MARKER = "SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);";
const DOWN_GUARD = "IF pg_catalog.txid_current_if_assigned() IS NULL\n     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN";

const OLD = ['view'];
const NEW = ['view', 'create', 'edit', 'delete'];
const CHANGED = [
  { key: 'financeiro', resource: 'reports', actions: NEW, ownOnly: true },
  { key: 'contador', resource: 'reports', actions: NEW, ownOnly: true },
];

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

// FIX-PEND-89: a 20261222000300 mudou service_orders do atendente depois desta migração (imutável); a matriz dela é a de antes.
const currentRows = () => presetGrantRowsBeforeFixPend89(ACCESS_RESOURCES);
const currentCounts = () => PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].grants.length]);
const functionOf = (source: string) => block(source, `CREATE OR REPLACE FUNCTION ${signature}`, '$provision$;');
const bodyOf = (source: string) => {
  const start = source.indexOf('AS $provision$') + 'AS $provision$'.length;
  return source.slice(start, source.indexOf('$provision$;', start));
};
const oldRow = (key: string) => `      ('${key}', 'reports', ARRAY['view']::text[], false),`;
const newRow = (key: string) => `      ('${key}', 'reports', ARRAY['view', 'create', 'edit', 'delete']::text[], true),`;

describe(`migração ${NAME}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_MIGRATION_ROLE");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_DEPENDENCY_MISSING");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|TRUNCATE|SECURITY INVOKER/u);
  });

  it('a migração não muda o CHECK de recursos (sem recurso novo, sem estrutura nova, sem apagar dado)', () => {
    const code = withoutComments(sql);
    expect(code).not.toMatch(/ALTER TABLE|CONSTRAINT|CREATE TABLE|DROP |DELETE FROM/u);
    expect(code).not.toContain('access_profile_grants_resource_check');
    // Só um UPDATE (a troca de reports) e o INSERT da própria função de provisionamento.
    expect(code.match(/UPDATE public\./gu)).toHaveLength(1);
    expect(code.match(/INSERT INTO public\.access_profile_grants/gu)).toHaveLength(1);
    // Fora da função (que regrava a matriz inteira), nenhum perfil novo e nenhum recurso além de reports.
    const outside = code.replace(functionOf(code), '');
    expect(outside).not.toMatch(/INSERT INTO/u);
    expect([...outside.matchAll(/\('\w+', '(\w+)', ARRAY/gu)].map((match) => match[1]).every((resource) => resource === 'reports')).toBe(true);
  });

  it('concessão divergente já existente para ANTES de qualquer mudança (falha fechada, mensagem clara)', () => {
    // `$<prefixo>_role$` é a convenção das migrações do projeto (158 blocos): o bloco de abertura com papel, dependências e
    // guardas antes de mudar algo, par do `$<prefixo>_check$` do fim. A migração não é renomeada (checksum já aplicado).
    const guard = block(sql, 'DO $f6a1_role$', '$f6a1_role$;\n');
    expect(guard).toContain("RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_GRANT_DIVERGENTE");
    expect(guard).toContain("profile.preset_key IN ('financeiro', 'contador')");
    expect(guard).toContain("grant_row.resource = 'reports'");
    expect(guard).toContain('profile.is_system');
    // Divergente = nem a concessão da F5 ([view] sem "só os seus") nem a nova.
    expect(guard).toContain("NOT ((grant_row.actions = ARRAY['view']::text[] AND grant_row.own_only = false)");
    expect(guard).toContain("OR (grant_row.actions = ARRAY['view', 'create', 'edit', 'delete']::text[] AND grant_row.own_only = true))");
    expect(guard).toMatch(/a migração parou sem mudar nada/u);
    // Depende do último provisionamento da F5 (20261213001300).
    expect(guard).toContain("'(''estoquista'', ''products'', ARRAY[''view'']::text[], false)'");
    expect(guard).toContain("RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_DEPENDENCY_MISSING");
    expect(sql.indexOf('DO $f6a1_role$')).toBeLessThan(sql.indexOf('UPDATE public.access_profile_grants'));
  });

  it('o UPDATE muda só reports do financeiro e do contador PRONTOS, e só a linha exatamente igual à da F5', () => {
    const update = block(sql, 'UPDATE public.access_profile_grants AS grant_row', ';');
    expect(update).toContain('profile.is_system');
    expect(update).toContain("AND grant_row.resource = 'reports'");
    expect(update).toContain("AND grant_row.actions = ARRAY['view']::text[]");
    expect(update).toContain('AND grant_row.own_only = false');
    expect(grantRows(update)).toEqual(CHANGED);
    for (const row of CHANGED) {
      const current = PRESET_PROFILES[row.key as 'financeiro' | 'contador'].grants.find((item) => item.resource === row.resource);
      expect({ actions: current?.actions, ownOnly: current?.ownOnly }, row.key).toEqual({ actions: row.actions, ownOnly: row.ownOnly });
    }
  });

  it('função com search_path = pg_catalog e dono dz23_migrator; SECURITY DEFINER; só dz23_app executa', () => {
    const fn = functionOf(sql);
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });

  it('a função mantém a validação de escopo da F5 linha por linha (sem current_setting)', () => {
    const fn = functionOf(sql);
    expect(withoutComments(fn)).not.toContain('current_setting');
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_SCOPE_MISMATCH'");
    expect(fn).toContain("RAISE EXCEPTION 'ACCESS_PRESETS_INCOMPLETE'");
    expect(fn).toContain(`IF presets <> ${PRESET_PROFILE_KEYS.length} THEN`);
    const scopeCheck = (text: string) => block(text, 'IF p_tenant_id IS NULL', 'END IF;');
    expect(scopeCheck(fn)).toBe(scopeCheck(functionOf(f5)));
  });

  it('a matriz da função é igual a PRESET_PROFILES atual; o resto do corpo é o da 20261213001300 sem tirar nem pôr', () => {
    const fn = functionOf(sql);
    const values = block(fn, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    expect(grantRows(values)).toEqual(currentRows());
    const names = [...block(fn, 'FROM (VALUES', ') AS preset(preset_key, name)').matchAll(/\('(\w+)', '([^']+)'\)/gu)].map((match) => [match[1], match[2]]);
    expect(names).toEqual(PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].name]));
    // Trocando as duas linhas novas pelas da F5, o corpo é exatamente o da 20261213001300.
    let back = fn;
    for (const key of ['financeiro', 'contador']) {
      expect(back.includes(newRow(key)), key).toBe(true);
      back = back.replace(newRow(key), oldRow(key));
    }
    expect(back).toBe(functionOf(f5));
  });

  it('a conferência final falha fechada (contagens, reports de cada perfil pronto, 11 perfis, função)', () => {
    const check = sql.slice(sql.indexOf('DO $f6a1_check$'));
    for (const code of ['GRANTS_MISMATCH', 'REPORTS_MISMATCH', 'PRESETS_INCOMPLETE', 'FUNCTION_UNSAFE', 'FUNCTION_PRIVILEGE', 'FUNCTION_BODY']) {
      expect(check, code).toContain(`RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_${code}`);
    }
    expect(counts(block(check, 'JOIN (VALUES', ') AS expected(preset_key, grant_count)'))).toEqual(currentCounts());
    const reports = [...block(check, 'LEFT JOIN (VALUES', ') AS expected_reports(preset_key, actions, own_only)')
      .matchAll(/\('(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
      .map((match) => ({ key: match[1], resource: 'reports', actions: quotedList(match[2]!), ownOnly: match[3] === 'true' }));
    expect(reports).toEqual(currentRows().filter((row) => row.resource === 'reports'));
    expect(check).toContain('HAVING pg_catalog.count(*) <> 11');
    expect(check).toContain('function_row.proowner = v_migrator');
    expect(check).toContain("'search_path=pg_catalog' = ANY (function_row.proconfig)");
    expect(check).toMatch(/aclexplode\(function_row\.proacl\)[\s\S]*grantee <> v_app/u);
    expect(check).toContain("pg_catalog.strpos(function_row.prosrc, 'current_setting') > 0");
    expect(check).toContain("(''financeiro'', ''reports'', ARRAY[''view'', ''create'', ''edit'', ''delete'']::text[], true)");
    expect(check).toContain("(''contador'', ''reports'', ARRAY[''view'', ''create'', ''edit'', ''delete'']::text[], true)");
  });

  it('down/: guarda de papel e de transação no MESMO bloco DO, antes de qualquer mudança', () => {
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    const code = withoutComments(down);
    const guard = `${DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_DOWN_NOT_IN_TRANSACTION'`;
    expect(code).toContain(guard);
    expect(code.indexOf(DOWN_MARKER)).toBeGreaterThan(-1);
    expect(code.indexOf(DOWN_MARKER)).toBeLessThan(code.indexOf(guard));
    expect(code.indexOf("RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_MIGRATION_ROLE")).toBeLessThan(code.indexOf(guard));
    for (const change of ['UPDATE public.', 'CREATE OR REPLACE FUNCTION', 'ALTER FUNCTION']) {
      expect(code.indexOf(change), change).toBeGreaterThan(code.indexOf(guard));
    }
  });

  it('FIX-REV2 (REV2-D1) down/: recusa enquanto a 20261222000300 estiver APLICADA em schema_migrations (falha registrada não conta, FIX-W10), antes de qualquer mudança', () => {
    const code = withoutComments(down);
    const guard = code.indexOf("PERFORM 1 FROM public.schema_migrations WHERE filename = '20261222000300_fix_pend_89_atendente_agenda_os.sql' AND status = 'applied';");
    const refusal = code.indexOf("RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_DOWN_DEPENDENT_MIGRATION:20261222000300_fix_pend_89_atendente_agenda_os.sql: ");
    expect(guard).toBeGreaterThan(code.indexOf("RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_DOWN_NOT_IN_TRANSACTION'"));
    expect(refusal).toBeGreaterThan(guard);
    expect(refusal).toBeLessThan(code.indexOf('UPDATE public.'));
  });

  it('down/: volta só a concessão EXATA que o up gravou; divergente para antes; função = corpo da 20261213001300', () => {
    const code = withoutComments(down);
    expect(code).not.toMatch(/DELETE FROM|ALTER TABLE|DROP /u);
    // Fora da função (corpo da F5, que tem o INSERT do provisionamento), nada é inserido.
    expect(code.replace(functionOf(code), '')).not.toMatch(/INSERT INTO/u);
    const revert = block(down, 'UPDATE public.access_profile_grants AS grant_row', ';');
    expect(revert).toContain('profile.is_system');
    expect(revert).toContain("SET actions = ARRAY['view']::text[]");
    expect(revert).toContain('own_only = false');
    expect(revert).toContain("AND grant_row.actions = ARRAY['view', 'create', 'edit', 'delete']::text[]");
    expect(revert).toContain('AND grant_row.own_only = true');
    expect(revert).toContain("profile.preset_key IN ('financeiro', 'contador')");
    const divergent = code.indexOf("RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_DOWN_GRANT_DIVERGENTE");
    expect(divergent).toBeGreaterThan(code.indexOf("RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_DOWN_NOT_IN_TRANSACTION'"));
    expect(divergent).toBeLessThan(code.indexOf('UPDATE public.'));
    expect(down).toContain(functionOf(f5));
    expect(down).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(down).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(down).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
    // FIX-F6-W1 (Qwen BAIXO): no lugar do antigo `expect(OLD).toEqual(['view'])` (tautologia), confere no SQL que a
    // conferência final do down e o corpo da função devolvido exigem reports = OLD sem "só os seus" no financeiro e no contador.
    const oldSql = `ARRAY[${OLD.map((action) => `'${action}'`).join(', ')}]::text[]`;
    for (const key of ['financeiro', 'contador']) {
      expect(down, `${key}: conferência final do down`).toContain(`('${key}', ${oldSql}, false)`);
      expect(down, `${key}: corpo da função da F5`).toContain(`('${key}', 'reports', ${oldSql}, false)`);
    }
  });

  it('down/: conferência final falha fechada (reports como na F5, contagens, função = corpo da 20261213001300 por md5)', () => {
    const check = down.slice(down.indexOf('<<f6a1_down_check>>'));
    expect(down.indexOf('<<f6a1_down_check>>')).toBeGreaterThan(down.indexOf('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets'));
    for (const code of ['DOWN_REPORTS_MISMATCH', 'DOWN_GRANTS_MISMATCH', 'DOWN_FUNCTION_UNSAFE', 'DOWN_FUNCTION_PRIVILEGE', 'DOWN_FUNCTION_NOT_F5']) {
      expect(check, code).toContain(`RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_${code}`);
    }
    expect(counts(block(check, 'JOIN (VALUES', ') AS expected(preset_key, grant_count)'))).toEqual(currentCounts());
    const reports = [...block(check, 'LEFT JOIN (VALUES', ') AS expected_reports(preset_key, actions, own_only)')
      .matchAll(/\('(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
      .map((match) => ({ key: match[1], actions: quotedList(match[2]!), ownOnly: match[3] === 'true' }));
    expect(reports).toEqual([
      { key: 'dono', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false },
      { key: 'administrador', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false },
      { key: 'financeiro', actions: ['view'], ownOnly: false },
      { key: 'contador', actions: ['view'], ownOnly: false },
      { key: 'somente_leitura', actions: ['view'], ownOnly: false },
    ]);
    expect(check).toContain(`pg_catalog.md5(function_row.prosrc) <> '${createHash('md5').update(bodyOf(f5)).digest('hex')}'`);
    expect(check).toContain("'IF presets <> 11 THEN'");
  });
});
