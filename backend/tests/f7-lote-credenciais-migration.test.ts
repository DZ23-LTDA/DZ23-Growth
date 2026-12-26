import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-LOTE-IA: texto da migração 20270101001801 e da reversão. O comportamento no banco está em `f7-lote-credenciais.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001801_f7_credenciais_de_uso.sql');
const down = read('down/20270101001801_f7_credenciais_de_uso.sql');

describe('F7-LOTE-IA: migração das credenciais', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_CREDENCIAIS_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('não dá privilégio, não mexe em política nem na trilha, e a função não fica aberta', () => {
    // Comandos no começo da linha; desligar proteção e mexer na trilha, em qualquer ponto dela.
    expect(up).not.toMatch(/^\s*(?:GRANT |CREATE POLICY|DROP POLICY|DELETE FROM)/mu);
    expect(up).not.toMatch(/\bDISABLE\b/u);
    expect(up).not.toMatch(/(?:UPDATE|INTO|TABLE) (?:ONLY )?public\.developer_api_key_audit_events/u);
    expect(up).toContain('REVOKE ALL ON FUNCTION dz23_private.developer_api_keys_guard() FROM PUBLIC;');
    expect(up).toContain("usage_kind text NOT NULL DEFAULT 'ia'");
  });

  it('a volta recusa fora de transação e com chave de sistema, antes de apagar qualquer coisa', () => {
    for (const guard of ['DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS']) {
      expect(down.indexOf(guard)).toBeGreaterThan(0);
      expect(down.indexOf(guard)).toBeLessThan(down.indexOf('DROP TRIGGER'));
    }
  });
});
