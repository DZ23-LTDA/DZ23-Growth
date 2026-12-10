import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-FIX2: a migração 20261203000650 (texto). O comportamento no Postgres está em
 * charges.integration.test.ts (corrida e defesa no banco) e bank-connections.integration.test.ts (aviso
 * preso em "recebido" e state de uso único), no banco descartável dz23_f3_fix2.
 *   - fin_charges.sending_at: marca "em envio" da reconsulta de uma tentativa incerta (UPDATE só dela
 *     para o app);
 *   - índice único que recusa outra tentativa viva enquanto houver uma incerta na parcela;
 *   - provider_webhook_events.last_attempt_at + record_provider_webhook_event reabre o evento preso em
 *     "recebido" há mais de 15 min (mesmo corpo); o gatilho de guarda aceita só essa volta;
 *   - nonce do state de conexão único enquanto pendente;
 *   - bloco final que falha fechado (colunas, índices, privilégios, funções e proowner).
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000650_f3_fix2_cobrancas_concorrencia.sql';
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

describe(`F3-FIX2: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_FIX2_MIGRATION_ROLE");
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_charges') IS NULL");
    expect(sql).toContain("pg_catalog.to_regclass('public.provider_webhook_events') IS NULL");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('cobranças: marca "em envio" (sending_at) com UPDATE só dela para o app; índice que recusa tentativa viva com uma incerta na parcela', () => {
    expect(sql).toContain('ALTER TABLE public.fin_charges ADD COLUMN sending_at timestamp with time zone;');
    expect(sql).toContain('GRANT UPDATE (sending_at) ON TABLE public.fin_charges TO dz23_app;');
    expect(sql).toMatch(/CREATE UNIQUE INDEX fin_charges_one_open_attempt_per_installment ON public\.fin_charges USING btree \(tenant_id, company_id, installment_id\)\s+WHERE \(\(status = ANY \(ARRAY\['criando'::text, 'ativa'::text\]\)\) OR \(\(status = 'falhou'::text\) AND outcome_uncertain\)\);/u);
  });

  it('aviso preso em "recebido": reabre pelo mesmo corpo depois de 15 min (last_attempt_at); o guarda aceita só essa volta', () => {
    expect(sql).toContain('ALTER TABLE public.provider_webhook_events ADD COLUMN last_attempt_at timestamp with time zone;');
    const record = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.record_provider_webhook_event(p_provider text, p_event_id text, p_sha256 text)', '$record$;');
    expect(record).toContain('SECURITY DEFINER');
    expect(record).toContain('SET search_path = pg_catalog');
    expect(record).toContain("event.status = 'recebido' AND COALESCE(event.last_attempt_at, event.received_at) < pg_catalog.now() - interval '15 minutes'");
    expect(record).toContain('event.payload_sha256 = p_sha256');
    expect(record).toContain('last_attempt_at = pg_catalog.now()');
    const guard = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.provider_webhook_event_guard()', '$guard$;');
    expect(guard).toContain("(OLD.status = 'recebido' AND NEW.status = 'recebido' AND NEW.attempts = OLD.attempts + 1)");
    expect(guard).toContain('NEW.received_at IS DISTINCT FROM OLD.received_at');
    expect(guard).not.toContain('SECURITY DEFINER');
  });

  it('state de conexão: nonce único enquanto pendente', () => {
    expect(sql).toMatch(/CREATE UNIQUE INDEX fin_bank_connections_connect_nonce_key ON public\.fin_bank_connections USING btree \(connect_nonce_sha256\)\s+WHERE \(connect_nonce_sha256 IS NOT NULL\);/u);
  });

  it('bloco final falha fechado: colunas, índices, privilégio do app, funções (dono, search_path, ACL) e proowner de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3fix2_check$', '$f3fix2_check$;');
    for (const marker of ['DZ23_F3_FIX2_COLUMN_MISSING', 'DZ23_F3_FIX2_INDEX_MISSING', 'DZ23_F3_FIX2_PRIVILEGE', 'DZ23_F3_FIX2_FUNCTION_UNSAFE',
      'DZ23_F3_FIX2_FUNCTION_PRIVILEGE', 'DZ23_F3_FIX2_SECURITY_DEFINER_OWNER']) {
      expect(check, marker).toContain(marker);
    }
    expect(check).toContain('p.proowner IS DISTINCT FROM v_migrator');
    expect(check).toContain("'search_path=pg_catalog' = ANY (p.proconfig)");
  });

  it('down volta a 000600/000500 na ordem certa, como dz23_migrator', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_FIX2_MIGRATION_ROLE");
    expect(down).toContain('DROP INDEX public.fin_bank_connections_connect_nonce_key;');
    expect(down).toContain('DROP INDEX public.fin_charges_one_open_attempt_per_installment;');
    expect(down).toContain('ALTER TABLE public.fin_charges DROP COLUMN sending_at;');
    const restored = down.indexOf('CREATE OR REPLACE FUNCTION dz23_private.record_provider_webhook_event(');
    const guard = down.indexOf('CREATE OR REPLACE FUNCTION dz23_private.provider_webhook_event_guard()');
    const column = down.indexOf('ALTER TABLE public.provider_webhook_events DROP COLUMN last_attempt_at;');
    expect(restored).toBeGreaterThan(0);
    expect(guard).toBeGreaterThan(0);
    expect(column).toBeGreaterThan(Math.max(restored, guard));
    expect(down).not.toContain('last_attempt_at = ');
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
