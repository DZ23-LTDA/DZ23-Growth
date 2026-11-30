import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-G2 (auditoria DeepSeek flash, item b): a conferência final da 20261128290000 não cobria
 * REFERENCES nem TRIGGER. A 290000 já foi aplicada (checksum fixo), então o reforço vem numa
 * migração NOVA: tira de novo (idempotente) toda escrita do dz23_app e de PUBLIC em plans e
 * plan_features e confere pelo privilégio EFETIVO (has_table_privilege), que também pega o que
 * vier herdado de outro papel. O efeito no banco real está em rls-coverage.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261128300000_f0g2_catalogo_somente_leitura.sql';
const path = new URL(name, scriptsDir);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';
const at = (needle: string) => sql.indexOf(needle);
const WRITE_PRIVILEGES = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];

describe(`migração ${name} (F0-G2)`, () => {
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
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE|DROP)\b/imu);
    expect(sql).not.toMatch(/\bCASCADE\b/u);
    expect(sql).not.toMatch(/^GRANT [^;]*(INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER)/imu);
  });

  it('tira toda escrita do dz23_app e de PUBLIC nas duas tabelas do catálogo, mantendo a leitura', () => {
    for (const table of ['public.plans', 'public.plan_features']) {
      expect(sql).toContain(`REVOKE ${WRITE_PRIVILEGES.join(', ')} ON TABLE ${table} FROM dz23_app;`);
      expect(sql).toContain(`REVOKE ${WRITE_PRIVILEGES.join(', ')} ON TABLE ${table} FROM PUBLIC;`);
      expect(sql).toContain(`GRANT SELECT ON TABLE ${table} TO dz23_app;`);
    }
  });

  it('a conferência final usa o privilégio efetivo e cobre os seis privilégios de escrita, falhando fechado', () => {
    const roleBlockEnd = at('$f0g2_role$;');
    const firstChange = at('REVOKE INSERT');
    const finalCheck = at('DO $f0g2_check$');
    expect(roleBlockEnd).toBeGreaterThan(-1);
    expect(roleBlockEnd).toBeLessThan(firstChange);
    expect(finalCheck).toBeGreaterThan(sql.lastIndexOf('GRANT SELECT'));
    const check = sql.slice(finalCheck);
    for (const privilege of WRITE_PRIVILEGES) {
      expect(check, privilege).toMatch(new RegExp(`has_table_privilege\\('dz23_app', [^)]*'${privilege}'\\)`, 'u'));
    }
    for (const table of ['public.plans', 'public.plan_features']) expect(check).toContain(`'${table}'`);
    expect(check.indexOf("RAISE EXCEPTION 'DZ23_F0G2_PLAN_CATALOG_STILL_WRITABLE:%'")).toBeGreaterThan(-1);
    expect(check.indexOf("RAISE EXCEPTION 'DZ23_F0G2_PLAN_CATALOG_NOT_READABLE'")).toBeGreaterThan(-1);
  });

  it('a 20261128290000 não foi alterada (checksum aplicado é fixo)', () => {
    const previous = readFileSync(new URL('20261128290000_f0g_plataforma_e_catalogo.sql', scriptsDir));
    expect(createHash('sha256').update(previous).digest('hex')).toBe('797ccd17c651ef52aa57a1e772156e183c4e880d1d461d504eb1923675100d07');
  });
});
