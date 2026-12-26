import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/* R27 DIN-1 (estático): migração 20261228000210 e o down/. A prova no Postgres real fica em r27-din1-devolucao-cancelada.integration.test.ts. */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261228000210_r27_devolucao_cancelada.sql';
const code = (path: string) => readFileSync(new URL(path, scriptsDir), 'utf8').replace(/\r\n/gu, '\n').split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('R27 DIN-1: migração 20261228000210 (pendências da devolução com nota cancelada)', () => {
  const up = code(NAME);
  const down = code(`down/${NAME}`);

  it('bloco padrão e guarda do papel antes de mudar', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.indexOf('DZ23_R27_DEVOLUCAO_CANCELADA_MIGRATION_ROLE')).toBeLessThan(sql.indexOf('ALTER TABLE'));
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('só amplia a lista de tipos: nenhuma linha muda e nenhum privilégio novo', () => {
    expect(up.match(/^ALTER TABLE .+$/gmu)).toEqual(['ALTER TABLE public.fin_late_facts DROP CONSTRAINT fin_late_facts_kind_check;',
      'ALTER TABLE public.fin_late_facts ADD CONSTRAINT fin_late_facts_kind_check']);
    expect(up).toContain("ARRAY['fato_atrasado'::text, 'credito_usado'::text, 'estorno_pendente'::text]");
    for (const sql of [up, down]) expect(sql).not.toMatch(/^\s*(?:UPDATE|DELETE|TRUNCATE|DROP TABLE|GRANT)\b/imu);
  });

  it('down: confere a transação e os dados antes de mudar', () => {
    const order = ['DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS', 'DROP CONSTRAINT'].map((piece) => down.indexOf(piece));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});
