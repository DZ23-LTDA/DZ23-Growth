import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-D6e item 4: conferência estática da migração da reconciliação de falhas de leitura da
 * Stripe. A semântica no banco real (definer, quem executa, o que devolve) está em
 * billing-d6e.integration.test.ts.
 */
const name = '20261128200000_billing_snapshot_failure_reconciliation.sql';
const path = new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';
const fn = 'dz23_private.list_billing_snapshot_failures_without_subscription(timestamp with time zone, integer)';

describe(`migração ${name} (F0-D6e)`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('só cria a função de leitura: nada de DROP, nem de mexer em dado ou tabela', () => {
    expect(sql).not.toMatch(/\bDROP\b/u);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE|ALTER TABLE)\b/imu);
    expect(sql).toMatch(/LANGUAGE sql STABLE SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/u);
  });

  it('PUBLIC e dz23_app não executam; só dz23_scheduler; com checagem final no próprio banco', () => {
    expect(sql).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`);
    expect(sql).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM dz23_app;`);
    expect(sql).toContain(`GRANT EXECUTE ON FUNCTION ${fn} TO dz23_scheduler;`);
    expect(sql.match(/^GRANT /gmu)).toHaveLength(1);
    expect(sql).toContain('DZ23_BILLING_SNAPSHOT_RECONCILE_PUBLIC_EXECUTE');
    expect(sql).toContain('DZ23_BILLING_SNAPSHOT_RECONCILE_APP_EXECUTE');
  });

  it('não devolve payload nem mensagem de erro (só ids, datas e contagem)', () => {
    const returns = sql.match(/RETURNS TABLE\(([^)]*)\)/u)?.[1] ?? '';
    expect(returns).toBe('tenant_id text, company_id text, stripe_subscription_id text, first_failed_at timestamp with time zone, last_failed_at timestamp with time zone, failures bigint');
  });
});
