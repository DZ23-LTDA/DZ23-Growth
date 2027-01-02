import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/* R27 DIN-1 (estático): migração 20261228000220 e o down/. A prova no Postgres real fica em r27-din1-revisao.integration.test.ts e em r27-din1-trava-do-mes.integration.test.ts. */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261228000220_r27_vigencia_do_grupo_do_dre.sql';
const code = (path: string) => readFileSync(new URL(path, scriptsDir), 'utf8').replace(/\r\n/gu, '\n').split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const guard = (sql: string) => /FUNCTION dz23_private\.fin_period_pos_guard\(\)[\s\S]*?\n\$\$;/u.exec(sql)![0];

describe('R27 DIN-1: migração 20261228000220 (vigência do grupo do DRE e autor do fechamento)', () => {
  const up = code(NAME);
  const down = code(`down/${NAME}`);
  const ordered = (sql: string, pieces: string[]) => {
    const at = pieces.map((piece) => sql.indexOf(piece));
    expect(at.every((index) => index > 0), pieces.join(' | ')).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  };

  it('bloco padrão e guarda do papel antes de mudar', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    ordered(up, ['MIGRATION_ROLE', 'DEPENDENCY_MISSING', 'CREATE TABLE', 'CREATE TRIGGER', 'CREATE POLICY', 'ALTER POLICY', 'GRUPO_CHECK']);
  });

  it('o aplicativo só lê a vigência; quem grava é o gatilho, com caminho de busca fixo e sem acesso público', () => {
    expect(up.match(/^GRANT .+$/gmu)).toEqual(['GRANT SELECT ON TABLE public.fin_category_closed_groups TO dz23_app;']);
    expect(up.match(/SECURITY DEFINER/gu)).toHaveLength(1);
    expect(up).toContain('REVOKE ALL ON FUNCTION dz23_private.fin_category_closed_groups_apply() FROM PUBLIC;');
    expect(up).toContain('FORCE ROW LEVEL SECURITY');
  });

  it('não muda valor gravado: nada de UPDATE, TRUNCATE nem DROP', () => {
    expect(up).not.toMatch(/^\s*(?:UPDATE|TRUNCATE|DROP)\b/imu);
  });

  it('a função recriada parte da definição vigente: só sai o autor da lista do que pode mudar; a volta devolve a mesma', () => {
    const current = guard(code('20261228000200_r27_trava_do_mes.sql'));
    expect(guard(up)).toBe(current.replace(", 'created_by'];", '];'));
    expect(guard(down)).toBe(current);
  });

  it('down: confere papel, transação e dados antes de mudar', () => {
    ordered(down, ['MIGRATION_ROLE', 'DOWN_NOT_IN_TRANSACTION', 'LOCK TABLE', 'DOWN_COM_DADOS', 'DROP TRIGGER', 'DROP FUNCTION', 'DROP TABLE', 'ALTER POLICY', 'CREATE OR REPLACE FUNCTION']);
  });
});
