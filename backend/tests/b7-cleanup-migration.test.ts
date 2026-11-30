import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-B7: conferência estática da migração de limpeza final da Fase 0. A semântica no banco real
 * está em b7-cleanup.integration.test.ts.
 *   1. Canal mobile_app fora do CHECK chk_channel_routing_provider (o app mobile saiu).
 *   2. dz23_api.cleanup_operational_test_fixture sem EXECUTE para dz23_app (como o irmão
 *      public.cleanup_operational_test_user na C4b; o comando test-user:cleanup usa o migrador).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261128270000_b7_limpeza_final.sql';
const path = new URL(name, scriptsDir);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';

describe(`migração ${name} (F0-B7)`, () => {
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
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE)\b/imu);
  });

  it('tira mobile_app do CHECK de provedor do roteamento e falha fechado se ainda houver rota mobile_app', () => {
    expect(sql).toContain('ALTER TABLE public.channel_routing DROP CONSTRAINT chk_channel_routing_provider;');
    const added = sql.match(/ADD CONSTRAINT chk_channel_routing_provider CHECK \(([^;]*)\);/u)?.[1] ?? '';
    expect(added).toContain("'meta_whatsapp'");
    expect(added).toContain("'evolution'");
    expect(added).toContain("'web_chat'");
    expect(added).toContain("'public_api'");
    expect(added).not.toContain('mobile_app');
    expect(sql).toContain('DZ23_B7_MOBILE_APP_ROUTES_EXIST');
  });

  // F0-E1b (auditoria Codex da E1): a trava não pode depender da política channel_routing_migrator
  // para ver as linhas; o FORCE tirado para a checagem volta antes do fim e é conferido.
  it('a trava enxerga as linhas sob FORCE RLS e o FORCE volta antes do fim', () => {
    const lock = sql.indexOf('LOCK TABLE public.channel_routing IN ACCESS EXCLUSIVE MODE;');
    const noForce = sql.indexOf('ALTER TABLE public.channel_routing NO FORCE ROW LEVEL SECURITY;');
    const rowSecurityOff = sql.indexOf("SELECT pg_catalog.set_config('row_security', 'off', true);");
    const exists = sql.indexOf("EXISTS (SELECT 1 FROM public.channel_routing WHERE provider = 'mobile_app')");
    const rowSecurityDefault = sql.indexOf('SET LOCAL row_security TO DEFAULT;');
    const dropCheck = sql.indexOf('ALTER TABLE public.channel_routing DROP CONSTRAINT chk_channel_routing_provider;');
    const force = sql.indexOf('ALTER TABLE public.channel_routing FORCE ROW LEVEL SECURITY;');
    const finalCheck = sql.indexOf('DZ23_B7_CHANNEL_ROUTING_FORCE_RLS_MISSING');
    for (const position of [lock, noForce, rowSecurityOff, exists, rowSecurityDefault, dropCheck, force, finalCheck]) {
      expect(position).toBeGreaterThan(-1);
    }
    expect(lock).toBeLessThan(noForce);
    expect(noForce).toBeLessThan(rowSecurityOff);
    expect(rowSecurityOff).toBeLessThan(exists);
    expect(exists).toBeLessThan(rowSecurityDefault);
    expect(rowSecurityDefault).toBeLessThan(dropCheck);
    expect(dropCheck).toBeLessThan(force);
    expect(force).toBeLessThan(finalCheck);
    expect(sql).toMatch(/relforcerowsecurity/u);
  });

  // F0-E1b (auditoria DeepSeek da E1): mover qualquer DROP/ALTER destrutivo (ou o REVOKE) para
  // antes da trava tem de quebrar este teste.
  it('ordem: LOCK e a checagem vêm antes de todo DROP/ADD CONSTRAINT/REVOKE', () => {
    const lock = sql.indexOf('LOCK TABLE public.channel_routing IN ACCESS EXCLUSIVE MODE;');
    const check = sql.indexOf("RAISE EXCEPTION 'DZ23_B7_MOBILE_APP_ROUTES_EXIST'");
    const checkEnd = sql.indexOf('$b7_empty$;');
    expect(lock).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(lock);
    expect(checkEnd).toBeGreaterThan(check);
    const destructive = [...sql.matchAll(/^(DROP |TRUNCATE |DELETE |REVOKE |ALTER TABLE [^;]*\b(DROP|ADD|RENAME)\b)/gmu)].map((match) => match.index ?? -1);
    expect(destructive.length).toBeGreaterThanOrEqual(3);
    for (const position of destructive) expect(position).toBeGreaterThan(checkEnd);
  });

  it('revoga o EXECUTE de cleanup_operational_test_fixture do dz23_app e confere no fim', () => {
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_api.cleanup_operational_test_fixture(p_user_id text) FROM dz23_app;');
    expect(sql).toMatch(/has_function_privilege\('dz23_app', 'dz23_api\.cleanup_operational_test_fixture\(text\)', 'EXECUTE'\)/u);
    expect(sql).not.toMatch(/^GRANT /mu);
  });
});

/*
 * F0-B7 (auditoria Qwen da D8 e da D8c): lock_timeout explícito e curto nas migrações para a
 * frente. As já aplicadas (com lock_timeout = 0) não são editadas; a regra vale da B7 em diante.
 */
describe('lock_timeout nas migrações novas (F0-B7)', () => {
  it('toda migração a partir da 20261128270000 define lock_timeout curto e diferente de zero', () => {
    const files = readdirSync(scriptsDir).filter((file) => file.endsWith('.sql') && file >= '20261128270000').sort();
    expect(files).toContain(name);
    for (const file of files) {
      const text = readFileSync(new URL(file, scriptsDir), 'utf8');
      const value = text.match(/^SET LOCAL lock_timeout = '?(\d+)(ms|s)?'?;$/mu);
      expect(value, file).not.toBeNull();
      const ms = Number(value![1]) * (value![2] === 's' ? 1000 : 1);
      expect(ms, file).toBeGreaterThan(0);
      expect(ms, file).toBeLessThanOrEqual(10_000);
    }
  });
});
