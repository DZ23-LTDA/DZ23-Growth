import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-D6d: conferência estática da migração que guarda a ordem dos eventos de assinatura
 * da Stripe (achado 2, Codex D6c) e tira o DELETE desnecessário de dz23_app na reserva
 * de armazenamento (achado I, Qwen D6c). O efeito no banco real roda no ciclo do banco
 * descartável (integração).
 */
const name = '20261128180000_billing_subscription_event_order.sql';
const sql = readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n');

describe(`migração ${name} (F0-D6d)`, () => {
  it('roda na transação do motor, como migrador, sem vazar configuração', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('só acrescenta a coluna (nula, sem default que reescreva a tabela) e não apaga dado', () => {
    expect(sql).toContain('ALTER TABLE public.subscriptions ADD COLUMN last_stripe_event_at timestamp with time zone;');
    expect(sql).not.toMatch(/\bDROP\b/u);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|TRUNCATE)\b/imu);
  });

  it('dz23_app perde só o DELETE na reserva de armazenamento (a aplicação nunca apaga linha)', () => {
    expect(sql).toContain('REVOKE DELETE ON TABLE public.storage_quota_reservations FROM dz23_app;');
    expect(sql).not.toMatch(/^GRANT /mu);
    expect(sql).not.toMatch(/TO PUBLIC;/u);
  });
});
