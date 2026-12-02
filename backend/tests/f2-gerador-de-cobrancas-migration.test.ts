import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F2-D4: migração 20261202001500_f2_gerador_de_cobrancas.sql (teste estático). O efeito no banco real
 * (FK da cobrança para a venda, RLS de recurring_billing_runs, função só para o agendador, duas
 * execuções simultâneas) está em recurring-billing.integration.test.ts, banco descartável dz23_f2_d4.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202001500_f2_gerador_de_cobrancas.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

describe('F2-D4: migração do gerador de cobranças', () => {
  it('existe, com o bloco padrão F2 (lock_timeout, papel do migrador, search_path vazio e devolvido)', () => {
    expect(sql).not.toBe('');
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toMatch(/RAISE EXCEPTION 'DZ23_F2_GERADOR_MIGRATION_ROLE:%'/u);
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    // Nenhum comando destrutivo (o texto 'TRUNCATE' só aparece na conferência de privilégio).
    expect(sql).not.toMatch(/^\s*(DROP|TRUNCATE|DELETE FROM|ALTER TABLE \S+ DROP)\b/mu);
  });

  it('FK composta da cobrança para a venda (validada) e uma cobrança por venda', () => {
    expect(sql).toMatch(/ADD CONSTRAINT sales_contract_billings_document_fkey FOREIGN KEY \(tenant_id, company_id, sales_document_id\) REFERENCES public\.sales_documents\(tenant_id, company_id, id\) NOT VALID;/u);
    expect(sql).toContain('VALIDATE CONSTRAINT sales_contract_billings_document_fkey;');
    expect(sql).toMatch(/CREATE UNIQUE INDEX uq_sales_contract_billings_document ON public\.sales_contract_billings USING btree \(tenant_id, company_id, sales_document_id\) WHERE \(sales_document_id IS NOT NULL\);/u);
  });

  it('recurring_billing_runs: RLS ligado e forçado, políticas pela empresa, só SELECT e INSERT para o app', () => {
    expect(sql).toContain('CREATE TABLE public.recurring_billing_runs (');
    expect(sql).toContain('ALTER TABLE public.recurring_billing_runs ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.recurring_billing_runs FORCE ROW LEVEL SECURITY;');
    const policies = [...sql.matchAll(/CREATE POLICY (\w+) ON public\.recurring_billing_runs/gu)].map((match) => match[1]);
    expect(policies).toEqual(['recurring_billing_runs_app_select', 'recurring_billing_runs_app_insert', 'recurring_billing_runs_migrator']);
    expect(sql).toMatch(/recurring_billing_runs_app_select ON public\.recurring_billing_runs FOR SELECT TO dz23_app\n {2}USING \(\(tenant_id = pg_catalog\.current_setting\('dz23\.tenant_id'::text, true\)\) AND \(company_id = pg_catalog\.current_setting\('dz23\.company_id'::text, true\)\)\);/u);
    expect(sql).toContain('REVOKE ALL ON TABLE public.recurring_billing_runs FROM PUBLIC;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.recurring_billing_runs TO dz23_app;');
    expect(sql).not.toMatch(/GRANT [^;]*(UPDATE|DELETE|TRUNCATE)[^;]* ON TABLE public\.recurring_billing_runs/u);
    expect(sql).toMatch(/status IN \('concluida', 'parcial', 'falhou'\)/u);
    expect(sql).toContain('CREATE INDEX idx_recurring_billing_runs_recent ON public.recurring_billing_runs USING btree (tenant_id, company_id, started_at DESC);');
  });

  it('empresas com cobrança: função SECURITY DEFINER com search_path fixo, só ids, só para dz23_scheduler', () => {
    expect(sql).toMatch(/CREATE FUNCTION dz23_private\.recurring_billing_due_companies\(p_until date\)\n {2}RETURNS TABLE\(tenant_id text, company_id text\)\n {2}LANGUAGE sql STABLE SECURITY DEFINER\n {2}SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.recurring_billing_due_companies(date) FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.recurring_billing_due_companies(date) FROM dz23_app;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.recurring_billing_due_companies(date) TO dz23_scheduler;');
  });

  it('conferência final falha fechada (RLS, políticas, privilégio, FK validada, função)', () => {
    for (const code of ['DZ23_F2_GERADOR_RLS_MISSING', 'DZ23_F2_GERADOR_POLICY_MISSING', 'DZ23_F2_GERADOR_PRIVILEGE', 'DZ23_F2_GERADOR_FK_MISSING',
      'DZ23_F2_GERADOR_FUNCTION_NOT_DEFINER', 'DZ23_F2_GERADOR_FUNCTION_PUBLIC', 'DZ23_F2_GERADOR_FUNCTION_APP', 'DZ23_F2_GERADOR_FUNCTION_SCHEDULER']) {
      expect(sql, code).toContain(code);
    }
  });

  it('down desfaz na ordem inversa: função, tabela, índice e FK', () => {
    expect(down).not.toBe('');
    const order = [
      'DROP FUNCTION dz23_private.recurring_billing_due_companies(date);',
      'DROP TABLE public.recurring_billing_runs;',
      'DROP INDEX public.uq_sales_contract_billings_document;',
      'ALTER TABLE public.sales_contract_billings DROP CONSTRAINT sales_contract_billings_document_fkey;',
    ].map((statement) => down.indexOf(statement));
    expect(order.every((position) => position > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});
