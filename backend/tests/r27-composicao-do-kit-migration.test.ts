import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/* R27 (PEND-330), estático. No Postgres real: f6-vendas-devolucoes (a volta recusada com dado) e migration-cycle (ida, volta e ida). */
const NAME = '20261228000360_r27_composicao_do_kit_na_venda.sql';
const read = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n')
  .split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('migração 20261228000360 (composição do kit na venda)', () => {
  const up = read(NAME);
  const down = read(`down/${NAME}`);

  it('bloco padrão e guarda do papel antes de mudar; não toca em linha gravada nem em permissão', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.indexOf('DZ23_R27_KIT_NA_VENDA_MIGRATION_ROLE')).toBeGreaterThan(-1);
      expect(sql.indexOf('DZ23_R27_KIT_NA_VENDA_MIGRATION_ROLE')).toBeLessThan(sql.search(/^\s*ALTER TABLE/mu));
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(?:UPDATE|DELETE|TRUNCATE|GRANT|REVOKE)\b/imu);
    }
  });

  it('só acrescenta duas colunas nulas, sem valor padrão: a versão anterior da API continua gravando', () => {
    expect(up.match(/ADD COLUMN .+?(?=[,;])/gu)).toEqual(['ADD COLUMN kit_components jsonb', 'ADD COLUMN kept_lines text[]']);
    expect(up).not.toMatch(/NOT NULL|DEFAULT (?!;)|ROW LEVEL/u);
  });

  it('a volta recusa com dado antes de tirar as colunas, conta sem o isolamento por empresa e o religa', () => {
    const order = ['DOWN_NOT_IN_TRANSACTION', 'LOCK TABLE', 'NO FORCE ROW LEVEL SECURITY', 'kit_components IS NOT NULL', 'pos_sale_items FORCE ROW LEVEL SECURITY', 'DOWN_COM_DADOS', 'DROP COLUMN kept_lines', 'DROP COLUMN kit_components'].map((piece) => down.indexOf(piece));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});
