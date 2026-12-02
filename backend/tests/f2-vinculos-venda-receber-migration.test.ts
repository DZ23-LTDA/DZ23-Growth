import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F2-C5: migração 20261202001100_f2_vinculos_venda_receber.sql (vínculo venda ↔ conta a receber).
 * Teste estático; o efeito no banco real (empresa B não lê nem grava vínculo da A como dz23_app, a
 * mesma parcela não entra duas vezes, vínculo só para título `finance` da mesma venda e empresa)
 * fica em sales-receivables.integration.test.ts, banco descartável dz23_f2_c5.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202001100_f2_vinculos_venda_receber.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const SCOPE = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

describe('F2-C5: migração dos vínculos venda ↔ conta a receber', () => {
  it('existe, com o down correspondente, e segue o bloco padrão da F2', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_MIGRATION_ROLE:%'");
    // Depende das vendas (C2) e do recurso finance (baseline).
    expect(sql).toContain("pg_catalog.to_regclass('public.sales_documents') IS NULL");
    expect(sql).toContain("pg_catalog.to_regclass('public.workspace_records') IS NULL");
    // Não altera tabela existente nem apaga dado.
    expect(sql).not.toMatch(/ALTER TABLE public\.(?!sales_receivable_links)/u);
    expect(sql).not.toMatch(/^\s*(DROP|TRUNCATE|DELETE FROM|UPDATE)\b/mu);
  });

  it('cria sales_receivable_links com colunas padrão, parcela única por venda e por efeito, e FKs da mesma empresa', () => {
    const table = block(sql, 'CREATE TABLE public.sales_receivable_links (', '\n);');
    for (const column of ['id uuid', 'tenant_id text NOT NULL', 'company_id text NOT NULL', 'sale_id uuid NOT NULL', 'installment integer NOT NULL',
      'workspace_record_id uuid NOT NULL', 'effect_key text NOT NULL', 'created_at timestamp with time zone', 'updated_at timestamp with time zone',
      'created_by text NOT NULL', 'updated_by text']) {
      expect(table, column).toContain(column);
    }
    expect(table).toContain('CONSTRAINT sales_receivable_links_sale_installment_key UNIQUE (tenant_id, company_id, sale_id, installment)');
    expect(table).toContain('CONSTRAINT sales_receivable_links_effect_installment_key UNIQUE (tenant_id, company_id, effect_key, installment)');
    expect(table).toContain('CONSTRAINT sales_receivable_links_record_key UNIQUE (workspace_record_id)');
    expect(table).toContain('CONSTRAINT sales_receivable_links_sale_fkey FOREIGN KEY (tenant_id, company_id, sale_id) REFERENCES public.sales_documents(tenant_id, company_id, id)');
    expect(table).toContain('CONSTRAINT sales_receivable_links_record_fkey FOREIGN KEY (workspace_record_id) REFERENCES public.workspace_records(id)');
    expect(table).toMatch(/CONSTRAINT sales_receivable_links_installment_check CHECK \(\(\(installment >= 1\) AND \(installment <= 120\)\)\)/u);
    expect(table).toMatch(/sales_receivable_links_effect_key_check CHECK .*char_length\(effect_key\) >= 8.*char_length\(effect_key\) <= 200/u);
  });

  it('gatilho de guarda: só título `finance` da mesma empresa, da mesma venda, de origem venda; venda precisa ser do tipo venda', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.sales_receivable_link_guard()', '$guard$;');
    expect(guard).toContain('SECURITY DEFINER');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    expect(guard).toContain("r.resource = 'finance'");
    expect(guard).toContain('r.tenant_id = NEW.tenant_id');
    expect(guard).toContain('r.company_id = NEW.company_id');
    expect(guard).toContain("(r.data ->> 'saleId') = (NEW.sale_id)::text");
    expect(guard).toContain("(r.data ->> 'origin') = 'venda'");
    expect(guard).toContain("d.kind = 'venda'");
    expect(guard).toContain("RAISE EXCEPTION 'SALES_RECEIVABLE_LINK_INVALID'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.sales_receivable_link_guard() FROM PUBLIC;');
    expect(sql).toMatch(/CREATE TRIGGER trg_sales_receivable_links_guard BEFORE INSERT ON public\.sales_receivable_links FOR EACH ROW EXECUTE FUNCTION dz23_private\.sales_receivable_link_guard\(\);/u);
  });

  it('RLS ligado e forçado, políticas só de leitura e inserção pela empresa da transação, e a do migrator', () => {
    expect(sql).toContain('ALTER TABLE public.sales_receivable_links ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.sales_receivable_links FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain(`CREATE POLICY sales_receivable_links_app_select ON public.sales_receivable_links FOR SELECT TO dz23_app\n  USING (${SCOPE});`);
    expect(sql).toContain(`CREATE POLICY sales_receivable_links_app_insert ON public.sales_receivable_links FOR INSERT TO dz23_app\n  WITH CHECK (${SCOPE});`);
    expect(sql).toContain('CREATE POLICY sales_receivable_links_migrator ON public.sales_receivable_links TO dz23_migrator');
    expect(sql).not.toMatch(/sales_receivable_links_app_(update|delete)/u);
  });

  it('privilégio mínimo: o app só lê e insere (vínculo não muda nem sai); demais papéis sem acesso; conferência final falha fechada', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.sales_receivable_links FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.sales_receivable_links FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.sales_receivable_links TO dz23_app;');
    expect(sql).not.toMatch(/GRANT [^;]*(UPDATE|DELETE|TRUNCATE)[^;]*sales_receivable_links/u);
    const check = block(sql, 'DO $f2_vinculos_receber_check$', '$f2_vinculos_receber_check$;');
    for (const code of ['DZ23_F2_VINCULOS_RECEBER_RLS_MISSING', 'DZ23_F2_VINCULOS_RECEBER_POLICY_MISSING', 'DZ23_F2_VINCULOS_RECEBER_PRIVILEGE',
      'DZ23_F2_VINCULOS_RECEBER_APP_ACCESS_MISSING', 'DZ23_F2_VINCULOS_RECEBER_TRIGGER_MISSING', 'DZ23_F2_VINCULOS_RECEBER_FUNCTION_PUBLIC']) {
      expect(check, code).toContain(code);
    }
    expect(sql).toContain('CREATE INDEX idx_sales_receivable_links_record ON public.sales_receivable_links USING btree (tenant_id, company_id, workspace_record_id);');
  });

  it('o down recusa com vínculo gravado (levaria a ligação venda ↔ título) e, vazio, remove tabela e função', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('IF EXISTS (SELECT 1 FROM public.sales_receivable_links)');
    expect(down).toContain("RAISE EXCEPTION 'DZ23_SALES_RECEIVABLE_LINKS_NOT_EMPTY'");
    expect(down).toContain('DROP TABLE public.sales_receivable_links;');
    expect(down).toContain('DROP FUNCTION dz23_private.sales_receivable_link_guard();');
  });
});
