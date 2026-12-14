import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { TRANSFER_STATUSES } from '../api/src/inventory/transfers/index.js';

/*
 * F5-B4: migração 20261213000550_f5_transferencias.sql (teste estático; o efeito no banco fica em
 * f5-transferencias.integration.test.ts, banco descartável dz23_f5_b4). ADR-0007 §2.8, §2.9 (e), §2.10; plano Tarefa B4:
 *   1. inventory_transfers (rascunho | concluida | cancelada; origem ≠ destino; chave do pedido e da conclusão únicas; valor
 *      real em centavos com CHECK) e inventory_transfer_items (quantidade numeric(15,3) > 0, uma linha por produto × lote,
 *      FKs compostas, só-inserção);
 *   2. inventory_blocks ganha a chave de idempotência (nula nas linhas antigas) com índice único parcial;
 *   3. RLS ENABLE + FORCE, GRANT mínimo (sem DELETE; UPDATE só nas colunas de estado), funções SECURITY INVOKER com
 *      search_path=pg_catalog e dono dz23_migrator, bloco final que confere tudo;
 *   4. down/ recusa fora de transação e com dado, e tira só o que a ida criou.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000550_f5_transferencias.sql';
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

describe('F5-B4: migração das transferências (estático)', () => {
  it('ordena depois da C2 (000500) e antes da B5 (000600); confere papel e dependências (razão v2 da B1)', () => {
    expect(name > '20261213000500').toBe(true);
    expect(name < '20261213000600').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_MIGRATION_ROLE:%'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_DEPENDENCY_MISSING:%'");
    expect(code).toContain("'public.inventory_locations', 'public.inventory_lots', 'public.inventory_item_stock', 'public.inventory_blocks'");
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/\bCONCURRENTLY\b/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('inventory_transfers: estados do plano, origem ≠ destino, colunas padrão, chave idempotente, valor em centavos com CHECK, FKs compostas', () => {
    const table = block(code, 'CREATE TABLE public.inventory_transfers (', '\n);');
    expect(TRANSFER_STATUSES).toEqual(['rascunho', 'concluida', 'cancelada']);
    expect(table).toContain(`CHECK ((status = ANY (ARRAY[${TRANSFER_STATUSES.map((status) => `'${status}'::text`).join(', ')}])))`);
    expect(table).toContain("status text DEFAULT 'rascunho'::text NOT NULL");
    expect(table).toContain('CHECK ((from_location_id <> to_location_id))');
    for (const column of ['id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL',
      'created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL', 'updated_at timestamp with time zone', 'created_by text NOT NULL', 'updated_by text',
      'version integer DEFAULT 1 NOT NULL', 'completed_value_cents bigint']) {
      expect(table, column).toContain(column);
    }
    expect(table).toContain('CONSTRAINT inventory_transfers_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key)');
    expect(table).toContain("(completed_value_cents >= 0) AND (completed_value_cents <= '9007199254740991'::bigint)");
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, from_location_id)\n      REFERENCES public.inventory_locations (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, to_location_id)\n      REFERENCES public.inventory_locations (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(code).toContain('CREATE UNIQUE INDEX inventory_transfers_complete_key ON public.inventory_transfers USING btree (tenant_id, company_id, complete_idempotency_key)\n  WHERE (complete_idempotency_key IS NOT NULL);');
  });

  it('inventory_transfer_items: quantidade numeric(15,3) > 0, uma linha por produto × lote, FKs para transferência, saldo da empresa e lote; só-inserção', () => {
    const table = block(code, 'CREATE TABLE public.inventory_transfer_items (', '\n);');
    expect(table).toContain('quantity numeric(15,3) NOT NULL');
    expect(table).toContain('CHECK ((quantity > (0)::numeric))');
    expect(table).toContain('UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, transfer_id, product_id, lot_id)');
    expect(table).toContain('REFERENCES public.inventory_transfers (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(table).toContain('REFERENCES public.inventory_item_stock (tenant_id, company_id, product_id) ON DELETE RESTRICT');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, lot_id, product_id)\n      REFERENCES public.inventory_lots (tenant_id, company_id, id, product_id) ON DELETE RESTRICT');
    expect(code).toContain('CREATE TRIGGER trg_inventory_transfer_items_append_only BEFORE UPDATE OR DELETE ON public.inventory_transfer_items\n  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_transfer_items_reject();');
    expect(code).toContain('CREATE TRIGGER trg_inventory_transfer_items_no_truncate BEFORE TRUNCATE ON public.inventory_transfer_items');
  });

  it('inventory_blocks: chave de idempotência nula nas linhas antigas, CHECK de formato e índice único parcial (sem UPDATE/DELETE para o app)', () => {
    expect(code).toContain('ALTER TABLE public.inventory_blocks\n  ADD COLUMN idempotency_key text,\n  ADD COLUMN request_sha256 text;');
    expect(code).toContain("(pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128) AND (request_sha256 ~ '^[0-9a-f]{64}$'::text)");
    expect(code).toContain('CREATE UNIQUE INDEX inventory_blocks_idempotency_key ON public.inventory_blocks USING btree (tenant_id, company_id, idempotency_key)\n  WHERE (idempotency_key IS NOT NULL);');
    expect(code).not.toMatch(/GRANT [^;]*ON TABLE public\.inventory_blocks/u);
  });

  it('guarda da transferência: nasce rascunho v1; só rascunho → concluida | cancelada com versão + 1; pedido imutável; nada é apagado', () => {
    const guard = block(code, 'CREATE FUNCTION dz23_private.f5_inventory_transfers_guard()', '$transfer_guard$;');
    expect(guard).toContain("IF NEW.status <> 'rascunho' OR NEW.version <> 1");
    expect(guard).toContain("IF OLD.status <> 'rascunho' OR NEW.status NOT IN ('concluida', 'cancelada') OR NEW.version <> OLD.version + 1 THEN");
    for (const column of ['from_location_id', 'to_location_id', 'reason', 'idempotency_key', 'request_sha256', 'created_at', 'created_by']) {
      expect(guard, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    }
    expect(code).toContain('CREATE TRIGGER trg_inventory_transfers_guard BEFORE INSERT OR UPDATE ON public.inventory_transfers');
    expect(code).toContain('CREATE TRIGGER trg_inventory_transfers_no_delete BEFORE DELETE ON public.inventory_transfers');
    expect(code).toContain('CREATE TRIGGER trg_inventory_transfers_no_truncate BEFORE TRUNCATE ON public.inventory_transfers');
  });

  it('funções SECURITY INVOKER, search_path=pg_catalog, dono dz23_migrator, sem EXECUTE para PUBLIC', () => {
    for (const fn of ['dz23_private.f5_inventory_transfers_guard()', 'dz23_private.f5_inventory_transfers_no_delete()', 'dz23_private.f5_inventory_transfer_items_reject()']) {
      const body = block(code, `CREATE FUNCTION ${fn}`, 'AS $');
      expect(body, fn).toContain('LANGUAGE plpgsql SECURITY INVOKER');
      expect(body, fn).toContain("SET search_path TO 'pg_catalog'");
      expect(code).toContain(`ALTER FUNCTION ${fn} OWNER TO dz23_migrator;`);
      expect(code).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`);
    }
    expect(code).not.toMatch(/SECURITY DEFINER/u);
  });

  it('RLS ENABLE + FORCE com políticas por dz23.tenant_id/company_id; GRANT mínimo; bloco final confere RLS, políticas, privilégios, gatilhos e funções', () => {
    for (const table of ['inventory_transfers', 'inventory_transfer_items']) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(code).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app`);
      expect(code).toContain(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app`);
      expect(code).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator USING (true) WITH CHECK (true);`);
      expect(code).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(code).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    }
    expect(code).toContain('CREATE POLICY inventory_transfers_app_update ON public.inventory_transfers FOR UPDATE TO dz23_app');
    expect(code).not.toMatch(/CREATE POLICY \w+ ON public\.inventory_transfer_items FOR UPDATE/u);
    expect(code).toContain("USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))");
    expect(code).toContain('GRANT UPDATE (status, version, completed_at, completed_by, complete_idempotency_key, completed_value_cents, cancelled_at, cancelled_by, cancel_reason,\n  updated_by) ON TABLE public.inventory_transfers TO dz23_app;');
    expect(code).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
    const check = block(code, 'DO $f5b4_check$', '$f5b4_check$;');
    for (const guard of ['DZ23_F5_TRANSFERENCIAS_RLS_MISSING', 'DZ23_F5_TRANSFERENCIAS_POLICY_MISSING', 'DZ23_F5_TRANSFERENCIAS_PRIVILEGE', 'DZ23_F5_TRANSFERENCIAS_TRIGGER_MISSING',
      'DZ23_F5_TRANSFERENCIAS_FUNCTION_UNSAFE', 'DZ23_F5_TRANSFERENCIAS_INDEX_MISSING', 'DZ23_F5_TRANSFERENCIAS_SECURITY_DEFINER_OWNER']) {
      expect(check, guard).toContain(guard);
    }
    expect(check).toContain("'search_path=pg_catalog' = ANY (p.proconfig)");
  });

  it('down/: recusa fora de transação, com papel errado e com dado; tira só o que a ida criou', () => {
    expect(down).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    // Padrão do FIX-F5-O2: marca da transação logo antes do DO da guarda (sem relógio).
    expect(downCode).toContain("SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);\nDO $f5b4_down$");
    expect(downCode).toContain("IF pg_catalog.txid_current_if_assigned() IS NULL\n     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN\n    RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_DOWN_NOT_IN_TRANSACTION'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_MIGRATION_ROLE:%'");
    expect(downCode.match(/DZ23_F5_TRANSFERENCIAS_DOWN_HAS_ROWS/gu)?.length).toBe(3);
    // Recusa antes de qualquer mudança.
    expect(downCode.indexOf('DZ23_F5_TRANSFERENCIAS_DOWN_HAS_ROWS')).toBeLessThan(downCode.indexOf('DROP TABLE'));
    for (const statement of ['DROP TABLE IF EXISTS public.inventory_transfer_items;', 'DROP TABLE IF EXISTS public.inventory_transfers;',
      'DROP FUNCTION IF EXISTS dz23_private.f5_inventory_transfers_guard();', 'DROP FUNCTION IF EXISTS dz23_private.f5_inventory_transfers_no_delete();',
      'DROP FUNCTION IF EXISTS dz23_private.f5_inventory_transfer_items_reject();',
      'DROP INDEX IF EXISTS public.inventory_blocks_idempotency_key;', 'ALTER TABLE public.inventory_blocks DROP CONSTRAINT IF EXISTS inventory_blocks_idempotency_check;',
      'ALTER TABLE public.inventory_blocks DROP COLUMN IF EXISTS request_sha256;', 'ALTER TABLE public.inventory_blocks DROP COLUMN IF EXISTS idempotency_key;']) {
      expect(downCode, statement).toContain(statement);
    }
    // O resto do bloqueio é da F5-B1 e fica.
    expect(downCode).not.toMatch(/DROP TABLE[^;]*inventory_blocks/u);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
