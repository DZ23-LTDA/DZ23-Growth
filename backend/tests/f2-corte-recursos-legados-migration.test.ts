import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { F2_MOVED_WORKSPACE_RESOURCES } from '../api/src/workspace-records/moved-resources.js';

/*
 * F2-I3: migração 20261202002600_f2_corte_recursos_legados.sql (corte dos recursos antigos de
 * workspace_records). Teste estático; o efeito no banco real (gatilho recusa gravação do dz23_app,
 * sincronização final idempotente, "Consumidor final" para orçamento sem cliente, saldo copiado para
 * o catálogo, PDV vendendo item só do catálogo novo) fica em
 * f2-corte-recursos-legados.integration.test.ts, banco dz23_f2_i3.
 *
 * O plano reservava 001900; como a 001900 (C9, link de orçamento) já foi aplicada, o coordenador
 * mandou usar 002600.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202002600_f2_corte_recursos_legados.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

describe(`migração ${name}`, () => {
  it('existe, roda como migrador, com lock_timeout curto e search_path vazio', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('DZ23_F2_CORTE_LEGADOS_MIGRATION_ROLE');
    expect(sql).not.toMatch(/\bBEGIN;|\bCOMMIT;/u);
  });

  it('roda a sincronização da E3 uma última vez para toda empresa, com o gatilho de estoque disparado antes de religar a atividade', () => {
    const sync = block(sql, 'ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;', 'ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;');
    expect(sync).toContain('PERFORM dz23_private.f2_sync_legacy_records(scope.tenant_id, scope.company_id);');
    const immediate = sync.indexOf('SET CONSTRAINTS public.trg_product_stock_ledger IMMEDIATE;');
    expect(immediate).toBeGreaterThan(sync.indexOf('f2_sync_legacy_records(scope'));
    expect(immediate).toBeLessThan(sync.indexOf('ENABLE TRIGGER trg_workspace_activity'));
    // A conferência final volta a adiar o gatilho do razão antigo.
    expect(block(sql, 'DO $f2_corte_check$', '$f2_corte_check$;')).toContain('SET CONSTRAINTS public.trg_product_stock_ledger DEFERRED;');
  });

  it('orçamento/contrato sem cliente vai para o "Consumidor final" do PDV e o clientId do legado volta como era', () => {
    const sync = block(sql, 'DO $f2_corte_sync$', '$f2_corte_sync$;');
    expect(sync).toContain("'f2-f1:consumidor-final'");
    expect(sync).toContain("'Consumidor final'");
    expect(sync).toContain("w.resource IN ('pos-quotes', 'contracts')");
    expect(sync).toContain("dz23_private.f2_e3_text(w.data -> 'clientId', 200) IS NULL");
    expect(sync).toContain("'__i3ClientSwap'");
    // A troca volta depois da sincronização (o legado não fica alterado).
    expect(sync.indexOf("SET data = (w.data - 'clientId' - '__i3ClientSwap')")).toBeGreaterThan(sync.indexOf('f2_sync_legacy_records(scope'));
  });

  it('gatilho recusa INSERT/UPDATE dos 7 recursos movidos para todo papel que não é o migrador', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.refuse_moved_workspace_resource()', '\n$$;');
    for (const resource of F2_MOVED_WORKSPACE_RESOURCES) expect(fn).toContain(`'${resource}'`);
    expect(fn).toContain("MESSAGE = 'WORKSPACE_RESOURCE_MOVED'");
    expect(fn).toContain("ERRCODE = '42501'");
    expect(fn).toContain("TG_OP = 'UPDATE' AND OLD.resource = ANY (v_moved)");
    expect(fn).toContain("CURRENT_USER = 'dz23_migrator'");
    // Única exceção do app: remoção lógica de linha de demonstração (lote anterior à F2), sem mudar o conteúdo.
    expect(fn).toContain("NEW.data = OLD.data");
    expect(fn).toContain("(OLD.data -> '__demo') = 'true'::jsonb");
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(sql).toContain('CREATE TRIGGER trg_workspace_records_moved_resources BEFORE INSERT OR UPDATE ON public.workspace_records');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.refuse_moved_workspace_resource() FROM PUBLIC;');
  });

  it('não apaga nem altera dado antigo (só a troca temporária do clientId, desfeita na mesma transação)', () => {
    expect(sql).not.toMatch(/DELETE FROM public\.workspace_records/u);
    expect(sql).not.toMatch(/DROP TABLE/u);
    const updates = sql.match(/UPDATE public\.workspace_records/gu) ?? [];
    expect(updates).toHaveLength(2);
  });

  it('saldo da empresa por item do catálogo: tabela com RLS forçado, políticas exatas, sem DELETE e com razão adiado', () => {
    const table = block(sql, 'CREATE TABLE public.inventory_item_stock (', '\n);');
    expect(table).toContain('stock numeric(15,3) DEFAULT 0 NOT NULL');
    expect(table).toContain('CONSTRAINT inventory_item_stock_product_key UNIQUE (tenant_id, company_id, product_id)');
    expect(table).toContain('CHECK (product_id = COALESCE(variant_id, item_id))');
    expect(table).toContain('CHECK (stock >= (0)::numeric)');
    expect(table).toContain('REFERENCES public.catalog_items(tenant_id, company_id, id)');
    expect(table).toContain('REFERENCES public.catalog_item_variants(tenant_id, company_id, item_id, id)');
    expect(sql).toContain('ALTER TABLE public.inventory_item_stock FORCE ROW LEVEL SECURITY;');
    for (const policy of ['app_select', 'app_insert', 'app_update', 'migrator']) {
      expect(sql).toContain(`CREATE POLICY inventory_item_stock_${policy} ON public.inventory_item_stock`);
    }
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
    expect(sql).toContain('REVOKE ALL ON TABLE public.inventory_item_stock FROM PUBLIC;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.inventory_item_stock TO dz23_app;');
    expect(sql).not.toMatch(/^GRANT[^;]*DELETE[^;]*inventory_item_stock/mu);
    expect(sql).toContain('CREATE CONSTRAINT TRIGGER trg_inventory_item_stock_ledger AFTER INSERT OR UPDATE OF stock ON public.inventory_item_stock\n  DEFERRABLE INITIALLY DEFERRED');
    expect(block(sql, 'CREATE FUNCTION dz23_private.enforce_inventory_item_stock_ledger()', '\n$$;')).toContain("MESSAGE = 'PRODUCT_STOCK_LEDGER_REQUIRED'");
  });

  it('copia o saldo e o mínimo do produto antigo para o item de mesmo id ANTES de ligar o razão', () => {
    const seed = block(sql, 'INSERT INTO public.inventory_item_stock', 'ON CONFLICT (tenant_id, company_id, product_id) DO NOTHING;');
    expect(seed).toContain("w.data -> 'stock'");
    expect(seed).toContain("w.data -> 'minStock'");
    expect(seed).toContain('i.id = w.id');
    expect(seed).toContain("i.type = 'produto'");
    expect(sql.indexOf('INSERT INTO public.inventory_item_stock')).toBeLessThan(sql.indexOf('CREATE CONSTRAINT TRIGGER trg_inventory_item_stock_ledger'));
    // O corte (gatilho) vem depois da última sincronização.
    expect(sql.indexOf('CREATE TRIGGER trg_workspace_records_moved_resources')).toBeGreaterThan(sql.indexOf('ENABLE TRIGGER trg_workspace_activity'));
  });

  it('conferência final falha fechada', () => {
    const check = block(sql, 'DO $f2_corte_check$', '$f2_corte_check$;');
    for (const code of ['DZ23_F2_CORTE_LEGADOS_TRIGGER_MISSING', 'DZ23_F2_CORTE_LEGADOS_RLS_MISSING', 'DZ23_F2_CORTE_LEGADOS_POLICY_MISSING',
      'DZ23_F2_CORTE_LEGADOS_PRIVILEGE', 'DZ23_F2_CORTE_LEGADOS_APP_ACCESS_MISSING', 'DZ23_F2_CORTE_LEGADOS_FUNCTION_EXPOSED']) {
      expect(check).toContain(code);
    }
  });

  it('down tira o gatilho e o saldo novo, sem apagar o legado, e recusa se o saldo mudou depois do corte', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DZ23_F2_CORTE_LEGADOS_DOWN_ESTOQUE_MUDOU');
    expect(down).toContain('DROP TRIGGER IF EXISTS trg_workspace_records_moved_resources ON public.workspace_records;');
    expect(down).toContain('DROP FUNCTION IF EXISTS dz23_private.refuse_moved_workspace_resource();');
    expect(down).toContain('DROP TABLE IF EXISTS public.inventory_item_stock;');
    expect(down).not.toMatch(/DELETE FROM public\.workspace_records|UPDATE public\.workspace_records/u);
    expect(down.indexOf('DZ23_F2_CORTE_LEGADOS_DOWN_ESTOQUE_MUDOU')).toBeLessThan(down.indexOf('DROP TABLE'));
  });
});
