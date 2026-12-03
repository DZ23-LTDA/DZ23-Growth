import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-C2: a migração 20261203000900 (texto). O comportamento no Postgres está em
 * f3-comissao-pdv-razao.integration.test.ts (banco descartável dz23_f3_c2).
 *   - commission_payouts e pos_finance_ledger_entries ganham fin_installment_id com FK COMPOSTA para
 *     fin_installments; "pelo menos um dos dois ids" (título antigo ou parcela);
 *   - guardas SECURITY INVOKER (dono dz23_migrator, search_path fixo, sem PUBLIC/app): vínculo só com
 *     parcela do título da própria origem (comissão/PDV) e imutável para o app;
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000900_f3_comissao_pdv_razao.sql';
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

describe(`F3-C2: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_MIGRATION_ROLE");
    for (const table of ['fin_installments', 'commission_payouts', 'pos_finance_ledger_entries']) {
      expect(sql).toContain(`pg_catalog.to_regclass('public.${table}') IS NULL`);
    }
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DROP COLUMN|DELETE FROM|UPDATE public\.|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE|GRANT /u);
  });

  it('colunas nulas com FK composta para a parcela e a regra de "pelo menos um dos dois ids"', () => {
    expect(sql).toContain('ALTER TABLE public.commission_payouts ADD COLUMN fin_installment_id uuid;');
    expect(sql).toContain('ALTER TABLE public.pos_finance_ledger_entries ADD COLUMN fin_installment_id uuid;');
    expect(sql).toContain('ADD CONSTRAINT commission_payouts_fin_installment_fkey FOREIGN KEY (tenant_id, company_id, fin_installment_id)\n    REFERENCES public.fin_installments(tenant_id, company_id, id);');
    expect(sql).toContain('ADD CONSTRAINT pos_finance_ledger_entries_fin_installment_fkey FOREIGN KEY (tenant_id, company_id, fin_installment_id)\n    REFERENCES public.fin_installments(tenant_id, company_id, id);');
    expect(sql).toContain('pg_catalog.num_nonnulls(payable_record_id, fin_installment_id) >= 1');
    expect(sql).toContain('AND (fin_installment_id IS NULL OR fin_installment_id = payable_record_id)');
    expect(sql).toContain("movement_type <> 'pos_sale' OR pg_catalog.num_nonnulls(workspace_record_id, fin_installment_id) >= 1");
    expect(sql).toContain('CREATE UNIQUE INDEX commission_payouts_fin_installment_key ON public.commission_payouts USING btree (tenant_id, company_id, fin_installment_id)');
    expect(sql).toContain('CREATE INDEX pos_finance_ledger_entries_fin_installment_idx ON public.pos_finance_ledger_entries USING btree (tenant_id, company_id, fin_installment_id)');
  });

  it('guarda da comissão: liga payable_record_id quando é parcela da empresa, exige título da comissão deste pagamento e vínculo imutável', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.f3_commission_payout_installment_guard()', '$guard$;');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    expect(guard).not.toContain('SECURITY DEFINER');
    expect(guard).toContain('NEW.fin_installment_id := NEW.payable_record_id;');
    expect(guard).toContain("v_origin IS DISTINCT FROM 'comissao' OR v_origin_ref IS DISTINCT FROM NEW.id::text");
    expect(guard).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(guard).toContain("'COMMISSION_PAYOUT_INSTALLMENT_IMMUTABLE'");
    expect(guard).toContain("'COMMISSION_PAYOUT_INSTALLMENT_MISMATCH'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.f3_commission_payout_installment_guard() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_commission_payout_installment_guard() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_commission_payouts_installment_guard BEFORE INSERT OR UPDATE OF fin_installment_id ON public.commission_payouts');
  });

  it('guarda do PDV: parcela do título do PDV desta venda e deste pagamento; título e parcela imutáveis para o app', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.f3_pos_finance_entry_installment_guard()', '$guard$;');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    expect(guard).not.toContain('SECURITY DEFINER');
    expect(guard).toContain("v_origin IS DISTINCT FROM 'pdv'");
    expect(guard).toContain("v_origin_ref IS DISTINCT FROM (NEW.sale_id::text || ':' || NEW.payment_index::text)");
    expect(guard).toContain('NEW.workspace_record_id IS DISTINCT FROM OLD.workspace_record_id');
    expect(guard).toContain("'POS_FINANCE_ENTRY_TITLE_IMMUTABLE'");
    expect(guard).toContain("'POS_FINANCE_ENTRY_INSTALLMENT_MISMATCH'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.f3_pos_finance_entry_installment_guard() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_pos_finance_entry_installment_guard() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_pos_finance_entries_installment_guard BEFORE INSERT OR UPDATE ON public.pos_finance_ledger_entries');
  });

  it('bloco final falha fechado: RLS forçado, colunas, FKs compostas validadas, gatilhos, guardas sem PUBLIC/app e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3c2_check$', '$f3c2_check$;');
    for (const code of ['RLS_MISSING', 'COLUMN_MISSING', 'CONSTRAINT_MISSING', 'FK_NOT_COMPOSITE', 'TRIGGER_MISSING', 'PRIVILEGE', 'FUNCTION_UNSAFE',
      'FUNCTION_PUBLIC', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`DZ23_F3_COMISSAO_PDV_RAZAO_${code}`);
    }
    expect(check).toContain('c.relrowsecurity AND c.relforcerowsecurity');
    expect(check).toContain('con.convalidated');
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('acl.grantee IN (0, v_app)');
  });

  it('down: papel do migrador e desfaz tudo na ordem (gatilhos, funções, índices, restrições, colunas)', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_MIGRATION_ROLE");
    const order = [
      'DROP TRIGGER trg_pos_finance_entries_installment_guard ON public.pos_finance_ledger_entries;',
      'DROP TRIGGER trg_commission_payouts_installment_guard ON public.commission_payouts;',
      'DROP FUNCTION dz23_private.f3_pos_finance_entry_installment_guard();',
      'DROP FUNCTION dz23_private.f3_commission_payout_installment_guard();',
      'ALTER TABLE public.pos_finance_ledger_entries DROP COLUMN fin_installment_id;',
      'ALTER TABLE public.commission_payouts DROP COLUMN fin_installment_id;',
    ];
    const positions = order.map((statement) => down.indexOf(statement));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((left, right) => left - right)).toEqual(positions);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
