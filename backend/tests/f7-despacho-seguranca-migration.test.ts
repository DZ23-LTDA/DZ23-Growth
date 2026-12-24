import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-FIX-SEG-K3: texto da migração 20270101001810 e da reversão. O comportamento no banco está em `f7-conexoes-permissoes.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001810_f7_despacho_seguranca.sql');
const down = read('down/20270101001810_f7_despacho_seguranca.sql');
const COLUMNS = ['via_connection_id', 'via_client_name', 'via_function_key', 'via_operation_id'];

describe('F7-FIX-SEG-K3: migração do despacho', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_DESPACHO_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('a trilha só ganha colunas vazias: nenhum privilégio, política, gatilho ou linha antiga muda', () => {
    for (const column of COLUMNS) expect(up).toMatch(new RegExp(`ADD COLUMN ${column} (?:uuid|text)[,;]`, 'u'));
    expect(up).not.toMatch(/\bGRANT\b|CREATE POLICY|DROP |DISABLE|UPDATE public\.|INSERT INTO|DELETE FROM/u);
    expect(up).toMatch(/ADD CONSTRAINT audit_trail_via_check[^;]+NOT VALID;/u);
  });

  it('no fim confere um privilégio por chamada (R-F7-74), os três gatilhos que impedem alterar a trilha e o RLS', () => {
    const check = up.slice(up.indexOf('DO $f7segk3_check$'));
    expect(check).not.toMatch(/'(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE)\s*,/u);
    for (const code of ['PRIVILEGE', 'AUDIT_GUARD_MISSING', 'RLS_MISSING']) expect(check).toContain(`DZ23_F7_DESPACHO_${code}`);
    for (const trigger of ['trg_audit_trail_a_append_only', 'trg_audit_trail_append_only', 'trg_audit_trail_no_truncate']) expect(check).toContain(trigger);
  });

  it('o down recusa fora de transação e com dado, antes de apagar qualquer coisa', () => {
    for (const guard of ['DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS']) {
      expect(down.indexOf(guard)).toBeGreaterThan(0);
      expect(down.indexOf(guard)).toBeLessThan(down.indexOf('DROP CONSTRAINT'));
    }
    for (const column of [...COLUMNS, 'request_hash']) expect(down).toContain(`DROP COLUMN ${column}`);
  });
});
