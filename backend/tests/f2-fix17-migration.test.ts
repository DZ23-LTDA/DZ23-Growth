import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F2-FIX17: a migração 20261202003300 (texto). O comportamento no Postgres está em
 * f2-fix17.integration.test.ts.
 *   - pos_sale_sales_sync: FK composta (tenant, empresa, venda) e RLS por unidade igual a pos_sales_scope;
 *   - guarda da exclusão de pessoa (FIX15) também conta título vivo do Financeiro (data.partyId).
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const NAME = '20261202003300_f2_fix17_pdv_pendencia_pessoa_titulo.sql';
const sql = readFileSync(resolve(scripts, NAME), 'utf8');
const down = readFileSync(resolve(scripts, `down/${NAME}`), 'utf8');

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

const UNIT_SCOPE = "pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text)";

describe('F2-FIX17: migração 20261202003300', () => {
  it('padrão das migrações: lock_timeout, papel do migrador, search_path fixo, sem BEGIN/COMMIT, sem apagar dado', () => {
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/DELETE FROM|TRUNCATE (TABLE )?public|DROP TABLE|BYPASSRLS|PASSWORD|SECURITY DEFINER/u);
  });

  it('pendência do PDV: FK composta com a venda da mesma empresa (a de só id sai)', () => {
    expect(sql).toContain('ADD CONSTRAINT pos_sales_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(sql).toContain('DROP CONSTRAINT pos_sale_sales_sync_sale_fkey');
    expect(sql).toMatch(/ADD CONSTRAINT pos_sale_sales_sync_sale_fkey FOREIGN KEY \(tenant_id, company_id, sale_id\)\s+REFERENCES public\.pos_sales\(tenant_id, company_id, id\)/u);
  });

  it('pendência do PDV: as três políticas do app olham a unidade (como pos_sales_scope) e a venda visível', () => {
    for (const policy of ['pos_sale_sales_sync_app_select', 'pos_sale_sales_sync_app_insert', 'pos_sale_sales_sync_app_update']) {
      const text = block(sql, `CREATE POLICY ${policy} `, ';');
      expect(text).toContain('business_unit_id IS NULL');
      expect(text).toContain(UNIT_SCOPE);
      expect(text).toContain('FROM public.pos_sales s');
    }
    // Na criação, a unidade da pendência é a mesma da venda.
    expect(block(sql, 'CREATE POLICY pos_sale_sales_sync_app_insert ', ';')).toContain('s.business_unit_id IS NOT DISTINCT FROM pos_sale_sales_sync.business_unit_id');
    expect(sql).toContain("'pos_sale_sales_sync_migrator'");
  });

  it('guarda da exclusão de pessoa: conta título vivo do Financeiro; continua SECURITY INVOKER, dono migrador, sem PUBLIC', () => {
    const guard = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.party_delete_guard()', '$party_delete$;');
    expect(guard).toContain("w.resource = 'finance'");
    expect(guard).toContain("w.data ->> 'partyId' = OLD.id::text");
    expect(guard).toContain('w.deleted_at IS NULL');
    expect(guard).not.toContain('SECURITY DEFINER');
    expect(sql).toContain('ALTER FUNCTION dz23_private.party_delete_guard() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.party_delete_guard() FROM PUBLIC;');
    // Conferência final: dono e ausência de SECURITY DEFINER conferidos (regra da FIX16).
    const check = block(sql, 'DO $f2_fix17_check$', '$f2_fix17_check$;');
    expect(check).toContain('p.proowner = v_migrator');
    expect(check).toContain('NOT p.prosecdef');
    expect(check).toContain('DZ23_F2_FIX17_POLICY');
    expect(check).toContain('DZ23_F2_FIX17_FK');
  });

  it('reversão: volta a FK só por id, as políticas por empresa e o guarda da FIX15', () => {
    expect(down).toContain('ADD CONSTRAINT pos_sale_sales_sync_sale_fkey FOREIGN KEY (sale_id) REFERENCES public.pos_sales(id)');
    expect(down).toContain('DROP CONSTRAINT pos_sales_tenant_company_id_key');
    expect(down).toContain('CREATE POLICY pos_sale_sales_sync_app_select');
    expect(down).toContain('CREATE OR REPLACE FUNCTION dz23_private.party_delete_guard()');
    expect(down).not.toContain("w.resource = 'finance'");
  });
});
