import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-FIX-K4C (A6): texto da migração 20270101001230 e da reversão. O comportamento no banco está em `f7-fix-k4b.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001230_f7_fichas_desligadas.sql');
const down = read('down/20270101001230_f7_fichas_desligadas.sql');

describe('F7-FIX-K4C: migração das fichas desligadas', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_FICHAS_DESLIGADAS_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('RLS forçado; a aplicação só lê e acrescenta o caso da própria empresa, e religar não é dela', () => {
    expect(up).toContain('ALTER TABLE public.function_card_incidents FORCE ROW LEVEL SECURITY;');
    expect(up.match(/^GRANT .+;$/gmu)).toEqual(['GRANT SELECT, INSERT ON TABLE public.function_card_incidents TO dz23_app;', 'GRANT EXECUTE ON FUNCTION dz23_private.function_card_state(text, text) TO dz23_app;']);
    expect(up.match(/^CREATE POLICY \w+ ON public\.function_card_incidents FOR \w+ TO dz23_app$/gmu)).toHaveLength(2);
    expect(up).toContain('REVOKE ALL ON FUNCTION dz23_private.function_card_reopen(text, text, text) FROM dz23_app,');
    expect(up.match(/SET search_path TO 'pg_catalog'/gu)).toHaveLength(2);
  });

  it('não encosta nas migrações vizinhas; a volta recusa enquanto houver ficha desligada', () => {
    expect(up).not.toMatch(/ALTER TABLE public\.(?!function_card_incidents)/u);
    expect(down).toContain('DZ23_F7_FICHAS_DESLIGADAS_DOWN_NOT_IN_TRANSACTION');
    expect(down.indexOf('DOWN_COM_DADOS')).toBeLessThan(down.indexOf('DROP FUNCTION'));
  });
});
