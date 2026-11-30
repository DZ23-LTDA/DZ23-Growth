import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-D6f itens 2 e 5: conferência estática da migração da reserva atômica do webhook e do
 * marcador de assinatura encerrada antes de existir localmente. A semântica no banco real
 * (RLS pela chave da transação, privilégios, corrida) está em billing-d6f.integration.test.ts.
 */
const name = '20261128220000_billing_webhook_claim_subscription_tombstone.sql';
const path = new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';

describe(`migração ${name} (F0-D6f)`, () => {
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

  it('só acrescenta: nada de DROP nem de mexer em dado existente', () => {
    expect(sql).not.toMatch(/\bDROP\b/u);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE)\b/imu);
    expect(sql).toContain('ALTER TABLE public.webhook_events ADD COLUMN claimed_at timestamp with time zone;');
  });

  it('marcador com RLS forçada pela chave da transação; dz23_app só lê e insere', () => {
    expect(sql).toContain('ALTER TABLE public.billing_subscription_tombstones ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.billing_subscription_tombstones FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain("current_setting('dz23.stripe_subscription_id'::text, true)");
    expect(sql).toContain('REVOKE ALL ON TABLE public.billing_subscription_tombstones FROM PUBLIC;');
    // Privilégios padrão do migrador dariam UPDATE/DELETE: revoga tudo de dz23_app antes do GRANT.
    expect(sql).toContain('REVOKE ALL ON TABLE public.billing_subscription_tombstones FROM dz23_app;');
    expect(sql.indexOf('REVOKE ALL ON TABLE public.billing_subscription_tombstones FROM dz23_app;')).toBeLessThan(sql.indexOf('GRANT SELECT, INSERT ON TABLE public.billing_subscription_tombstones TO dz23_app;'));
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.billing_subscription_tombstones TO dz23_app;');
    expect(sql.match(/^GRANT /gmu)).toHaveLength(1);
    expect(sql).toContain("CHECK (status IN ('canceled', 'incomplete_expired'))");
    for (const check of ['DZ23_BILLING_TOMBSTONE_RLS_NOT_FORCED', 'DZ23_BILLING_TOMBSTONE_APP_MUTATION', 'DZ23_BILLING_TOMBSTONE_PUBLIC_GRANT']) {
      expect(sql).toContain(check);
    }
  });
});
