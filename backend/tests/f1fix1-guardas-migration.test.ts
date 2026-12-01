import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F1-FIX1: migração 20261201150000_f1fix1_guardas.sql. Teste estático (o efeito no banco real fica
 * em f1fix1-guardas.integration.test.ts, banco descartável dz23_f1_fix1).
 *
 * 1. Perfil pronto (is_system) é imutável para a aplicação: nem is_system, preset_key ou name
 *    mudam, nem as concessões dele (access_profile_grants) entram, mudam ou saem — exceto inserir
 *    concessões no perfil pronto criado NA MESMA transação (empresa nova ganhando os presets).
 * 2. company_settings: subtipo com ramo NULL é recusado (a CHECK antiga deixava passar, porque
 *    a comparação com NULL dá NULL e CHECK com NULL passa).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261201150000_f1fix1_guardas.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

describe(`migração ${name} (F1-FIX1)`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\\/mu);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|SECURITY DEFINER/u);
  });

  it('gatilho que trava is_system, preset_key e name do perfil pronto', () => {
    expect(sql).toMatch(/CREATE FUNCTION dz23_private\.guard_system_access_profile\(\) RETURNS trigger\n\s+LANGUAGE plpgsql\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('CREATE TRIGGER trg_access_profiles_system_guard BEFORE UPDATE OR DELETE ON public.access_profiles FOR EACH ROW EXECUTE FUNCTION dz23_private.guard_system_access_profile();');
    for (const column of ['is_system', 'preset_key', 'name']) {
      expect(sql).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    }
    expect(sql).toContain("'ACCESS_PROFILE_SYSTEM_IMMUTABLE'");
  });

  it('gatilho que trava as concessões do perfil pronto (só a criação na mesma transação passa)', () => {
    expect(sql).toMatch(/CREATE FUNCTION dz23_private\.guard_system_access_profile_grants\(\) RETURNS trigger\n\s+LANGUAGE plpgsql\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('CREATE TRIGGER trg_access_profile_grants_system_guard BEFORE INSERT OR UPDATE OR DELETE ON public.access_profile_grants FOR EACH ROW EXECUTE FUNCTION dz23_private.guard_system_access_profile_grants();');
    expect(sql).toContain('pg_catalog.pg_current_xact_id()::xid');
    expect(sql).toContain("'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE'");
    // Funções de gatilho sem EXECUTE para PUBLIC.
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.guard_system_access_profile() FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.guard_system_access_profile_grants() FROM PUBLIC;');
  });

  it('troca a CHECK do subtipo para recusar subtipo com ramo NULL, sem alterar a migração antiga', () => {
    expect(sql).toContain('DROP CONSTRAINT company_settings_business_subtype_check');
    expect(sql).toMatch(/ADD CONSTRAINT company_settings_business_subtype_check CHECK \(\(business_subtype IS NULL\) OR \(\(business_branch IS NOT NULL\) AND/u);
    const original = read(new URL('20261201100000_company_branch.sql', scriptsDir));
    expect(original).toContain('ADD CONSTRAINT company_settings_business_subtype_check CHECK ((business_subtype IS NULL) OR\n');
  });

  it('termina com conferência que falha fechada', () => {
    const check = sql.slice(sql.indexOf('DO $f1fix1_check$'));
    expect(check.length).toBeGreaterThan(0);
    for (const code of [
      'DZ23_F1FIX1_TRIGGER_MISSING', 'DZ23_F1FIX1_FUNCTION_UNSAFE', 'DZ23_F1FIX1_SUBTYPE_CHECK_MISSING',
      'DZ23_F1FIX1_SUBTYPE_WITHOUT_BRANCH',
    ]) {
      expect(check).toContain(code);
    }
  });

  it('tem down/ que desfaz gatilhos, funções e volta a CHECK antiga', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DROP TRIGGER trg_access_profile_grants_system_guard ON public.access_profile_grants;');
    expect(down).toContain('DROP TRIGGER trg_access_profiles_system_guard ON public.access_profiles;');
    expect(down).toContain('DROP FUNCTION dz23_private.guard_system_access_profile_grants();');
    expect(down).toContain('DROP FUNCTION dz23_private.guard_system_access_profile();');
    expect(down).toContain('ADD CONSTRAINT company_settings_business_subtype_check CHECK ((business_subtype IS NULL) OR');
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
