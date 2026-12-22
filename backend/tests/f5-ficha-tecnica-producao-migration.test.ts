import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRODUCTION_STATUSES } from '../api/src/inventory/production/index.js';
import { splitSqlStatements } from './helpers/f5-down-transacao.js';

/*
 * F5-B6: migração 20261213000650_f5_ficha_tecnica_producao.sql (teste estático; o efeito no banco fica em
 * f5-ficha-tecnica-producao.integration.test.ts, banco descartável dz23_f5_b6). ADR-0007 §2.2, §2.9 (f), §2.10; plano Tarefa B6:
 *   1. inventory_bills_of_materials (versão, vigência valid_from/valid_to, uma versão aberta por produto, imutável salvo o fim
 *      de vigência) e inventory_bom_items (quantidade numeric(14,4) > 0 por unidade do acabado, só-inserção, componente ≠
 *      produto recusado pelo banco);
 *   2. production_orders (rascunho | concluida | cancelada | estornada; quantidade numeric(15,3) > 0; valores em centavos com
 *      CHECK, acabado = consumido + adicional; chaves da criação, conclusão e estorno únicas) e production_order_items
 *      (retrato do consumo, 0,000 = arredondou para zero, só-inserção);
 *   3. RLS ENABLE + FORCE, GRANT mínimo (sem DELETE; UPDATE só em valid_to e nas colunas de estado), funções SECURITY INVOKER
 *      com search_path=pg_catalog e dono dz23_migrator, bloco final que confere tudo;
 *   4. down/ (padrão FIX-F5-O3): papel e transação conferidos e TODAS as mudanças no MESMO DO; recusa com dado.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000650_f5_ficha_tecnica_producao.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const TABLES = ['inventory_bills_of_materials', 'inventory_bom_items', 'production_orders', 'production_order_items'];
const FUNCTIONS = ['dz23_private.f5_inventory_boms_guard()', 'dz23_private.f5_inventory_production_no_delete()', 'dz23_private.f5_inventory_production_lines_reject()',
  'dz23_private.f5_inventory_bom_items_insert_check()', 'dz23_private.f5_production_orders_guard()', 'dz23_private.f5_production_order_items_insert_check()'];

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('F5-B6: migração da ficha técnica e da produção (estático)', () => {
  it('ordena depois da B5 (000600) e antes da C3 (000700); confere papel e dependências (razão v2 da B1); bloco padrão', () => {
    expect(name > '20261213000600').toBe(true);
    expect(name < '20261213000700').toBe(true);
    expect(code).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_MIGRATION_ROLE:%'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_DEPENDENCY_MISSING:%'");
    expect(code).toContain("'public.inventory_locations', 'public.inventory_lots', 'public.inventory_item_stock', 'public.catalog_items'");
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/\bCONCURRENTLY\b|(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP COLUMN|DROP TABLE|^\s*TRUNCATE|DELETE FROM/mu);
    // Nenhuma tabela existente muda (só tabelas novas apontando para elas).
    expect(code).not.toMatch(/ALTER TABLE public\.(inventory_|catalog_)(?!bills_of_materials|bom_items)\w+ (ADD|DROP|ALTER)/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('ficha: versão ≥ 1 única por produto, vigência (fim ≥ início − 1), UMA versão aberta por produto, produto = item ou variação, chave idempotente', () => {
    const table = block(code, 'CREATE TABLE public.inventory_bills_of_materials (', '\n);');
    for (const column of ['id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL', 'version integer NOT NULL',
      'valid_from date NOT NULL', 'valid_to date,', 'created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL', 'created_by text NOT NULL', 'updated_by text']) {
      expect(table, column).toContain(column);
    }
    expect(table).toContain('CONSTRAINT inventory_bills_of_materials_version_key UNIQUE (tenant_id, company_id, product_id, version)');
    expect(table).toContain('CHECK (((valid_to IS NULL) OR (valid_to >= (valid_from - 1))))');
    expect(table).toContain('CHECK ((product_id = COALESCE(variant_id, item_id)))');
    expect(table).toContain('REFERENCES public.catalog_items (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(table).toContain('REFERENCES public.catalog_item_variants (tenant_id, company_id, item_id, id) ON DELETE RESTRICT');
    expect(table).toContain('CONSTRAINT inventory_bills_of_materials_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key)');
    expect(code).toContain('CREATE UNIQUE INDEX inventory_bills_of_materials_open_key ON public.inventory_bills_of_materials USING btree (tenant_id, company_id, product_id)\n  WHERE (valid_to IS NULL);');
    const guard = block(code, 'CREATE FUNCTION dz23_private.f5_inventory_boms_guard()', '$bom_guard$;');
    expect(guard).toContain('IF OLD.valid_to IS NOT NULL OR NEW.valid_to IS NULL THEN');
    for (const column of ['product_id', 'version', 'valid_from', 'notes', 'idempotency_key', 'request_sha256', 'created_at', 'created_by']) {
      expect(guard, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    }
  });

  it('componentes: quantidade numeric(14,4) > 0 por unidade do acabado, um por produto, só-inserção, só na transação da versão, componente ≠ produto', () => {
    const table = block(code, 'CREATE TABLE public.inventory_bom_items (', '\n);');
    expect(table).toContain('quantity numeric(14,4) NOT NULL');
    expect(table).toContain('CHECK ((quantity > (0)::numeric))');
    expect(table).toContain('CONSTRAINT inventory_bom_items_product_key UNIQUE (tenant_id, company_id, bom_id, product_id)');
    expect(table).toContain('REFERENCES public.inventory_bills_of_materials (tenant_id, company_id, id) ON DELETE RESTRICT');
    const check = block(code, 'CREATE FUNCTION dz23_private.f5_inventory_bom_items_insert_check()', '$bom_items_check$;');
    expect(check).toContain("RAISE EXCEPTION 'BOM_SELF_REFERENCE'");
    expect(check).toContain('v_created <> pg_catalog.now()');
    expect(code).toContain('CREATE TRIGGER trg_inventory_bom_items_append_only BEFORE UPDATE OR DELETE ON public.inventory_bom_items');
    expect(code).toContain('CREATE TRIGGER trg_inventory_bom_items_insert_check BEFORE INSERT ON public.inventory_bom_items');
  });

  it('ordem: estados do serviço, quantidade numeric(15,3) > 0, valores em centavos com CHECK (acabado = consumido + adicional), ficha do MESMO produto, chaves únicas', () => {
    const table = block(code, 'CREATE TABLE public.production_orders (', '\n);');
    expect(PRODUCTION_STATUSES).toEqual(['rascunho', 'concluida', 'cancelada', 'estornada']);
    expect(table).toContain(`CHECK ((status = ANY (ARRAY[${PRODUCTION_STATUSES.map((status) => `'${status}'::text`).join(', ')}])))`);
    expect(table).toContain("status text DEFAULT 'rascunho'::text NOT NULL");
    expect(table).toContain('quantity numeric(15,3) NOT NULL');
    expect(table).toContain('CHECK ((quantity > (0)::numeric))');
    for (const column of ['extra_cost_cents bigint', 'consumed_value_cents bigint', 'output_value_cents bigint', 'reversed_output_value_cents bigint', 'reverse_cost_difference_cents bigint']) {
      expect(table, column).toContain(column);
    }
    expect(table).toContain('(output_value_cents = (consumed_value_cents + extra_cost_cents))');
    expect(table).toContain("((extra_cost_cents >= 0) AND (extra_cost_cents <= '9007199254740991'::bigint))");
    expect(table).toContain('(reversed_consumed_value_cents = consumed_value_cents)');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, bom_id, product_id)\n      REFERENCES public.inventory_bills_of_materials (tenant_id, company_id, id, product_id) ON DELETE RESTRICT');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, location_id)\n      REFERENCES public.inventory_locations (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(code).toContain('CREATE UNIQUE INDEX production_orders_complete_key ON public.production_orders USING btree (tenant_id, company_id, complete_idempotency_key)\n  WHERE (complete_idempotency_key IS NOT NULL);');
    expect(code).toContain('CREATE UNIQUE INDEX production_orders_reverse_key ON public.production_orders USING btree (tenant_id, company_id, reverse_idempotency_key)\n  WHERE (reverse_idempotency_key IS NOT NULL);');
    const guard = block(code, 'CREATE FUNCTION dz23_private.f5_production_orders_guard()', '$production_guard$;');
    expect(guard).toContain("IF NOT ((OLD.status = 'rascunho' AND NEW.status IN ('concluida', 'cancelada')) OR (OLD.status = 'concluida' AND NEW.status = 'estornada'))\n     OR NEW.version <> OLD.version + 1 THEN");
    for (const column of ['bom_id', 'location_id', 'quantity', 'output_lot_code', 'idempotency_key', 'request_sha256']) expect(guard, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
  });

  it('retrato do consumo: fator numeric(14,4), quantidade numeric(15,3) ≥ 0 com rounded_to_zero = (quantidade = 0), só-inserção na transação da ordem', () => {
    const table = block(code, 'CREATE TABLE public.production_order_items (', '\n);');
    expect(table).toContain('factor numeric(14,4) NOT NULL');
    expect(table).toContain('quantity numeric(15,3) NOT NULL');
    expect(table).toContain('CHECK (((quantity >= (0)::numeric) AND (rounded_to_zero = (quantity = (0)::numeric))))');
    expect(table).toContain('REFERENCES public.production_orders (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(block(code, 'CREATE FUNCTION dz23_private.f5_production_order_items_insert_check()', '$production_items_check$;')).toContain("v_status <> 'rascunho'");
    expect(code).toContain('CREATE TRIGGER trg_production_order_items_append_only BEFORE UPDATE OR DELETE ON public.production_order_items');
  });

  it('funções SECURITY INVOKER, search_path=pg_catalog, dono dz23_migrator, sem EXECUTE para PUBLIC; nada de advisory lock na migração', () => {
    for (const fn of FUNCTIONS) {
      const body = block(code, `CREATE FUNCTION ${fn}`, 'AS $');
      expect(body, fn).toContain('LANGUAGE plpgsql SECURITY INVOKER');
      expect(body, fn).toContain("SET search_path TO 'pg_catalog'");
      expect(code).toContain(`ALTER FUNCTION ${fn} OWNER TO dz23_migrator;`);
      expect(code).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`);
    }
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(code).not.toMatch(/pg_advisory/u);
  });

  it('RLS ENABLE + FORCE com políticas por dz23.tenant_id/company_id; GRANT mínimo; bloco final confere RLS, políticas, privilégios, gatilhos e funções', () => {
    for (const table of TABLES) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(code).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app`);
      expect(code).toContain(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app`);
      expect(code).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator USING (true) WITH CHECK (true);`);
      expect(code).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(code).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    }
    expect(code).not.toMatch(/CREATE POLICY \w+ ON public\.(inventory_bom_items|production_order_items) FOR UPDATE/u);
    expect(code).toContain('GRANT UPDATE (valid_to, updated_by) ON TABLE public.inventory_bills_of_materials TO dz23_app;');
    expect(code).toMatch(/GRANT UPDATE \(status, version, completed_at, [^)]*updated_by\) ON TABLE public\.production_orders TO dz23_app;/u);
    expect(code).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
    const check = block(code, 'DO $f5b6_check$', '$f5b6_check$;');
    for (const guard of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'TRIGGER_MISSING', 'FUNCTION_UNSAFE', 'INDEX_MISSING', 'SECURITY_DEFINER_OWNER']) {
      expect(check, guard).toContain(`DZ23_F5_FICHA_TECNICA_PRODUCAO_${guard}`);
    }
    expect(check).toContain("'search_path=pg_catalog' = ANY (p.proconfig)");
  });

  it('down/ (padrão FIX-F5-O3): marca da transação, papel antes da guarda, TODAS as mudanças dentro do MESMO DO; recusa com dado; tira só o que a ida criou', () => {
    expect(down).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(downCode).toContain("SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);\nDO $f5b6_down$");
    const role = downCode.indexOf("RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_MIGRATION_ROLE:%'");
    const guard = downCode.indexOf("IF pg_catalog.txid_current_if_assigned() IS NULL\n     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN\n    RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_DOWN_NOT_IN_TRANSACTION'");
    expect(role).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(role);
    expect(downCode.indexOf('DZ23_F5_FICHA_TECNICA_PRODUCAO_DOWN_HAS_ROWS')).toBeLessThan(downCode.indexOf('DROP TABLE'));
    const statements = [...TABLES].reverse().map((table) => `DROP TABLE IF EXISTS public.${table};`).concat(FUNCTIONS.map((fn) => `DROP FUNCTION IF EXISTS ${fn};`));
    const doBlock = block(downCode, 'DO $f5b6_down$', '$f5b6_down$;');
    for (const statement of statements) expect(doBlock, statement).toContain(statement);
    // Fora do DO só o marcador e os SET (em autocommit, nada muda quando a guarda recusa).
    const outside = splitSqlStatements(down).filter((statement) => !statement.includes('$f5b6_down$')).map((statement) => statement.replace(/--[^\n]*/gu, '').trim());
    expect(outside).toEqual(["SET LOCAL lock_timeout = '5s';", 'SET LOCAL client_min_messages = warning;', "SELECT pg_catalog.set_config('search_path', '', true);",
      "SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);", 'SET LOCAL search_path TO DEFAULT;']);
    expect(downCode).not.toMatch(/DROP TABLE[^;]*(inventory_lots|inventory_locations|inventory_item_stock|catalog_)/u);
  });
});
