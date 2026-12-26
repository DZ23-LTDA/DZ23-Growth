import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { EFFECT_EVENT } from '../api/src/database/record-guard.js';

/** F7-FIX-K4G: texto da migração 20270101001260 e da reversão. O comportamento no banco está em `f7-fix-k4b.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001260_f7_marca_do_efeito.sql');
const down = read('down/20270101001260_f7_marca_do_efeito.sql');

describe('F7-FIX-K4G: migração da marca do efeito', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_MARCA_DO_EFEITO_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(down).toContain('DZ23_F7_MARCA_DO_EFEITO_DOWN_NOT_IN_TRANSACTION');
  });

  it('só cria o índice, com a mesma marca que o servidor grava, e a volta só o tira', () => {
    const index = up.match(/^CREATE UNIQUE INDEX [^;]+;/gmu);
    expect(index).toEqual([expect.stringContaining(`WHERE action = '${EFFECT_EVENT}'`)]);
    expect(index![0]).toContain('(tenant_id, company_id, operation_id)');
    for (const sql of [up, down]) expect(sql).not.toMatch(/DELETE FROM|UPDATE public|INSERT INTO|^GRANT |^REVOKE |ALTER TABLE|CREATE (?:OR REPLACE )?FUNCTION|DROP (?:TABLE|FUNCTION|POLICY)/mu);
    expect(down.match(/^\s*DROP [^;]+;/gmu)?.map((line) => line.trim())).toEqual(['DROP INDEX public.uq_agent_tool_audit_events_effect;']);
  });
});
