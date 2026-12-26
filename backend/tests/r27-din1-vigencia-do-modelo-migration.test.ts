import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/* R27 DIN-1 (estático): migração 20261228000230 e o down/. A prova no Postgres real fica em r27-din1-fechamento.integration.test.ts e em r27-din1-trava-do-mes.integration.test.ts. */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261228000230_r27_vigencia_do_modelo_de_dre.sql';
const code = (path: string) => readFileSync(new URL(path, scriptsDir), 'utf8').replace(/\r\n/gu, '\n').split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const guard = (sql: string) => /FUNCTION dz23_private\.fin_late_fact_guard\(\)[\s\S]*?\n\$\$;/u.exec(sql)![0];

describe('R27 DIN-1: migração 20261228000230 (vigência do modelo de DRE e pendência da linha do extrato)', () => {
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
    ordered(up, ['MIGRATION_ROLE', 'DEPENDENCY_MISSING', 'CREATE TABLE', 'CREATE FUNCTION', 'CREATE TRIGGER', 'CREATE POLICY', 'CREATE OR REPLACE FUNCTION', 'MODELO_CHECK']);
  });

  it('o aplicativo só lê a vigência; quem grava são os gatilhos, com caminho de busca fixo e sem acesso público', () => {
    expect(up.match(/^GRANT .+$/gmu)).toEqual(['GRANT SELECT ON TABLE public.fin_dre_closed_layouts TO dz23_app;']);
    expect(up.match(/SECURITY DEFINER/gu)).toHaveLength(2);
    expect(up).toContain("' FROM PUBLIC';");
    expect(up).toContain('FORCE ROW LEVEL SECURITY');
  });

  it('não muda valor gravado: nada de UPDATE, TRUNCATE nem DROP', () => {
    expect(up).not.toMatch(/^\s*(?:UPDATE|TRUNCATE|DROP)\b/imu);
  });

  it('a função recriada parte da definição vigente: só entra a volta da linha do extrato para a lista; a reversão devolve a mesma', () => {
    const current = guard(code('20261228000200_r27_trava_do_mes.sql'));
    expect(guard(up)).toBe(current.replace("OLD.status <> 'aberta' OR NEW.status <> 'resolvida'", `NOT ((OLD.status = 'aberta' AND NEW.status = 'resolvida')
       OR (OLD.status = 'resolvida' AND NEW.status = 'aberta' AND OLD.subject_kind = 'linha_extrato'))`));
    expect(guard(down)).toBe(current);
  });

  it('down: confere papel, transação e dados antes de mudar', () => {
    ordered(down, ['MIGRATION_ROLE', 'DOWN_NOT_IN_TRANSACTION', 'LOCK TABLE', 'DOWN_COM_DADOS', 'DROP TRIGGER', 'DROP FUNCTION', 'DROP TABLE', 'CREATE OR REPLACE FUNCTION']);
  });
});
