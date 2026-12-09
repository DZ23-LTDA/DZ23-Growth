import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { inMemoryLegacyMigrationReportReader, LEGACY_REPORT_MAX_ITEMS, summarizeLegacyReports } from '../api/src/legacy-migration-report/legacy-migration-report.js';

/*
 * F2-FIX16: a migração 20261202003200 (texto) e o resumo do relatório do legado (sem banco). O
 * comportamento no Postgres está em f2-fix16.integration.test.ts.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const sql = readFileSync(resolve(scripts, '20261202003200_f2_fix16_vendas_lgpd_demo_legado.sql'), 'utf8');
const down = readFileSync(resolve(scripts, 'down/20261202003200_f2_fix16_vendas_lgpd_demo_legado.sql'), 'utf8');

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

/**
 * F2-FIX18 (item 9): posição de um trecho que TEM de existir. indexOf devolve -1 quando o trecho some,
 * e "-1 < qualquer coisa" passaria calado numa comparação de ordem.
 */
function at(text: string, fragment: string): number {
  const position = text.indexOf(fragment);
  expect(position, `trecho ausente: ${fragment}`).toBeGreaterThanOrEqual(0);
  return position;
}

/** `first` aparece antes de `second`, os dois presentes. */
function expectBefore(text: string, first: string, second: string): void {
  expect(at(text, first), `${first} antes de ${second}`).toBeLessThan(at(text, second));
}

describe('F2-FIX18: as comparações de ordem falham quando o trecho some', () => {
  it('trecho ausente não passa calado (antes: indexOf -1 era "menor" que qualquer posição)', () => {
    expect(() => expectBefore('abc', 'zzz', 'c')).toThrow(/trecho ausente: zzz/u);
    expect(() => expectBefore('abc', 'a', 'zzz')).toThrow(/trecho ausente: zzz/u);
    expect(() => expectBefore('abc', 'c', 'a')).toThrow();
    expect(() => expectBefore('abc', 'a', 'c')).not.toThrow();
  });
});

