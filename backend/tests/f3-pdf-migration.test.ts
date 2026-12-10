import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F3-PDF: migração 20261203001803_f3_pdf_extratos_conferencia.sql (rascunho do extrato em PDF) e o down/.
 * O comportamento no Postgres (RLS, gatilhos, FK compostas, privilégios, ciclo up → down → up) está em
 * f3-pdf.integration.test.ts e migration-cycle.integration.test.ts; aqui, o texto que não pode faltar.
 */
const NAME = '20261203001803_f3_pdf_extratos_conferencia.sql';
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upPath = new URL(NAME, scripts);
const downPath = new URL(`down/${NAME}`, scripts);
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const code = (sql: string) => sql.replace(/--[^\n]*/gu, '');
const up = () => code(read(upPath));
const down = () => code(read(downPath));

describe('F3-PDF: migração do rascunho do extrato em PDF', () => {
  it('existe a up e o down/ com o mesmo nome', () => {
    expect(existsSync(upPath)).toBe(true);
    expect(existsSync(downPath)).toBe(true);
  });

  it('cria as 2 tabelas com RLS ligado e FORÇADO, políticas por empresa da transação e do migrador', () => {
    const sql = up();
    for (const table of ['fin_statement_pdf_batches', 'fin_statement_pdf_lines']) {
      expect(sql).toContain(`CREATE TABLE public.${table} (`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toMatch(new RegExp(`CREATE POLICY ${table}_app_select ON public\\.${table} FOR SELECT TO dz23_app\\s+USING \\(\\(tenant_id = pg_catalog\\.current_setting\\('dz23\\.tenant_id'::text, true\\)\\) AND \\(company_id = pg_catalog\\.current_setting\\('dz23\\.company_id'::text, true\\)\\)\\);`, 'u'));
      expect(sql).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    // Lote: o app nunca apaga; linha: só apaga quando o lote fechou (gatilho).
    expect(sql).not.toMatch(/CREATE POLICY fin_statement_pdf_batches_app_delete/u);
    expect(sql).toMatch(/CREATE POLICY fin_statement_pdf_lines_app_delete ON public\.fin_statement_pdf_lines FOR DELETE TO dz23_app/u);
  });

  it('FK COMPOSTAS: conta da mesma empresa, linha do lote DA MESMA CONTA, lote → importação da mesma conta', () => {
    const sql = up();
    expect(sql).toContain('FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id)');
    expect(sql).toContain('FOREIGN KEY (tenant_id, company_id, bank_account_id, import_id) REFERENCES public.fin_statement_imports(tenant_id, company_id, bank_account_id, id)');
    expect(sql).toContain('FOREIGN KEY (tenant_id, company_id, bank_account_id, batch_id) REFERENCES public.fin_statement_pdf_batches(tenant_id, company_id, bank_account_id, id)');
    expect(sql).not.toMatch(/ON DELETE CASCADE/iu);
  });

  it('sem duplicar: um lote aberto/importado por (conta, hash do arquivo); descartado libera o reenvio', () => {
    expect(up()).toMatch(/CREATE UNIQUE INDEX fin_statement_pdf_batches_file_key ON public\.fin_statement_pdf_batches USING btree \(tenant_id, company_id, bank_account_id, file_sha256\) WHERE \(status <> 'descartado'::text\);/u);
  });

  it('não guarda o PDF: nenhuma coluna bytea/conteúdo; só hash (64 hex) e o rótulo', () => {
    const sql = up();
    expect(sql).not.toMatch(/\bbytea\b/iu);
    expect(sql).not.toMatch(/\b(file_content|content|raw_pdf|file_name)\b\s+(text|bytea)/iu);
    expect(sql).toContain("file_sha256 ~ '^[0-9a-f]{64}$'::text");
    expect(sql).toMatch(/file_label text NOT NULL/u);
  });

  it('dinheiro em bigint centavos no inteiro seguro; estados e transições do lote no banco', () => {
    const sql = up();
    expect(sql).toMatch(/amount_cents bigint/u);
    expect(sql).toContain("status = ANY (ARRAY['extraido'::text, 'conferido'::text, 'importado'::text, 'descartado'::text])");
    expect(sql).toContain('BETWEEN (-9007199254740991) AND 9007199254740991');
    expect(sql).toContain('STATEMENT_PDF_BATCH_TRANSITION_INVALID');
    expect(sql).toContain('STATEMENT_PDF_LINE_BATCH_CLOSED');
  });

  it('a importação aceita a origem pdf (a restrição é refeita com o mesmo nome)', () => {
    const sql = up();
    expect(sql).toContain('ALTER TABLE public.fin_statement_imports DROP CONSTRAINT fin_statement_imports_source_check;');
    expect(sql).toContain("ALTER TABLE public.fin_statement_imports ADD CONSTRAINT fin_statement_imports_source_check CHECK (source = ANY (ARRAY['ofx'::text, 'csv'::text, 'open_finance'::text, 'pdf'::text]));");
  });

  it('funções de guarda: SECURITY INVOKER, search_path fixo, dono dz23_migrator, nada para PUBLIC; conferência final falha fechada', () => {
    const sql = up();
    for (const fn of ['fin_statement_pdf_batch_guard', 'fin_statement_pdf_line_guard']) {
      expect(sql).toContain(`CREATE FUNCTION dz23_private.${fn}() RETURNS trigger`);
      expect(sql).toContain(`ALTER FUNCTION dz23_private.${fn}() OWNER TO dz23_migrator;`);
      expect(sql).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn}() FROM PUBLIC;`);
    }
    expect(sql).not.toMatch(/SECURITY DEFINER/u);
    expect(sql).toMatch(/SET LOCAL lock_timeout = '5s';/u);
    expect(sql).toContain('DZ23_F3_PDF_MIGRATION_ROLE');
    expect(sql).toContain('DZ23_F3_PDF_RLS_MISSING');
    expect(sql).toContain('DZ23_F3_PDF_PRIVILEGE');
  });
});

describe('F3-PDF: down/ da migração', () => {
  it('recusa fora de transação explícita e com papel errado', () => {
    const sql = down();
    expect(sql).toContain('pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp()');
    expect(sql).toContain('DZ23_F3_PDF_DOWN_NOT_IN_TRANSACTION');
    expect(sql).toContain('DZ23_F3_PDF_DOWN_MIGRATION_ROLE');
  });

  it('recusa com dado (rascunho, linha ou importação pdf), à prova de RLS (trava, NO FORCE e row_security off)', () => {
    const sql = down();
    for (const table of ['fin_statement_pdf_batches', 'fin_statement_pdf_lines', 'fin_statement_imports']) {
      expect(sql).toContain(`LOCK TABLE public.${table} IN ACCESS EXCLUSIVE MODE;`);
      expect(sql).toContain(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY;`);
    }
    expect(sql).toContain("PERFORM pg_catalog.set_config('row_security', 'off', true);");
    expect(sql).toContain('DZ23_F3_PDF_DOWN_HAS_ROWS:fin_statement_pdf_batches');
    expect(sql).toContain('DZ23_F3_PDF_DOWN_HAS_ROWS:fin_statement_pdf_lines');
    expect(sql).toContain('DZ23_F3_PDF_DOWN_HAS_ROWS:fin_statement_imports.pdf');
    expect(sql).toContain('ALTER TABLE public.fin_statement_imports FORCE ROW LEVEL SECURITY;');
  });

  it('devolve a restrição de origem ao texto EXATO da 20261203000400 e apaga o que a up criou', () => {
    const sql = down();
    expect(sql).toContain("ALTER TABLE public.fin_statement_imports ADD CONSTRAINT fin_statement_imports_source_check CHECK (source = ANY (ARRAY['ofx'::text, 'csv'::text, 'open_finance'::text]));");
    const original = read(new URL('20261203000400_f3_extratos.sql', scripts));
    expect(original).toContain("CONSTRAINT fin_statement_imports_source_check CHECK (source = ANY (ARRAY['ofx'::text, 'csv'::text, 'open_finance'::text])),");
    for (const object of ['TABLE public.fin_statement_pdf_lines', 'TABLE public.fin_statement_pdf_batches', 'FUNCTION dz23_private.fin_statement_pdf_line_guard()', 'FUNCTION dz23_private.fin_statement_pdf_batch_guard()']) {
      expect(sql).toContain(`DROP ${object};`);
    }
    expect(sql.indexOf('DROP TABLE public.fin_statement_pdf_lines;')).toBeLessThan(sql.indexOf('DROP TABLE public.fin_statement_pdf_batches;'));
  });
});
