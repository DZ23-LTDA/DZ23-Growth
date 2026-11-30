import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-D6g itens 1 e 5: conferência estática da migração do token da reserva do webhook e do
 * marcador com status que restringe o acesso. A semântica no banco real (RLS do UPDATE,
 * privilégios por coluna, conclusão pelo token) está em billing-d6g.integration.test.ts.
 */
const name = '20261128240000_billing_webhook_claim_token_restrictive_marker.sql';
const path = new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';

describe(`migração ${name} (F0-D6g)`, () => {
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

  it('não mexe em dado existente; o único DROP é o do CHECK trocado', () => {
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE)\b/imu);
    expect(sql.match(/\bDROP\b/gu)).toHaveLength(1);
    expect(sql).toContain('DROP CONSTRAINT billing_subscription_tombstones_status_check;');
    expect(sql).toContain('ALTER TABLE public.webhook_events ADD COLUMN claim_token uuid;');
  });

  it('marcador aceita todo status; dz23_app só atualiza as colunas do status, sob a RLS da chave', () => {
    expect(sql).toContain("CHECK (status IN ('trialing', 'active', 'past_due', 'canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused'))");
    expect(sql).toContain('FOR UPDATE TO dz23_app');
    expect(sql.match(/current_setting\('dz23\.stripe_subscription_id'::text, true\)/gu)).toHaveLength(2);
    expect(sql.match(/^GRANT /gmu)).toEqual(['GRANT ']);
    expect(sql).toContain('GRANT UPDATE (status, stripe_event_id, stripe_event_created_at) ON TABLE public.billing_subscription_tombstones TO dz23_app;');
    expect(sql).not.toMatch(/GRANT[^;]*DELETE/u);
    for (const check of [
      'DZ23_BILLING_MARKER_RLS_NOT_FORCED', 'DZ23_BILLING_MARKER_APP_MUTATION', 'DZ23_BILLING_MARKER_APP_UPDATE_MISSING',
      'DZ23_BILLING_MARKER_PUBLIC_GRANT', 'DZ23_WEBHOOK_CLAIM_TOKEN_MISSING',
    ]) {
      expect(sql).toContain(check);
    }
  });
});
