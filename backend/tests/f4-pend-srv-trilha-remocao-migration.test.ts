import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-PEND-SRV item 2: a migração 20261210001380 (texto) amplia a CHECK de `fiscal_audit_events.operation` com
 * `certificate_remove`. O comportamento no Postgres está em f4-pend-srv.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001380_f4_trilha_remocao_certificado.sql';
const sql = readFileSync(new URL(name, scripts), 'utf8').replace(/\r\n/gu, '\n');
const down = readFileSync(new URL(`down/${name}`, scripts), 'utf8').replace(/\r\n/gu, '\n');

const BASE = "'issue'::text, 'consult'::text, 'cancel'::text, 'certificate_upload'::text, 'import_received'::text, 'download_artifact'::text";

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_TRILHA_REMOCAO_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|INSERT INTO|DELETE FROM|UPDATE public|GRANT |CREATE (OR REPLACE )?FUNCTION/u);
  });

  it('a CHECK passa a aceitar certificate_remove e continua aceitando as operações de antes', () => {
    expect(sql).toContain('DROP CONSTRAINT fiscal_audit_events_operation_check');
    expect(sql).toContain(`CHECK ((operation = ANY (ARRAY[${BASE}, 'certificate_remove'::text])))`);
  });

  it('down/ recusa com evento de remoção gravado (a trilha é só-inserção) e volta a CHECK original', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_TRILHA_REMOCAO_DOWN_HAS_ROWS'");
    expect(down).toContain("WHERE operation = 'certificate_remove'");
    expect(down).toContain(`CHECK ((operation = ANY (ARRAY[${BASE}])))`);
  });
});
