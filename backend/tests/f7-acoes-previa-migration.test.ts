import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-C5: texto da migração 20270101000900 e da reversão. O comportamento no banco está em `f7-acoes-previa.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101000900_f7_acoes_previa.sql');
const down = read('down/20270101000900_f7_acoes_previa.sql');

describe('F7-C5: migração da prévia das ações', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_ACOES_PREVIA_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('só acrescenta: sem valor padrão, sem apagar, sem mudar permissão nem isolamento', () => {
    expect(up).toContain('ADD COLUMN preview_envelope jsonb, ADD COLUMN preview_hash text;');
    expect(up).not.toMatch(/\b(?:DROP|DELETE|TRUNCATE|GRANT|REVOKE|POLICY|DEFAULT now|NOT NULL)\b/u);
  });

  it('o resumo é um SHA-256 e a prévia nunca fica sem ele', () => {
    expect(up).toContain("CHECK (preview_hash IS NULL OR preview_hash ~ '^[0-9a-f]{64}$'::text)");
    expect(up).toContain('CHECK ((preview_envelope IS NULL) = (preview_hash IS NULL))');
  });

  it('no fim, falha fechado se o isolamento não estiver ligado e forçado ou se a permissão for outra', () => {
    const check = up.slice(up.indexOf('DO $f7c5_check$'));
    expect(check).toContain('c.relrowsecurity AND c.relforcerowsecurity');
    expect(check).toContain('DZ23_F7_ACOES_PREVIA_RLS_MISSING');
    expect(check).toContain('DZ23_F7_ACOES_PREVIA_PRIVILEGE');
  });

  it('o down recusa fora de transação e com dado, antes de tirar qualquer coluna', () => {
    const drop = down.search(/^ALTER TABLE public\.agent_tool_operations DROP/mu);
    for (const guard of ['DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS']) {
      expect(down.indexOf(guard)).toBeGreaterThan(0);
      expect(down.indexOf(guard)).toBeLessThan(drop);
    }
    expect(down.indexOf(' FORCE ROW LEVEL SECURITY;', down.indexOf('NO FORCE') + 10)).toBeGreaterThan(0);
  });
});
