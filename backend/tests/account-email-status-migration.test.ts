import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * SEG-13: migração 20261229000100_seg_email_comprovado_na_credencial.sql (teste estático). O uso da coluna no banco está em
 * account-access-ownership.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261229000100_seg_email_comprovado_na_credencial.sql';
const read = (path: string) => {
  const url = new URL(path, scriptsDir);
  if (!existsSync(url)) throw new Error(`arquivo ausente: ${url.pathname}`);
  return readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
};
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    const sql = read(name);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_SEG_EMAIL_COMPROVADO_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('só mexe na coluna nova da credencial: não toca em senha nem situação, não abre privilégio e não desliga proteção', () => {
    for (const text of [read(name), read(`down/${name}`)]) {
      expect(code(text)).not.toMatch(/DELETE FROM|INSERT INTO|TRUNCATE|DROP TABLE|GRANT |POLICY|(CREATE|ALTER) ROLE|BYPASSRLS|SECURITY DEFINER|DISABLE|NO FORCE|password_hash/u);
      expect(new Set([...code(text).matchAll(/ALTER TABLE (\S+)/gu)].map((match) => match[1]))).toEqual(new Set(['public.user_credentials']));
    }
    expect([...code(read(name)).matchAll(/UPDATE (public\.\S+) AS \w+\s+SET ([^\n]+)/gu)].map((match) => [match[1], match[2]])).toEqual([['public.user_credentials', 'email_verified = false']]);
  });

  it('o down recusa fora de transação e tira a coluna', () => {
    const down = read(`down/${name}`);
    for (const text of ['DZ23_SEG_EMAIL_COMPROVADO_DOWN_NOT_IN_TRANSACTION', 'DROP COLUMN email_verified']) expect(down).toContain(text);
  });
});
