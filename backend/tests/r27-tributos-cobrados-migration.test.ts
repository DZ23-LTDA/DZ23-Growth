import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FINANCE_SYSTEM_CATEGORIES, SALE_TAX_CATEGORIES } from '../api/src/finance/setup/system-categories.js';
import { DRE_GROUPS } from '../shared/src/finance.js';

/* R27-B6 (P4, estático): migração 20261228000300 e o down/. A prova no Postgres real fica em r27-titulo-e-dre.integration.test.ts. */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261228000300_r27_tributos_cobrados.sql';
const read = (path: string) => readFileSync(new URL(path, scriptsDir), 'utf8').replace(/\r\n/gu, '\n');
const code = (path: string) => read(path).split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const between = (text: string, start: string, end: string) => {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  return text.slice(from, text.indexOf(end, from) + end.length);
};
const FUNCTION = 'FUNCTION dz23_private.f4_finance_system_category(p_tenant_id';
const groupCheck = (sql: string) => between(sql, 'CONSTRAINT fin_categories_dre_group_check CHECK', '])');
const lineCheck = (sql: string) => between(sql, 'CONSTRAINT fin_dre_lines_shape_check CHECK', "(kind = 'titulo' AND dre_groups IS NULL AND category_ids IS NULL AND formula IS NULL))");

describe('R27-B6: migração 20261228000300 (impostos cobrados do cliente)', () => {
  const up = code(NAME);
  const down = code(`down/${NAME}`);
  const [cadastros, dre, fiscal] = [code('20261203000200_f3_cadastros_financeiros.sql'), code('20261203000700_f3_dre_gerencial.sql'), code('20261210001370_f4_liquidacao_e_retencoes.sql')];

  it('o grupo novo entra nas duas listas do banco, iguais à do TypeScript', () => {
    const lista = DRE_GROUPS.map((group) => `'${group}'::text`).join(', ');
    expect(groupCheck(up)).toContain(`dre_group = ANY (ARRAY[${lista}])`);
    expect(lineCheck(up)).toContain(`dre_groups <@ ARRAY[${lista}]`);
    expect(lineCheck(up)).toContain(`BETWEEN 1 AND ${DRE_GROUPS.length}`);
  });

  it('as categorias do banco são as do TypeScript: chave, nome, tipo e grupo', () => {
    const fn = between(up, FUNCTION, '$category$;');
    for (const entry of [...Object.values(FINANCE_SYSTEM_CATEGORIES), ...Object.values(SALE_TAX_CATEGORIES)]) expect(fn).toContain(`WHEN '${entry.key}' THEN '${entry.name}'`);
    expect(fn).toContain("CASE WHEN p_key IN ('cbs_ibs_cobrados', 'ipi_st_cobrados') THEN 'receita' ELSE 'despesa' END");
    expect(fn).toContain("CASE WHEN p_key IN ('impostos_retidos', 'devolucoes_notas') THEN 'deducoes' ELSE 'tributos_cobrados' END");
    expect(Object.values(SALE_TAX_CATEGORIES).filter((entry) => entry.kind === 'receita').map((entry) => entry.key)).toEqual(['cbs_ibs_cobrados', 'ipi_st_cobrados']);
  });

  it('a volta devolve as três definições vigentes, palavra por palavra', () => {
    expect(groupCheck(down)).toBe(groupCheck(cadastros));
    expect(lineCheck(down)).toBe(lineCheck(dre));
    expect(between(down, FUNCTION, '$category$;')).toBe(between(fiscal, FUNCTION, '$category$;'));
  });

  it('confere papel e dependência antes de mudar; não toca em dado; a volta recusa com o grupo em uso', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(?:UPDATE|DELETE|TRUNCATE|GRANT)\b/imu);
    }
    for (const [sql, pieces] of [[up, ['MIGRATION_ROLE', 'DEPENDENCY_MISSING', 'ALTER TABLE', 'CREATE OR REPLACE FUNCTION', 'TRIBUTOS_COBRADOS_CHECK']],
      [down, ['MIGRATION_ROLE', 'DOWN_NOT_IN_TRANSACTION', 'LOCK TABLE', 'DOWN_COM_DADOS', 'ALTER TABLE', 'CREATE OR REPLACE FUNCTION']]] as const) {
      const at = pieces.map((piece) => sql.indexOf(piece));
      expect(at.every((index) => index > 0) && at.every((index, i) => i === 0 || index > at[i - 1]!), pieces.join(' | ')).toBe(true);
    }
  });
});
