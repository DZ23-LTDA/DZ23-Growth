import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-FIX-K4: texto da migração 20270101001220 e da reversão. O comportamento no banco está em `f7-fix-k4.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001220_f7_guarda_pedidos.sql');
const down = read('down/20270101001220_f7_guarda_pedidos.sql');
const guardOf = (sql: string) => sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION dz23_private.agent_tool_connection_operation_guard()'), sql.indexOf('$guard$;'));

describe('F7-FIX-K4: migração do prazo de guarda dos pedidos', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_GUARDA_PEDIDOS_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(down).toContain('DZ23_F7_GUARDA_PEDIDOS_DOWN_NOT_IN_TRANSACTION');
  });

  it('nunca apaga linha nem encosta na trilha; os prazos ficam no banco e só a aplicação chama', () => {
    expect(up).not.toMatch(/DELETE FROM|(?:UPDATE|INTO|TABLE) (?:ONLY )?public\.agent_tool_audit_events/u);
    expect(up.match(/'\d+ days'::interval/gu)).toEqual(["'90 days'::interval", "'365 days'::interval", "'90 days'::interval"]);
    expect(up.match(/^GRANT .+;$/gmu)).toEqual(['GRANT EXECUTE ON FUNCTION dz23_private.connection_operations_purge(text, text, integer) TO dz23_app;']);
    expect(up).toContain('REVOKE ALL ON FUNCTION dz23_private.connection_operations_purge(text, text, integer) FROM PUBLIC;');
  });

  it('a volta devolve o gatilho da F7-K4 letra por letra', () => {
    const k4 = read('20270101001210_f7_acoes_conexao.sql');
    const body = (sql: string) => sql.slice(sql.indexOf('BEGIN', sql.indexOf('agent_tool_connection_operation_guard() RETURNS trigger')), sql.indexOf('END;\n$', sql.indexOf('agent_tool_connection_operation_guard() RETURNS trigger')));
    expect(body(down)).toBe(body(k4));
    expect(guardOf(up)).toContain('purged_at');
  });
});
