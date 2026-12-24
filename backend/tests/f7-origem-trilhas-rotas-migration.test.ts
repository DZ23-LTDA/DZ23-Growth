import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-FIX-SEG-3 (B1): texto da migração 20270101001830 e da reversão. O comportamento no banco está em `f7-origem-trilhas-rotas.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001830_f7_origem_trilhas_rotas.sql');
const down = read('down/20270101001830_f7_origem_trilhas_rotas.sql');
const listOf = (sql: string) => [...sql.slice(sql.indexOf('ARRAY['), sql.indexOf('];')).matchAll(/'(\w+)'/gu)].map(([, name]) => name!);

describe('F7-FIX-SEG-3: migração da origem nas trilhas das rotas', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_ORIGEM_ROTAS_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('a volta desfaz nas mesmas tabelas em que a ida mexeu, e nenhuma se repete', () => {
    expect(listOf(up)).toHaveLength(28);
    expect(new Set(listOf(up)).size).toBe(28);
    expect(listOf(down)).toEqual(listOf(up));
    for (const column of ['via_connection_id', 'via_client_name', 'via_function_key', 'via_operation_id']) {
      expect(up).toContain(`current_setting('dz23.${column}', true)`);
      expect(down).toContain(`DROP COLUMN ${column}`);
    }
  });

  it('nenhum gatilho, política, privilégio ou linha antiga muda', () => {
    expect(up).not.toMatch(/CREATE POLICY|DROP |DISABLE|UPDATE |INSERT INTO|DELETE FROM|ROW LEVEL SECURITY|GRANT |REVOKE /u);
    expect(up).toContain('NOT VALID');
  });

  it('a volta recusa fora de transação e com dado, antes de apagar qualquer coisa', () => {
    for (const guard of ['DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS']) {
      expect(down.indexOf(guard)).toBeGreaterThan(0);
      expect(down.indexOf(guard)).toBeLessThan(down.indexOf('DROP CONSTRAINT'));
    }
  });
});