import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-FIX-K4F: texto da migração 20270101001250 e da reversão. O comportamento no banco está em `f7-fix-k4b.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001250_f7_resolver_duvida_antiga.sql');
const down = read('down/20270101001250_f7_resolver_duvida_antiga.sql');
const before = read('20270101001220_f7_guarda_pedidos.sql');
const between = (sql: string, start: string, end: string) => { const at = sql.indexOf(start); const to = sql.indexOf(end, at); expect([at, to], start).not.toContain(-1); return sql.slice(at + start.length, to); };
const guardOf = (sql: string) => between(sql, 'FUNCTION dz23_private.agent_tool_connection_operation_guard() RETURNS trigger', '$guard$;');
const purgeOf = (sql: string) => between(sql, 'FUNCTION dz23_private.connection_operations_purge(p_tenant_id text', '$purge$;');

describe('F7-FIX-K4F: migração da dúvida antiga', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_DUVIDA_ANTIGA_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(down).toContain('DZ23_F7_DUVIDA_ANTIGA_DOWN_NOT_IN_TRANSACTION');
  });

  it('não apaga linha, não encosta na trilha, não dá permissão nova, e os prazos de antes são os mesmos', () => {
    expect(up).not.toMatch(/DELETE FROM|(?:UPDATE|INTO|TABLE) (?:ONLY )?public\.agent_tool_audit_events|^GRANT /mu);
    expect(up.match(/'\d+ days'::interval/gu)).toEqual(["'90 days'::interval", "'365 days'::interval", "'90 days'::interval", "'90 days'::interval"]);
  });

  it('só acrescenta: tirando os trechos novos, o gatilho é o da migração 001220', () => {
    const added = guardOf(up).split('\n').filter((line) => !guardOf(before).includes(line)).join('\n');
    expect(added).toContain("OLD.status IN ('running', 'uncertain') AND NEW.status IN ('completed', 'failed')");
    expect(guardOf(before).split('\n').filter((line) => !guardOf(up).includes(line))).toEqual([]);
  });

  it('a volta devolve o gatilho e a limpeza da 001220 letra por letra, e apaga os motivos que ela não alcança', () => {
    expect(guardOf(down)).toBe(guardOf(before));
    expect(purgeOf(down)).toBe(purgeOf(before));
    expect(down.indexOf('SET output_envelope = NULL')).toBeLessThan(down.indexOf('CREATE OR REPLACE FUNCTION'));
  });
});
