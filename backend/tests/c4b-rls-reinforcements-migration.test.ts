import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-C4b: conferência estática da migração de reforços de RLS. A semântica no banco real está em
 * c4b-rls-reinforcements.integration.test.ts e rls-coverage.integration.test.ts.
 */
const name = '20261128250000_c4b_reforcos_rls.sql';
const path = new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';

describe(`migração ${name} (F0-C4b)`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^\\/mu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
  });

  it('não mexe em dado; só derruba as três políticas FOR ALL trocadas', () => {
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE)\b/imu);
    expect([...sql.matchAll(/^DROP (\w+) (\w+)/gmu)].map((match) => `${match[1]} ${match[2]}`)).toEqual([
      'POLICY billing_onboarding_requests_app_scope',
      'POLICY auth_claim_tokens_app_token_scope',
      'POLICY auth_team_invitations_app_token_scope',
    ]);
  });

  it('toda função nova tem search_path fixo e sai de PUBLIC; GRANT só de EXECUTE para dz23_app', () => {
    const functions = [...sql.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION ([\w.]+\([^)]*\)) RETURNS[\s\S]*?\n {4}AS \$\$/gmu)];
    expect(functions.map((match) => match[1]!.replace(/\(.*$/u, '')).sort()).toEqual([
      'dz23_api.list_platform_evolution_instances', 'dz23_api.platform_ai_memory_audit_modules',
      'dz23_api.platform_ai_memory_audit_recent', 'dz23_api.platform_ai_memory_audit_summary',
      'dz23_private.assert_platform_scope', 'dz23_private.reject_tenant_scope_change',
    ]);
    for (const match of functions) {
      expect(match[0], match[1]).toMatch(/\n {4}SET search_path TO 'pg_catalog'\n/u);
      expect(sql, match[1]).toContain(`REVOKE ALL ON FUNCTION ${match[1]} FROM PUBLIC;`);
    }
    for (const grant of sql.match(/^GRANT [^\n]*$/gmu) ?? []) expect(grant).toMatch(/^GRANT ALL ON FUNCTION dz23_api\.[\w]+\([^)]*\) TO dz23_app;$/u);
    for (const name of ['list_platform_evolution_instances', 'platform_ai_memory_audit_summary', 'platform_ai_memory_audit_modules', 'platform_ai_memory_audit_recent']) {
      const body = sql.slice(sql.indexOf(`FUNCTION dz23_api.${name}(`), sql.indexOf('$$;', sql.indexOf(`FUNCTION dz23_api.${name}(`)));
      expect(body, name).toContain('PERFORM dz23_private.assert_platform_scope();');
      expect(body, name).toContain('SECURITY DEFINER');
    }
  });

  it('escrita por chave do onboarding só pela sessão do checkout; e-mail do dono só em SELECT', () => {
    const onboarding = [...sql.matchAll(/^CREATE POLICY (billing_onboarding_requests_\w+) ON public\.billing_onboarding_requests([^;]*);/gmu)];
    expect(onboarding.map((match) => match[1])).toEqual([
      'billing_onboarding_requests_app_tenant_scope', 'billing_onboarding_requests_app_key_lookup',
      'billing_onboarding_requests_app_checkout_insert', 'billing_onboarding_requests_app_checkout_update',
    ]);
    for (const [, policy, body] of onboarding) {
      if (/onboarding_owner_email|onboarding_setup_token_hash/u.test(body!)) expect(body, policy).toMatch(/^ FOR SELECT TO dz23_app/u);
    }
  });

  it('cobre os itens com checagem final que falha fechado', () => {
    for (const check of [
      'DZ23_ONBOARDING_KEY_WRITE_POLICY', 'DZ23_ACCOUNT_TOKEN_WRITE_POLICY', 'DZ23_TENANT_SCOPE_TRIGGER_MISSING',
      'DZ23_PLATFORM_FUNCTION_UNGUARDED', 'DZ23_E2E_CLEANUP_EXECUTABLE_BY_APP', 'DZ23_C4B_PRIVATE_FUNCTION_PUBLIC',
      'DZ23_PRIVILEGE_WITHOUT_POLICY',
      'DZ23_EVIDENCE_APPEND_ONLY_TRIGGER_MISSING',
    ]) {
      expect(sql).toContain(`RAISE EXCEPTION '${check}`);
    }
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.cleanup_operational_test_user(p_user_id text) FROM dz23_app;');
  });

  it('item 14: o smoke limpa o usuário E2E com o migrador, na função de public (não pelo dz23_app)', () => {
    const smoke = readFileSync(new URL('../scripts/smoke-license.ts', import.meta.url), 'utf8');
    const cleanup = smoke.slice(smoke.indexOf('async function cleanupE2eUser'), smoke.indexOf('function generatePassword'));
    expect(cleanup).toContain("config.get('DATABASE_MIGRATION_URL')");
    expect(cleanup).not.toContain("config.get('DATABASE_URL')");
    // F0-B7: o SQL da limpeza mora no módulo compartilhado (testado em smoke-license-cleanup.test.ts).
    expect(cleanup).toContain('cleanupOperationalTestUser(');
    const helper = readFileSync(new URL('../scripts/smoke-license-cleanup.ts', import.meta.url), 'utf8');
    expect(helper).toContain('FROM public.cleanup_operational_test_user($1)');
  });
});
