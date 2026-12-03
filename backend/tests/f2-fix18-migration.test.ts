import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PRE_F3_ACCESS_RESOURCES, presetGrantRowsAtF2A2, presetGrantRowsBeforeF3 } from './helpers/access-matrix-history.js';

/*
 * F2-FIX18: a migração 20261202003400 (texto). O comportamento no Postgres está em
 * f2-fix18.integration.test.ts (banco descartável dz23_f2_fix18).
 *   1. perfis prontos "vendedor" perdem credit_checks; o provisionamento grava a matriz atual de presets.ts;
 *   2. ligar vendedor em documento travado sem vendedor: só venda confirmada;
 *   3. linha de venda/contrato não aponta para item ou variação excluídos;
 *   4. título do Financeiro não aponta para pessoa excluída;
 *   bloco final: confere o dono (proowner) das SECURITY DEFINER recriadas e falha fechado.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261202003400_f2_fix18_vendedor_credito_guardas.sql';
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

function quotedList(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);
}

function grantRows(values: string) {
  return [...values.matchAll(/\('(\w+)', '(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
    .map((match) => ({ key: match[1], resource: match[2], actions: quotedList(match[3]!), ownOnly: match[4] === 'true' }));
}

describe(`F2-FIX18: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, search_path fixo, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_FIX18_MIGRATION_ROLE");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE|DROP TABLE|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('1a: só os perfis PRONTOS "vendedor" perdem credit_checks (perfil próprio não muda)', () => {
    const removal = block(sql, 'DELETE FROM public.access_profile_grants', ';');
    expect(removal).toContain('profile.is_system');
    expect(removal).toContain("profile.preset_key = 'vendedor'");
    expect(removal).toContain("grant_row.resource = 'credit_checks'");
    // Nenhum outro DELETE na migração.
    expect(sql.match(/DELETE FROM/gu)).toHaveLength(1);
  });

  it('1b: o provisionamento grava exatamente a matriz atual de presets.ts (sem vendedor/credit_checks)', () => {
    const fn = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.provision_company_access_presets(p_tenant_id text, p_company_id text)', '$provision$;');
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/u);
    const values = block(fn, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)');
    // F3-A1: a matriz de então (antes dos recursos da F3 e da concessão nova do vendedor).
    expect(grantRows(values)).toEqual(presetGrantRowsBeforeF3(PRE_F3_ACCESS_RESOURCES));
    expect(values).not.toContain("('vendedor', 'credit_checks'");
    // A única diferença para a 20261202000100 é a linha que saiu.
    expect(presetGrantRowsAtF2A2(PRE_F3_ACCESS_RESOURCES).length - presetGrantRowsBeforeF3(PRE_F3_ACCESS_RESOURCES).length).toBe(1);
    expect(sql).toContain('ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;');
  });

  it('2: o vendedor só é LIGADO em venda confirmada travada sem vendedor', () => {
    const guard = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard()', '$guard$;');
    expect(guard).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\s+SET search_path TO 'pg_catalog'/u);
    expect(guard).toMatch(/IF OLD\.kind = 'venda' AND OLD\.status = 'confirmada'\s+AND OLD\.salesperson_id IS NULL AND NEW\.salesperson_id IS NOT NULL THEN\s+v_free := v_free \|\| ARRAY\['salesperson_id'\];/u);
    // As exceções da LGPD e da demonstração continuam.
    expect(guard).toContain("pg_catalog.current_setting('dz23.privacy_sales_redaction', true) = 'on'");
    expect(guard).toContain("pg_catalog.current_setting('dz23.demo_removal', true) = 'on'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;');
  });

  it('3: item ou variação excluídos recusados nas linhas de venda e de contrato (SECURITY INVOKER, trava da FK, nome da FK)', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.catalog_reference_alive()', '$catalog_alive$;');
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toMatch(/FROM public\.catalog_items i[\s\S]*FOR KEY SHARE;/u);
    expect(fn).toMatch(/FROM public\.catalog_item_variants v[\s\S]*FOR KEY SHARE;/u);
    expect(fn).toContain("CONSTRAINT = TG_TABLE_NAME || '_item_fkey'");
    expect(fn).toContain("CONSTRAINT = TG_TABLE_NAME || '_variant_fkey'");
    expect(fn).toContain("ERRCODE = '23503'");
    expect(sql).toContain('CREATE TRIGGER trg_sales_document_items_catalog_alive BEFORE INSERT OR UPDATE OF item_id, variant_id ON public.sales_document_items');
    expect(sql).toContain('CREATE TRIGGER trg_sales_contract_items_catalog_alive BEFORE INSERT OR UPDATE OF item_id, variant_id ON public.sales_contract_items');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.catalog_reference_alive() FROM PUBLIC;');
  });

  it('4: título do Financeiro vivo não aponta para pessoa excluída', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.finance_party_alive()', '$finance_party$;');
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn).toContain("NEW.data ->> 'partyId'");
    expect(fn).toMatch(/FROM public\.parties p[\s\S]*FOR KEY SHARE;/u);
    expect(fn).toContain("MESSAGE = 'PARTY_DELETED'");
    expect(sql).toContain("CREATE TRIGGER trg_workspace_records_finance_party_alive BEFORE INSERT OR UPDATE OF data, resource, deleted_at ON public.workspace_records\n  FOR EACH ROW WHEN (NEW.resource = 'finance')");
  });

  it('bloco final falha fechado e confere o dono (proowner) das SECURITY DEFINER recriadas', () => {
    const check = block(sql, 'DO $f2_fix18_check$', '$f2_fix18_check$;');
    expect(check).toContain('p.proowner = v_migrator');
    expect(check).toMatch(/'dz23_private\.provision_company_access_presets\(text, text\)',\s+'dz23_private\.sales_document_guard\(\)'/u);
    for (const code of ['DZ23_F2_FIX18_PRESET', 'DZ23_F2_FIX18_GUARD', 'DZ23_F2_FIX18_FUNCTION_OWNER', 'DZ23_F2_FIX18_FUNCTION_PUBLIC',
      'DZ23_F2_FIX18_FUNCTION_GRANT', 'DZ23_F2_FIX18_TRIGGER_MISSING']) {
      expect(check, code).toContain(`RAISE EXCEPTION '${code}`);
    }
  });

  it('down: volta o guarda da FIX16, o provisionamento da 000100, a concessão do vendedor e tira os gatilhos', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DROP TRIGGER trg_workspace_records_finance_party_alive ON public.workspace_records;');
    expect(down).toContain('DROP FUNCTION dz23_private.catalog_reference_alive();');
    expect(down).toMatch(/IF OLD\.salesperson_id IS NULL AND NEW\.salesperson_id IS NOT NULL THEN/u);
    expect(down).not.toContain("OLD.kind = 'venda' AND OLD.status = 'confirmada'");
    const fn = block(down, 'CREATE OR REPLACE FUNCTION dz23_private.provision_company_access_presets(p_tenant_id text, p_company_id text)', '$provision$;');
    expect(grantRows(block(fn, 'JOIN (VALUES', ') AS preset_grant(preset_key, resource, actions, own_only)'))).toEqual(presetGrantRowsAtF2A2(PRE_F3_ACCESS_RESOURCES));
    expect(down).toMatch(/INSERT INTO public\.access_profile_grants[\s\S]*'credit_checks', ARRAY\['view'\]::text\[\], false[\s\S]*profile\.is_system AND profile\.preset_key = 'vendedor'[\s\S]*ON CONFLICT \(profile_id, resource\) DO NOTHING;/u);
  });
});
