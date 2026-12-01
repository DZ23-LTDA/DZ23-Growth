import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F1-E3: tabelas user_totp e user_totp_challenges. Conferência estática do SQL (padrão das
 * migrações para a frente); o efeito no banco real está em totp.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261201130000_user_totp.sql';
const read = (url: URL) => (existsSync(url) ? readFileSync(url, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const scope = "((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true))";

describe(`migração ${name} (F1-E3)`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE|DROP)\b/imu);
  });

  it('segredo só cifrado (bytea) e códigos de recuperação só como hash (no máximo 10)', () => {
    expect(sql).toContain('secret_encrypted bytea NOT NULL');
    expect(sql).toContain("recovery_codes_hash text[] DEFAULT '{}'::text[] NOT NULL");
    expect(sql).toContain('cardinality(recovery_codes_hash) <= 10');
    expect(sql).not.toMatch(/\bsecret text\b|\bsecret_plain\b|recovery_codes text/u);
    expect(sql).toContain("CHECK (token_hash ~ '^[0-9a-f]{64}$')");
    expect(sql).toContain('CHECK (attempts BETWEEN 0 AND 5)');
  });

  it('RLS forçado por usuário (dz23.credential_user_id) nas duas tabelas, mais a política do migrador', () => {
    for (const table of ['user_totp', 'user_totp_challenges']) {
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      for (const action of ['select', 'insert', 'update', 'delete']) {
        expect(sql).toContain(`CREATE POLICY ${table}_app_${action} ON public.${table} FOR ${action.toUpperCase()} TO dz23_app`);
      }
      expect(sql).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator`);
    }
    expect(sql.split(scope).length - 1).toBe(10); // por tabela: select, insert, update (USING e WITH CHECK) e delete
    expect([...sql.matchAll(/^CREATE POLICY /gmu)]).toHaveLength(10);
  });

  it('privilégio mínimo e conferência final que falha fechada', () => {
    for (const table of ['user_totp', 'user_totp_challenges']) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(sql).toContain(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.${table} TO dz23_app;`);
    }
    expect(sql).not.toMatch(/GRANT [^;]*(TRUNCATE|REFERENCES|TRIGGER)/u);
    for (const code of ['DZ23_USER_TOTP_PUBLIC_ACCESS', 'DZ23_USER_TOTP_APP_EXCESS', 'DZ23_USER_TOTP_APP_ACCESS_MISSING', 'DZ23_USER_TOTP_RUNTIME_ACCESS', 'DZ23_USER_TOTP_RLS_MISSING']) {
      expect(sql).toContain(code);
    }
  });

  it('down existe, roda como migrador e recusa desfazer com 2FA ligado', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DZ23_USER_TOTP_IN_USE');
    expect(down).toContain('DROP TABLE public.user_totp_challenges;');
    expect(down).toContain('DROP TABLE public.user_totp;');
    expect(down.indexOf('DROP TABLE public.user_totp_challenges;')).toBeLessThan(down.indexOf('DROP TABLE public.user_totp;'));
  });
});
