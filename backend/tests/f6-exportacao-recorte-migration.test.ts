import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * FIX-F6-W4: conferência estática da migração 20261222000700_f6_exportacoes_recorte_tentativas.sql (e do down). A prova no
 * Postgres real fica em f6-exportacao-recorte.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261222000700_f6_exportacoes_recorte_tentativas.sql';
const code = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n').split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
};

describe('FIX-F6-W4: migração 20261222000700 (recorte de acesso e tentativas)', () => {
  const up = code(new URL(NAME, scriptsDir));
  const down = code(new URL(`down/${NAME}`, scriptsDir));

  it('bloco padrão: lock_timeout curto, search_path vazio e guarda do papel antes de mudar', () => {
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(up.indexOf('DZ23_F6_EXPORTACOES_RECORTE_MIGRATION_ROLE')).toBeGreaterThan(-1);
    expect(up.indexOf('DZ23_F6_EXPORTACOES_RECORTE_MIGRATION_ROLE')).toBeLessThan(up.indexOf('ALTER TABLE'));
  });

  it('só acrescenta as duas colunas com as restrições; nada destrutivo, nenhuma função', () => {
    expect(up).toContain('ALTER TABLE public.report_exports ADD COLUMN access_scope jsonb;');
    expect(up).toContain('ALTER TABLE public.report_exports ADD COLUMN attempts integer DEFAULT 0 NOT NULL;');
    expect(up).toMatch(/report_exports_access_scope_check CHECK \(access_scope IS NULL OR \(pg_catalog\.jsonb_typeof\(access_scope\) = 'object'::text\s+AND pg_catalog\.octet_length\(\(access_scope\)::text\) <= 65536\)\)/u);
    expect(up).toContain('report_exports_attempts_check CHECK (attempts BETWEEN 0 AND 1000)');
    expect(up).not.toMatch(/^\s*(?:DROP|TRUNCATE|DELETE|UPDATE)\b/mu);
    expect(up).not.toMatch(/SECURITY DEFINER|CREATE FUNCTION/u);
  });

  it('privilégio mínimo: UPDATE só nas duas colunas; o fim confere RLS, DELETE, quem pediu, filtros e PUBLIC', () => {
    expect(up.match(/^GRANT .+$/gmu)).toEqual(['GRANT UPDATE (access_scope, attempts) ON TABLE public.report_exports TO dz23_app;']);
    for (const piece of ['relforcerowsecurity', "'DELETE'", "'requested_by', 'UPDATE'", "'filters', 'UPDATE'", 'acl.grantee = 0', "RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_RECORTE_CHECK:%'"]) {
      expect(up).toContain(piece);
    }
  });

  it('down: guarda do papel e da transação, recusa com arquivo pronto e tira só o que a up pôs', () => {
    expect(down).toContain('DZ23_F6_EXPORTACOES_RECORTE_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F6_EXPORTACOES_RECORTE_DOWN_COM_DADOS');
    expect(down.match(/ALTER TABLE .+;/gu)).toEqual([
      'ALTER TABLE public.report_exports DROP CONSTRAINT report_exports_attempts_check;', 'ALTER TABLE public.report_exports DROP CONSTRAINT report_exports_access_scope_check;',
      'ALTER TABLE public.report_exports DROP COLUMN attempts;', 'ALTER TABLE public.report_exports DROP COLUMN access_scope;',
    ]);
    expect(down).not.toMatch(/DROP TABLE|CASCADE/u);
  });
});