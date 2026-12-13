import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FISCAL_FILE_KINDS } from '../api/src/fiscal/archive/archive.types.js';

/*
 * F4-FIX-DS-B: migração 20261210001220_f4_fix_inutilizacao_arquivo.sql (teste estático; o efeito no banco fica em
 * f4-inutilizacao.integration.test.ts e f4-arquivo-fiscal.integration.test.ts):
 *   1. B-08: a guarda da inutilização não filtra mais `model_version = 2` (nota do caminho antigo também bloqueia a faixa);
 *   2. item 3: `xml_inutilizacao` no arquivo fiscal, ligado à inutilização (FK composta), alvo único, carimbo pela inutilização;
 *   3. B-01: tentativas da rotina com RLS, sem DELETE para o app;
 *   4. down/ recusa com XML de inutilização guardado e devolve o corpo antigo da guarda.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001220_f4_fix_inutilizacao_arquivo.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const quoted = (text: string) => [...text.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('F4-FIX-DS-B: migração 20261210001220 (estático)', () => {
  it('existe com o down/, confere papel e dependências, sem SECURITY DEFINER nem a palavra proibida', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_MIGRATION_ROLE:%'");
    for (const dependency of ['public.fiscal_number_voids', 'public.fiscal_document_files', 'public.fiscal_documents']) expect(code).toContain(`'${dependency}'`);
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('B-08: a guarda da faixa olha toda nota (sem filtro de versão) e a conferência final recusa o filtro de volta', () => {
    const guard = block(code, 'CREATE OR REPLACE FUNCTION dz23_private.f4_number_void_guard()', '$guard$;\n');
    expect(guard).toContain("HINT = 'DZ23_VOID_RANGE_HAS_DOCUMENT'");
    expect(guard).not.toContain('model_version');
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_GUARD_STILL_FILTERED'");
    // O down/ devolve o corpo da 20261210000700 (com o filtro).
    expect(block(downCode, 'CREATE OR REPLACE FUNCTION dz23_private.f4_number_void_guard()', '$guard$;')).toContain('d.model_version = 2');
  });

  it('item 3: tipo do arquivo igual ao do TS; alvo único (nota, recebido ou inutilização); FK composta; carimbo só da homologada', () => {
    expect(quoted(block(code, 'CONSTRAINT fiscal_document_files_kind_check CHECK', '\n')).sort()).toEqual([...FISCAL_FILE_KINDS].sort());
    const target = block(code, 'CONSTRAINT fiscal_document_files_target_check CHECK', 'CREATE UNIQUE INDEX');
    expect(target).toContain('(number_void_id IS NOT NULL)::integer) = 1)');
    expect(target).toContain("((kind = 'xml_inutilizacao'::text) = (number_void_id IS NOT NULL))");
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, number_void_id) REFERENCES public.fiscal_number_voids (tenant_id, company_id, id)');
    expect(code).toContain('CREATE UNIQUE INDEX fiscal_document_files_number_void_key ON public.fiscal_document_files USING btree (tenant_id, company_id, number_void_id, sha256)');
    const stamp = block(code, 'CREATE FUNCTION dz23_private.f4_fiscal_void_file_stamp()', '$stamp$;\n');
    expect(stamp).toContain("IF v_void.state <> 'homologada' THEN");
    expect(stamp).toContain("HINT = 'DZ23_FISCAL_FILE_SOURCE_MISMATCH'");
    expect(stamp).toContain("NEW.competence := pg_catalog.to_char(v_void.registered_at AT TIME ZONE v_void.time_zone, 'YYYY-MM');");
    expect(code).toContain('CREATE TRIGGER trg_fiscal_document_files_void_stamp BEFORE INSERT ON public.fiscal_document_files FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_void_file_stamp();');
    expect(code).toContain('REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_void_file_stamp() FROM PUBLIC;');
  });

  it('B-01: tentativas com RLS por empresa (select/insert/update do app), sem DELETE; alvo único com FK', () => {
    const table = block(code, 'CREATE TABLE public.fiscal_archive_attempts (', ');\n');
    expect(table).toContain('CONSTRAINT fiscal_archive_attempts_target_check CHECK (');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id)');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, number_void_id) REFERENCES public.fiscal_number_voids (tenant_id, company_id, id)');
    expect(code).toContain('ALTER TABLE public.fiscal_archive_attempts FORCE ROW LEVEL SECURITY;');
    expect(code).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_archive_attempts TO dz23_app;');
    expect(code).not.toMatch(/GRANT[^;]*DELETE[^;]*fiscal_archive_attempts/u);
  });

  it('down/: recusa com XML de inutilização guardado; desfaz tabela, gatilho, índice, coluna e restrições', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_DOWN_HAS_ROWS'");
    for (const statement of [
      'DROP TABLE public.fiscal_archive_attempts;',
      'DROP TRIGGER trg_fiscal_document_files_void_stamp ON public.fiscal_document_files;',
      'DROP FUNCTION dz23_private.f4_fiscal_void_file_stamp();',
      'DROP INDEX public.fiscal_document_files_number_void_key;',
      'ALTER TABLE public.fiscal_document_files DROP COLUMN number_void_id;',
      'ALTER TABLE public.fiscal_number_voids DROP CONSTRAINT fiscal_number_voids_scope_id_key;',
    ]) expect(downCode).toContain(statement);
    expect(quoted(block(downCode, 'CONSTRAINT fiscal_document_files_kind_check CHECK', '\n'))).not.toContain('xml_inutilizacao');
  });
});