describe('F2-FIX16: migração 20261202003200', () => {
  it('padrão das migrações: lock_timeout, papel do migrador, search_path fixo, sem BEGIN/COMMIT, sem apagar dado', () => {
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/DELETE FROM|TRUNCATE (TABLE )?public|DROP TABLE|BYPASSRLS|PASSWORD/u);
  });

  it('guarda do documento: o vendedor só é LIGADO (de nulo) em documento travado; a remoção da demonstração é só para is_demo com a chave local', () => {
    const guard = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard()', '$guard$;');
    expect(guard).toContain("v_free text[] := ARRAY['status', 'notes', 'internal_notes', 'updated_at', 'updated_by', 'search_text'];");
    expect(guard).toMatch(/IF OLD\.salesperson_id IS NULL AND NEW\.salesperson_id IS NOT NULL THEN\s+v_free := v_free \|\| ARRAY\['salesperson_id'\];/u);
    expect(guard).toMatch(/IF OLD\.is_demo AND OLD\.deleted_at IS NULL AND NEW\.deleted_at IS NOT NULL\s+AND pg_catalog\.current_setting\('dz23\.demo_removal', true\) = 'on' THEN/u);
    expect(guard).toContain("pg_catalog.current_setting('dz23.privacy_sales_redaction', true) = 'on'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;');
  });

  it('LGPD do link: função SECURITY DEFINER do migrador, search_path fixo, confere empresa e pessoa anonimizada, chave ligada só em volta do UPDATE', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.privacy_redact_quote_links(', '$redact$;');
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\s+SET search_path TO 'pg_catalog'/u);
    expect(fn).toContain("p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)");
    expect(fn).toContain('PRIVACY_PARTY_NOT_ANONYMIZED');
    expectBefore(fn, "set_config('dz23.privacy_quote_link_redaction', 'on', true)", 'UPDATE public.quote_share_links');
    expectBefore(fn, 'UPDATE public.quote_share_links', "set_config('dz23.privacy_quote_link_redaction', '', true)");
    expect(fn).toContain("recipient_masked = 'removido (LGPD)'");
    expect(fn).toContain("e.created_by LIKE 'cliente-link:%'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.privacy_redact_quote_links(text, text, uuid) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.privacy_redact_quote_links(text, text, uuid) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.privacy_redact_quote_links(text, text, uuid) TO dz23_app;');
    const linkGuard = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.quote_share_link_guard()', '$guard$;');
    expect(linkGuard).not.toContain('SECURITY DEFINER');
    expect(linkGuard).toMatch(/AND NEW\.decided_at IS NOT DISTINCT FROM OLD\.decided_at\s+AND NEW\.decision IS NOT DISTINCT FROM OLD\.decision/u);
    expect(linkGuard).toContain('p.anonymized_at IS NOT NULL');
  });

  it('relatório do legado: tabela com RLS forçado, só leitura para o app, retorno gravado e erro_banco faz a migração falhar', () => {
    expect(sql).toContain('ALTER TABLE public.legacy_migration_reports ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.legacy_migration_reports FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('GRANT SELECT ON TABLE public.legacy_migration_reports TO dz23_app;');
    expect(sql).not.toMatch(/GRANT (INSERT|UPDATE|DELETE)[^;]*legacy_migration_reports/u);
    const run = block(sql, 'DO $f2_fix16_legacy$', '$f2_fix16_legacy$;');
    expect(run).toContain('v_result := dz23_private.f2_sync_legacy_records(scope.tenant_id, scope.company_id);');
    expect(run).not.toMatch(/PERFORM dz23_private\.f2_sync_legacy_records/u);
    expect(run).toContain('INSERT INTO public.legacy_migration_reports');
    expect(run).toMatch(/WHERE item\.value ->> 'reason' = 'erro_banco'/u);
    expect(run).toMatch(/RAISE EXCEPTION 'DZ23_F2_FIX16_LEGACY_DB_ERRORS'/u);
    expectBefore(sql, 'ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;',
      'ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;');
  });

  it('down: volta os guardas, remove função e tabela, sem apagar dado do legado', () => {
    expect(down).toContain('DROP TABLE IF EXISTS public.legacy_migration_reports;');
    expect(down).toContain('DROP FUNCTION IF EXISTS dz23_private.privacy_redact_quote_links(text, text, uuid);');
    expect(down).toContain("v_free text[] := ARRAY['status', 'notes', 'internal_notes', 'salesperson_id', 'updated_at', 'updated_by', 'search_text'];");
    expect(down).not.toMatch(/DELETE FROM|UPDATE public\.workspace_records/u);
  });
});

describe('F2-FIX16: resumo do relatório do legado', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';

  it('junta as linhas, ignora entrada malformada, não repete recurso+id e põe o rótulo', () => {
    const report = summarizeLegacyReports([
      { notMigrated: [{ resource: 'contacts', id: A, reason: 'erro_banco' }, { resource: 'deals', id: 'x', reason: 'y' }, null, 'lixo'], updatedAt: '2026-12-01T10:00:00.000Z' },
      { notMigrated: [{ resource: 'contacts', id: A.toUpperCase(), reason: 'documento_repetido' }, { resource: 'pos-quotes', id: B, reason: 'cliente_nao_migrado' }], updatedAt: '2026-12-02T10:00:00.000Z' },
      { notMigrated: 'não é lista', updatedAt: '2026-11-30T10:00:00.000Z' },
    ], new Map([[A, 'Cliente Antigo']]));
    expect(report).toEqual({
      notMigratedCount: 2,
      items: [
        { resource: 'contacts', id: A, reason: 'documento_repetido', label: 'Cliente Antigo' },
        { resource: 'pos-quotes', id: B, reason: 'cliente_nao_migrado', label: null },
      ],
      generatedAt: '2026-12-02T10:00:00.000Z',
    });
  });

  it('F3-J2: o código do motivo vai junto (o aviso "Migrado, confira" se distingue do que não veio)', () => {
    const report = summarizeLegacyReports([
      { notMigrated: [
        { resource: 'finance', id: A, code: 'valor_zero', reason: 'Título com valor zero: não foi copiado.' },
        { resource: 'finance', id: B, code: 'aviso', reason: 'Migrado, confira: título sem categoria; ficou em Importadas › Sem categoria.' },
      ], updatedAt: '2026-12-09T10:00:00.000Z' },
    ], new Map());
    expect(report.items.map((item) => [item.id, item.code])).toEqual([[A, 'valor_zero'], [B, 'aviso']]);
  });

  it('sem relatório: zero e sem data; a lista é cortada no teto, a contagem não', async () => {
    expect(await inMemoryLegacyMigrationReportReader().read({ tenantId: 't', companyId: 'c' })).toEqual({ notMigratedCount: 0, items: [], generatedAt: null });
    const many = Array.from({ length: LEGACY_REPORT_MAX_ITEMS + 5 }, (_, index) => ({
      resource: 'contacts', id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, reason: 'erro_banco',
    }));
    const report = summarizeLegacyReports([{ notMigrated: many, updatedAt: '2026-12-02T10:00:00.000Z' }], new Map());
    expect(report.notMigratedCount).toBe(LEGACY_REPORT_MAX_ITEMS + 5);
    expect(report.items).toHaveLength(LEGACY_REPORT_MAX_ITEMS);
  });
});
