import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-C1: a migração 20261203000800 (texto). O comportamento no Postgres está em
 * ledger-receivables.integration.test.ts (banco descartável dz23_f3_c1).
 *   - sales_receivable_links ganha fin_installment_id (FK composta para fin_installments), o título JSON
 *     vira opcional e todo vínculo aponta para pelo menos um dos dois;
 *   - uma parcela do razão liga só uma parcela de venda;
 *   - a guarda confere a parcela (mesma empresa, a receber, origem venda/contrato, origin_ref = venda);
 *   - privilégio do app inalterado (só SELECT e INSERT);
 *   - bloco final: coluna, restrições, RLS, políticas, privilégios, gatilho, função e dono de toda
 *     SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000800_f3_vinculo_venda_parcela.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

describe(`F3-C1: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_MIGRATION_ROLE");
    expect(sql).toContain("pg_catalog.to_regclass('public.sales_receivable_links') IS NULL");
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_installments') IS NULL");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|UPDATE public\.|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('coluna nova com FK composta, título JSON opcional, "pelo menos um dos dois" e uma parcela do razão por vínculo', () => {
    expect(sql).toContain('ALTER TABLE public.sales_receivable_links ADD COLUMN fin_installment_id uuid;');
    expect(sql).toContain('ALTER TABLE public.sales_receivable_links ALTER COLUMN workspace_record_id DROP NOT NULL;');
    expect(sql).toContain('CHECK (pg_catalog.num_nonnulls(workspace_record_id, fin_installment_id) >= 1)');
    expect(sql).toMatch(/ADD CONSTRAINT sales_receivable_links_installment_fkey FOREIGN KEY \(tenant_id, company_id, fin_installment_id\)\s+REFERENCES public\.fin_installments\(tenant_id, company_id, id\);/u);
    expect(sql).toMatch(/CREATE UNIQUE INDEX sales_receivable_links_fin_installment_key ON public\.sales_receivable_links USING btree \(tenant_id, company_id, fin_installment_id\)\s+WHERE \(fin_installment_id IS NOT NULL\);/u);
  });

  it('guarda: SECURITY DEFINER com search_path fixo; parcela a receber de origem venda/contrato da MESMA venda e empresa; JSON só no INSERT', () => {
    const guard = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.sales_receivable_link_guard()', '$guard$;');
    expect(guard).toContain('SECURITY DEFINER');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    expect(guard).toContain("TG_OP = 'INSERT' AND NEW.workspace_record_id IS NOT NULL");
    expect(guard).toContain("doc.direction = 'receber'");
    expect(guard).toContain("doc.origin = ANY (ARRAY['venda'::text, 'contrato'::text])");
    expect(guard).toContain('doc.origin_ref = (NEW.sale_id)::text');
    expect(guard).toContain('i.tenant_id = NEW.tenant_id');
    expect(guard).toContain('i.company_id = NEW.company_id');
    expect(guard).toContain("d.kind = 'venda'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.sales_receivable_link_guard() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.sales_receivable_link_guard() FROM PUBLIC;');
    expect(sql).toMatch(/CREATE TRIGGER trg_sales_receivable_links_guard BEFORE INSERT OR UPDATE OF fin_installment_id ON public\.sales_receivable_links\s+FOR EACH ROW EXECUTE FUNCTION dz23_private\.sales_receivable_link_guard\(\);/u);
  });

  it('privilégio mínimo reafirmado: o app só lê e insere', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.sales_receivable_links FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.sales_receivable_links FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.sales_receivable_links TO dz23_app;');
    expect(sql).not.toMatch(/GRANT [^;]*(UPDATE|DELETE|TRUNCATE)[^;]*sales_receivable_links/u);
  });

  it('bloco final falha fechado: coluna, restrições, índice, RLS, políticas, privilégios, gatilho, função e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3c1_check$', '$f3c1_check$;');
    for (const code of ['COLUMN_MISSING', 'CONSTRAINT_MISSING', 'INDEX_MISSING', 'RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'APP_ACCESS_MISSING',
      'TRIGGER_MISSING', 'FUNCTION_UNSAFE', 'FUNCTION_PUBLIC', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`DZ23_F3_VINCULO_VENDA_PARCELA_${code}`);
    }
    expect(check).toContain("p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('p.proowner IS DISTINCT FROM v_migrator');
    expect(check).toContain("'search_path=pg_catalog' = ANY (p.proconfig)");
    expect(check).toContain('c.relrowsecurity AND c.relforcerowsecurity');
  });

  it('down: confere o papel, recusa se houver vínculo só com a parcela, volta a coluna, a guarda e o gatilho da F2', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_MIGRATION_ROLE");
    expect(down).toContain('DZ23_F3_VINCULO_VENDA_PARCELA_DOWN_HAS_LEDGER_LINKS');
    expect(down).toContain('ALTER TABLE public.sales_receivable_links DROP COLUMN fin_installment_id;');
    expect(down).toContain('ALTER TABLE public.sales_receivable_links ALTER COLUMN workspace_record_id SET NOT NULL;');
    expect(down).toContain('DROP INDEX public.sales_receivable_links_fin_installment_key;');
    expect(down).toContain('ALTER FUNCTION dz23_private.sales_receivable_link_guard() OWNER TO dz23_migrator;');
    expect(down).toContain('CREATE TRIGGER trg_sales_receivable_links_guard BEFORE INSERT ON public.sales_receivable_links');
    expect(down).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/imu);
  });
});
