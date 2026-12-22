import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F6-D2: conferência estática da migração 20261222000400_f6_exportacoes_filtros.sql (e do down). A prova no Postgres real
 * fica em f6-exportacoes.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261222000400_f6_exportacoes_filtros.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F6-D2: migração 20261222000400 (filtros do pedido de exportação)', () => {
  const up = read(new URL(NAME, scriptsDir));
  const down = read(new URL(`down/${NAME}`, scriptsDir));
  const upCode = code(up);
  const downCode = code(down);

  it('bloco padrão: lock_timeout curto, search_path vazio e guarda do papel dz23_migrator antes de mudar', () => {
    expect(upCode).toContain("SET LOCAL lock_timeout = '5s';");
    expect(upCode).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(upCode).toContain("RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_MIGRATION_ROLE:%'");
    expect(upCode.indexOf('DZ23_F6_EXPORTACOES_MIGRATION_ROLE')).toBeLessThan(upCode.indexOf('ALTER TABLE'));
    expect(upCode).toContain("pg_catalog.to_regclass('public.report_exports') IS NULL");
  });

  it('só acrescenta a coluna filters (jsonb, objeto até 8 kB, nula para pedidos antigos); nada destrutivo', () => {
    expect(upCode).toContain('ALTER TABLE public.report_exports ADD COLUMN filters jsonb;');
    expect(upCode).toMatch(/report_exports_filters_check CHECK \(filters IS NULL OR \(pg_catalog\.jsonb_typeof\(filters\) = 'object'::text\s+AND pg_catalog\.octet_length\(\(filters\)::text\) <= 8192\)\)/u);
    expect(upCode).not.toMatch(/^\s*(?:DROP|TRUNCATE|DELETE|UPDATE)\b/mu);
    expect(upCode).not.toMatch(/\bDROP\s+(?:TABLE|COLUMN|CONSTRAINT|FUNCTION)\b/u);
    expect(upCode).not.toMatch(/GRANT UPDATE/u);
  });

  it('nenhuma função com privilégio do dono; RLS ENABLE + FORCE, sem UPDATE/DELETE do dz23_app nos filtros conferidos no fim', () => {
    expect(upCode).not.toMatch(/SECURITY DEFINER|CREATE FUNCTION/u);
    expect(upCode).toContain('DO $f6d2_check$');
    expect(upCode).toContain("has_column_privilege('dz23_app', 'public.report_exports', 'filters', 'UPDATE')");
    expect(upCode).toContain('relforcerowsecurity');
    expect(upCode).toContain("RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_CHECK:%'");
  });

  it('down: guarda do papel e da transação; recusa com filtros gravados; tira só a restrição e a coluna', () => {
    expect(downCode).toContain("SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);");
    expect(downCode).toContain('DZ23_F6_EXPORTACOES_DOWN_NOT_IN_TRANSACTION');
    expect(downCode).toContain('DZ23_F6_EXPORTACOES_DOWN_COM_DADOS');
    expect(downCode).toContain('ALTER TABLE public.report_exports DROP CONSTRAINT report_exports_filters_check;');
    expect(downCode).toContain('ALTER TABLE public.report_exports DROP COLUMN filters;');
    expect(downCode).not.toMatch(/DROP TABLE|CASCADE/u);
  });
});
