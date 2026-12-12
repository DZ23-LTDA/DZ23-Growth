import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-FIX-O7 (item 1): a migração 20261210001345 (texto). O comportamento no Postgres está em
 * f4-fix-o7-guarda-eventos.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001345_f4_fix_guarda_eventos.sql';
const sql = readFileSync(new URL(name, scripts), 'utf8').replace(/\r\n/gu, '\n');
const down = readFileSync(new URL(`down/${name}`, scripts), 'utf8').replace(/\r\n/gu, '\n');

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_FIX_GUARDA_EVENTOS_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|INSERT INTO|DELETE FROM|UPDATE public|GRANT |CREATE (OR REPLACE )?FUNCTION/u);
  });

  it('só acrescenta a coluna nula com a CHECK de 1 a 1000 (nada de dado nem privilégio novo)', () => {
    expect(sql).toMatch(/ALTER TABLE public\.fiscal_document_events\s+ADD COLUMN provider_sequence integer;/u);
    expect(sql).toContain('CHECK ((provider_sequence IS NULL) OR (provider_sequence BETWEEN 1 AND 1000))');
  });

  it('down/ recusa com número gravado e desfaz só o que a migração fez', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_FIX_GUARDA_EVENTOS_DOWN_HAS_ROWS'");
    expect(down).toContain('WHERE provider_sequence IS NOT NULL');
    expect(down).toMatch(/DROP CONSTRAINT fiscal_document_events_provider_sequence_check;[\s\S]*DROP COLUMN provider_sequence;/u);
  });
});
