import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { COUNT_STATUSES } from '../api/src/inventory/counts/index.js';

/*
 * F5-B5: migração 20261213000600_f5_inventario.sql (teste estático; o efeito no banco fica em f5-inventario.integration.test.ts,
 * banco descartável dz23_f5_b5). Plano: Tarefa B5; ADR-0007 §2.6 (2), §2.9 T1, §2.10:
 *   1. inventory_counts (aberta | contando | em_revisao | aprovada | cancelada; retrato do razão `snapshot_mark` em pg_snapshot;
 *      chave da abertura e da aprovação únicas; um inventário ativo por depósito; valores reais em centavos com CHECK);
 *   2. inventory_count_items (snapshot_qty e counted_qty numeric(15,3) ≥ 0, quem contou, quando e a marca do razão no instante
 *      da contagem; recount_of — uma recontagem por linha; uma linha-base por produto × lote × lote novo; nada é apagado e a
 *      contagem só é gravada uma vez por linha);
 *   3. RLS ENABLE + FORCE, GRANT mínimo (sem DELETE; UPDATE só nas colunas de estado/contagem), funções SECURITY INVOKER com
 *      search_path=pg_catalog e dono dz23_migrator, bloco final que confere tudo;
 *   4. down/: papel → transação marcada, e TODAS as mudanças dentro do mesmo DO (padrão do FIX-F5-O3); recusa com dado.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000600_f5_inventario.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('F5-B5: migração do inventário (estático)', () => {
  it('ordena depois da B4 (000550) e antes da B6 (000650); confere papel e dependências (razão v2 e a marca de transação da B2)', () => {
    expect(name > '20261213000550').toBe(true);
    expect(name < '20261213000650').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_INVENTARIO_MIGRATION_ROLE:%'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_INVENTARIO_DEPENDENCY_MISSING:%'");
    expect(code).toContain("'public.inventory_locations', 'public.inventory_lots', 'public.inventory_stock_movements'");
    // A marca do razão (ledger_xact_id, migração 000370 da B2) é a base do recorte "movimentos entre o snapshot e a contagem".
    expect(code).toContain("column_name = 'ledger_xact_id'");
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/\bCONCURRENTLY\b/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('inventory_counts: estados do plano, colunas padrão, retrato do razão, chaves idempotentes, um ativo por depósito, valores em centavos com CHECK, FK composta', () => {
    const table = block(code, 'CREATE TABLE public.inventory_counts (', '\n);');
    expect(COUNT_STATUSES).toEqual(['aberta', 'contando', 'em_revisao', 'aprovada', 'cancelada']);
    expect(table).toContain(`CHECK ((status = ANY (ARRAY[${COUNT_STATUSES.map((status) => `'${status}'::text`).join(', ')}])))`);
    expect(table).toContain("status text DEFAULT 'aberta'::text NOT NULL");
    for (const column of ['id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL',
      'created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL', 'updated_at timestamp with time zone', 'created_by text NOT NULL', 'updated_by text',
      'version integer DEFAULT 1 NOT NULL', 'blind boolean NOT NULL', 'snapshot_mark pg_catalog.pg_snapshot NOT NULL', 'product_ids uuid[]',
      'approved_shortage_cents bigint', 'approved_surplus_cents bigint']) {
      expect(table, column).toContain(column);
    }
    expect(table).toContain('CONSTRAINT inventory_counts_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key)');
    expect(table).toContain("(approved_shortage_cents >= 0) AND (approved_shortage_cents <= '9007199254740991'::bigint)");
    expect(table).toContain("(approved_surplus_cents >= 0) AND (approved_surplus_cents <= '9007199254740991'::bigint)");
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, location_id)\n      REFERENCES public.inventory_locations (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(code).toContain('CREATE UNIQUE INDEX inventory_counts_approve_key ON public.inventory_counts USING btree (tenant_id, company_id, approve_idempotency_key)\n  WHERE (approve_idempotency_key IS NOT NULL);');
    expect(code).toContain("CREATE UNIQUE INDEX inventory_counts_one_active_per_location ON public.inventory_counts USING btree (tenant_id, company_id, location_id)\n  WHERE (status = ANY (ARRAY['aberta'::text, 'contando'::text, 'em_revisao'::text]));");
  });

  it('inventory_count_items: snapshot e contado numeric(15,3) ≥ 0, quem contou/quando/marca juntos, recount_of único, uma linha-base por chave, FKs compostas', () => {
    const table = block(code, 'CREATE TABLE public.inventory_count_items (', '\n);');
    expect(table).toContain('snapshot_qty numeric(15,3) NOT NULL');
    expect(table).toContain('counted_qty numeric(15,3)');
    expect(table).toContain('CHECK ((snapshot_qty >= (0)::numeric))');
    expect(table).toContain('CHECK (((counted_qty IS NULL) OR (counted_qty >= (0)::numeric)))');
    expect(table).toContain('counted_mark pg_catalog.pg_snapshot');
    expect(table).toContain('((counted_qty IS NULL) = (counted_by IS NULL)) AND ((counted_qty IS NULL) = (counted_at IS NULL)) AND ((counted_qty IS NULL) = (counted_mark IS NULL))');
    expect(table).toContain('((recount_of IS NULL) OR (counted_qty IS NOT NULL))');
    expect(table).toContain('((new_lot_code IS NULL) OR (lot_id IS NULL))');
    expect(table).toContain('REFERENCES public.inventory_counts (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, lot_id, product_id)\n      REFERENCES public.inventory_lots (tenant_id, company_id, id, product_id) ON DELETE RESTRICT');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, recount_of)\n      REFERENCES public.inventory_count_items (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(code).toContain('CREATE UNIQUE INDEX inventory_count_items_recount_key ON public.inventory_count_items USING btree (tenant_id, company_id, recount_of)\n  WHERE (recount_of IS NOT NULL);');
    expect(code).toContain('CREATE UNIQUE INDEX inventory_count_items_base_line_key ON public.inventory_count_items USING btree (tenant_id, company_id, count_id, line_key)\n  WHERE (recount_of IS NULL);');
  });

  it('guardas: inventário nasce aberto v1, transições do plano com versão + 1, imutáveis e nada apagado; linha: contagem gravada uma vez, resto imutável', () => {
    const guard = block(code, 'CREATE FUNCTION dz23_private.f5_inventory_counts_guard()', '$count_guard$;');
    expect(guard).toContain("IF NEW.status <> 'aberta' OR NEW.version <> 1");
    expect(guard).toContain('NEW.version <> OLD.version + 1');
    for (const transition of ["(OLD.status = 'aberta' AND NEW.status IN ('contando', 'cancelada'))", "(OLD.status = 'contando' AND NEW.status IN ('contando', 'em_revisao', 'cancelada'))",
      "(OLD.status = 'em_revisao' AND NEW.status IN ('em_revisao', 'aprovada', 'cancelada'))"]) {
      expect(guard, transition).toContain(transition);
    }
    for (const column of ['location_id', 'blind', 'product_ids', 'reason', 'opened_at', 'idempotency_key', 'request_sha256', 'created_at', 'created_by']) {
      expect(guard, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    }
    // pg_snapshot não tem operador de igualdade: compara pelo texto.
    expect(guard).toContain('NEW.snapshot_mark::text IS DISTINCT FROM OLD.snapshot_mark::text');
    const items = block(code, 'CREATE FUNCTION dz23_private.f5_inventory_count_items_guard()', '$count_items_guard$;');
    expect(items).toContain('IF OLD.counted_qty IS NOT NULL OR NEW.counted_qty IS NULL THEN');
    for (const column of ['count_id', 'line_key', 'product_id', 'lot_id', 'new_lot_code', 'snapshot_qty', 'recount_of', 'created_at', 'created_by']) {
      expect(items, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    }
    expect(code).toContain('CREATE TRIGGER trg_inventory_counts_guard BEFORE INSERT OR UPDATE ON public.inventory_counts');
    expect(code).toContain('CREATE TRIGGER trg_inventory_counts_no_delete BEFORE DELETE ON public.inventory_counts');
    expect(code).toContain('CREATE TRIGGER trg_inventory_counts_no_truncate BEFORE TRUNCATE ON public.inventory_counts');
    expect(code).toContain('CREATE TRIGGER trg_inventory_count_items_guard BEFORE INSERT OR UPDATE ON public.inventory_count_items');
    expect(code).toContain('CREATE TRIGGER trg_inventory_count_items_no_delete BEFORE DELETE ON public.inventory_count_items');
    expect(code).toContain('CREATE TRIGGER trg_inventory_count_items_no_truncate BEFORE TRUNCATE ON public.inventory_count_items');
  });

  it('funções SECURITY INVOKER, search_path=pg_catalog, dono dz23_migrator, sem EXECUTE para PUBLIC', () => {
    for (const fn of ['dz23_private.f5_inventory_counts_guard()', 'dz23_private.f5_inventory_counts_no_delete()', 'dz23_private.f5_inventory_count_items_guard()']) {
      const body = block(code, `CREATE FUNCTION ${fn}`, 'AS $');
      expect(body, fn).toContain('LANGUAGE plpgsql SECURITY INVOKER');
      expect(body, fn).toContain("SET search_path TO 'pg_catalog'");
      expect(code).toContain(`ALTER FUNCTION ${fn} OWNER TO dz23_migrator;`);
      expect(code).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`);
    }
    expect(code).not.toMatch(/SECURITY DEFINER/u);
  });

  it('RLS ENABLE + FORCE com políticas por dz23.tenant_id/company_id; GRANT mínimo (UPDATE só em colunas); bloco final confere tudo', () => {
    for (const table of ['inventory_counts', 'inventory_count_items']) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      for (const command of ['SELECT', 'INSERT', 'UPDATE']) expect(code).toContain(`CREATE POLICY ${table}_app_${command.toLowerCase()} ON public.${table} FOR ${command} TO dz23_app`);
      expect(code).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator USING (true) WITH CHECK (true);`);
      expect(code).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(code).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    }
    expect(code).toContain("USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))");
    expect(code).toContain('GRANT UPDATE (status, version, closed_at, closed_by, approved_at, approved_by, approve_idempotency_key, approve_preview_hash, approved_shortage_cents,\n  approved_surplus_cents, self_approved, cancelled_at, cancelled_by, cancel_reason, updated_by) ON TABLE public.inventory_counts TO dz23_app;');
    expect(code).toContain('GRANT UPDATE (counted_qty, counted_by, counted_at, counted_mark) ON TABLE public.inventory_count_items TO dz23_app;');
    expect(code).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
    const check = block(code, 'DO $f5b5_check$', '$f5b5_check$;');
    for (const guard of ['DZ23_F5_INVENTARIO_RLS_MISSING', 'DZ23_F5_INVENTARIO_POLICY_MISSING', 'DZ23_F5_INVENTARIO_PRIVILEGE', 'DZ23_F5_INVENTARIO_TRIGGER_MISSING',
      'DZ23_F5_INVENTARIO_FUNCTION_UNSAFE', 'DZ23_F5_INVENTARIO_INDEX_MISSING', 'DZ23_F5_INVENTARIO_SECURITY_DEFINER_OWNER']) {
      expect(check, guard).toContain(guard);
    }
    expect(check).toContain("'search_path=pg_catalog' = ANY (p.proconfig)");
  });

  it('down/: papel → transação marcada, recusa com dado e tira só o que a ida criou — TUDO dentro do mesmo DO (padrão do FIX-F5-O3)', () => {
    expect(down).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(downCode).toContain("SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);\nDO $f5b5_down$");
    const body = block(downCode, 'DO $f5b5_down$', '$f5b5_down$;');
    const role = body.indexOf("RAISE EXCEPTION 'DZ23_F5_INVENTARIO_MIGRATION_ROLE:%'");
    const tx = body.indexOf("RAISE EXCEPTION 'DZ23_F5_INVENTARIO_DOWN_NOT_IN_TRANSACTION'");
    expect(role).toBeGreaterThan(-1);
    expect(tx).toBeGreaterThan(role);
    expect(body).toContain("IF pg_catalog.txid_current_if_assigned() IS NULL\n     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN\n    RAISE EXCEPTION 'DZ23_F5_INVENTARIO_DOWN_NOT_IN_TRANSACTION'");
    expect(body.match(/DZ23_F5_INVENTARIO_DOWN_HAS_ROWS/gu)?.length).toBe(2);
    expect(body.indexOf('DZ23_F5_INVENTARIO_DOWN_HAS_ROWS')).toBeGreaterThan(tx);
    const statements = ['DROP TABLE IF EXISTS public.inventory_count_items;', 'DROP TABLE IF EXISTS public.inventory_counts;',
      'DROP FUNCTION IF EXISTS dz23_private.f5_inventory_counts_guard();', 'DROP FUNCTION IF EXISTS dz23_private.f5_inventory_counts_no_delete();',
      'DROP FUNCTION IF EXISTS dz23_private.f5_inventory_count_items_guard();'];
    for (const statement of statements) {
      expect(body, statement).toContain(statement);
      expect(body.indexOf(statement)).toBeGreaterThan(body.indexOf('DZ23_F5_INVENTARIO_DOWN_HAS_ROWS'));
    }
    // Fora do DO só o marcador e os SET LOCAL: nada muda o catálogo fora da guarda.
    const outside = downCode.replace(body, '');
    expect(outside).not.toMatch(/\b(DROP|ALTER|CREATE|DELETE|UPDATE|INSERT|TRUNCATE)\b/u);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
