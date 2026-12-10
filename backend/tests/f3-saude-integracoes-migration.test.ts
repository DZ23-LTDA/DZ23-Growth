import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-F1: a migração 20261203000450 (texto). O comportamento no Postgres está em
 * f3-saude-integracoes.integration.test.ts (banco descartável dz23_f3_f1).
 *   - provider_health_checks: uma linha por (inquilino, empresa, provedor); RLS forçado, políticas por
 *     empresa (o app lê e grava só a própria), sem DELETE; privilégio mínimo;
 *   - dz23_private.f3_record_finance_worker_health: SECURITY DEFINER, dono dz23_migrator, search_path
 *     fixo, só o papel do agendador executa; confere a empresa do inquilino e conta as falhas seguidas;
 *   - bloco final que falha fechado, inclusive o dono de toda SECURITY DEFINER da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000450_f3_saude_integracoes.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const FUNCTION = 'dz23_private.f3_record_finance_worker_health(text, text, text, boolean, timestamp with time zone)';

describe(`F3-F1: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_MIGRATION_ROLE");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('tabela com chave (tenant_id, company_id, provider_id), status fechado, autoria e textos limitados', () => {
    expect(sql).toContain('CREATE TABLE public.provider_health_checks (');
    expect(sql).toContain('PRIMARY KEY (tenant_id, company_id, provider_id)');
    expect(sql).toMatch(/status = ANY \(ARRAY\['ok'::text, 'degradado'::text, 'falha'::text, 'nao_configurado'::text\]\)/u);
    expect(sql).toMatch(/provider_health_checks_author_check CHECK \(pg_catalog\.btrim\(created_by\) <> ''/u);
    expect(sql).toMatch(/pg_catalog\.char_length\(message\) <= 500/u);
    expect(sql).toMatch(/consecutive_failures >= 0/u);
  });

  it('RLS ligado e forçado, políticas por empresa da transação e do migrador; sem DELETE', () => {
    expect(sql).toContain('ALTER TABLE public.provider_health_checks ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.provider_health_checks FORCE ROW LEVEL SECURITY;');
    for (const policy of ['app_select', 'app_insert', 'app_update', 'migrator']) {
      expect(sql).toContain(`CREATE POLICY provider_health_checks_${policy} ON public.provider_health_checks`);
    }
    expect(sql).not.toContain('provider_health_checks_app_delete');
    expect(sql).toMatch(/current_setting\('dz23\.tenant_id'::text, true\)/u);
    expect(sql).toMatch(/current_setting\('dz23\.company_id'::text, true\)/u);
    expect(sql).toContain('REVOKE ALL ON TABLE public.provider_health_checks FROM PUBLIC;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.provider_health_checks TO dz23_app;');
    expect(sql).toMatch(/GRANT UPDATE \(status, checked_at, latency_ms, message, last_success_at, consecutive_failures, updated_by\) ON TABLE public\.provider_health_checks TO dz23_app;/u);
    expect(sql).not.toMatch(/GRANT[^;]*DELETE[^;]*provider_health_checks/u);
  });

  it('função do worker: SECURITY DEFINER, dono dz23_migrator, search_path fixo, só o agendador executa', () => {
    expect(sql).toContain('CREATE FUNCTION dz23_private.f3_record_finance_worker_health(');
    expect(sql).toMatch(/SECURITY DEFINER\s+SET search_path = pg_catalog/u);
    expect(sql).toContain(`ALTER FUNCTION ${FUNCTION} OWNER TO dz23_migrator;`);
    expect(sql).toContain(`REVOKE ALL ON FUNCTION ${FUNCTION} FROM PUBLIC;`);
    expect(sql).toContain(`GRANT EXECUTE ON FUNCTION ${FUNCTION} TO dz23_scheduler;`);
    expect(sql).not.toMatch(/GRANT EXECUTE ON FUNCTION dz23_private\.f3_record_finance_worker_health[^;]*dz23_app/u);
    // Confere a empresa do inquilino e não lê variáveis de sessão.
    const body = sql.slice(sql.indexOf('CREATE FUNCTION dz23_private.f3_record_finance_worker_health('), sql.indexOf(`ALTER FUNCTION ${FUNCTION}`));
    expect(body).toContain('FROM public.companies');
    expect(body).not.toContain('current_setting');
    expect(body).toContain("'worker:' || p_job");
    expect(body).toMatch(/consecutive_failures \+ 1/u);
  });

  it('bloco final falha fechado: RLS, políticas, privilégios, função e dono de toda SECURITY DEFINER', () => {
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'FUNCTION_UNSAFE', 'FUNCTION_PRIVILEGE', 'SECURITY_DEFINER_OWNER']) {
      expect(sql).toContain(`DZ23_F3_SAUDE_INTEGRACOES_${code}`);
    }
    expect(sql).toMatch(/p\.prosecdef AND n\.nspname IN \('public', 'dz23_private', 'dz23_api'\)/u);
  });

  it('down desfaz função, gatilho e tabela, como dz23_migrator', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain(`DROP FUNCTION ${FUNCTION};`);
    expect(down).toContain('DROP TABLE public.provider_health_checks;');
    expect(down).toContain('DROP FUNCTION dz23_private.provider_health_checks_touch();');
  });
});
