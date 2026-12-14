import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-B1: migração 20261213000200_f5_razao_de_estoque_v2.sql (teste estático; o efeito no banco fica em
 * f5-razao-de-estoque-v2.integration.test.ts, banco descartável dz23_f5_b1). ADR-0007 §2.1, §2.6, §2.7, §2.8, §2.10,
 * achados P-02, P-03, P-09 e P-10.
 *   - tabelas novas: inventory_locations, inventory_lots, inventory_location_balances, inventory_reservations,
 *     inventory_blocks, inventory_settings (RLS ENABLE + FORCE, políticas por dz23.tenant_id/company_id, GRANT mínimo);
 *   - inventory_item_stock ganha stock_value_cents, cost_unknown e max_stock; catalog_items ganha tracks_lots e
 *     tracks_expiry;
 *   - o razão (inventory_stock_movements) ganha depósito, lote, valor, origem, estorno total (único) e devolução parcial
 *     (não única), fingerprint, os 17 tipos, o índice de effect_key FILTRADO por location_id IS NOT NULL (o por produto
 *     fica), só-inserção por gatilho e REVOKE UPDATE, DELETE do dz23_app;
 *   - dz23_private.round_half_even_cents (meio-par; o round do Postgres não serve) e o rateio pelo maior resto;
 *   - gatilho adiado do saldo da empresa estendido ao valor (só caminho novo) e gatilho adiado novo no depósito × lote;
 *   - abertura do legado (backfill) e relatório em legacy_migration_reports;
 *   - down/ recusa com dado de uso e devolve os privilégios da F2.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000200_f5_razao_de_estoque_v2.sql';
// FIX-F5-O1: arquivo sumido FALHA (antes devolvia '' e as asserções negativas passavam sozinhas).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

/** Os 17 tipos do razão (ADR-0007 §2.1; o `StockMovementKind` da B2 é esta mesma lista). */
const MOVEMENT_KINDS = [
  'entry', 'output', 'adjustment', 'pos_sale', 'pos_reversal',
  'purchase_receipt', 'purchase_return', 'sale_output', 'sale_reversal', 'transfer_out', 'transfer_in',
  'count_adjustment', 'production_consume', 'production_output', 'service_order_consume', 'service_order_reversal',
  'opening_balance',
] as const;

const NEW_TABLES = [
  'inventory_locations', 'inventory_lots', 'inventory_location_balances', 'inventory_reservations', 'inventory_blocks', 'inventory_settings',
] as const;

function withoutComments(text: string): string {
  return text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
}

function tableBlock(source: string, table: string): string {
  const start = source.indexOf(`CREATE TABLE public.${table} (`);
  expect(start, `CREATE TABLE ${table}`).toBeGreaterThan(-1);
  const end = source.indexOf('\n);', start);
  expect(end, `fim de ${table}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

function quotedList(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);
}

describe('F5-B1: migração do razão de estoque v2 (estático)', () => {
  it('existe, com o par em down/', () => {
    expect(sql.length).toBeGreaterThan(1000);
    expect(down.length).toBeGreaterThan(500);
  });

  it('bloco padrão: lock_timeout, papel dz23_migrator, search_path vazio, sem papel novo nem senha', () => {
    const code = withoutComments(sql);
    expect(code).toMatch(/^SET LOCAL lock_timeout = '5s';/mu);
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_RAZAO_MIGRATION_ROLE:%'");
    expect(code).toMatch(/DZ23_F5_RAZAO_DEPENDENCY_MISSING/u);
    expect(code).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
    expect(code).not.toMatch(/pg_advisory/u);
    // Nada de coluna antiga apagada nem tabela antiga derrubada nem esvaziada (expand, sem destruir dado).
    expect(code).not.toMatch(/DROP COLUMN|DROP TABLE|^\s*TRUNCATE|DELETE FROM/mu);
  });

  it('tabelas novas com colunas padrão, RLS ENABLE + FORCE e políticas por empresa', () => {
    for (const table of NEW_TABLES) {
      const block = tableBlock(sql, table);
      for (const column of ['id uuid', 'tenant_id text NOT NULL', 'company_id text NOT NULL', 'created_at timestamp with time zone', 'created_by text NOT NULL']) {
        expect(block, `${table}.${column}`).toContain(column);
      }
      expect(sql, `${table} ENABLE`).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, `${table} FORCE`).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql, `${table} política`).toMatch(new RegExp(`CREATE POLICY ${table}_app_select ON public\\.${table} FOR SELECT TO dz23_app\\s+USING \\(\\(tenant_id = pg_catalog\\.current_setting\\('dz23\\.tenant_id'::text, true\\)\\) AND \\(company_id = pg_catalog\\.current_setting\\('dz23\\.company_id'::text, true\\)\\)\\)`, 'u'));
      expect(sql, `${table} revoke`).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
    }
    // Só-inserção: bloqueios não têm UPDATE para o app; nenhuma tabela nova dá DELETE ao app.
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.inventory_blocks TO dz23_app;');
    for (const table of ['inventory_locations', 'inventory_lots', 'inventory_location_balances', 'inventory_reservations', 'inventory_settings']) {
      expect(sql, table).toContain(`GRANT SELECT, INSERT, UPDATE ON TABLE public.${table} TO dz23_app;`);
    }
    expect(withoutComments(sql)).not.toMatch(/GRANT [^;]*DELETE[^;]* TO dz23_app/u);
  });

  it('FIX-F5-O1: políticas de ESCRITA por empresa (INSERT com WITH CHECK, UPDATE com USING e WITH CHECK), sem DELETE; bloqueios sem UPDATE', () => {
    const code = withoutComments(sql);
    const scope = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";
    const statement = (start: string) => {
      const from = code.indexOf(start);
      expect(from, start).toBeGreaterThan(-1);
      return code.slice(from, code.indexOf(';', from));
    };
    for (const table of NEW_TABLES) {
      expect(statement(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app`), table).toContain(`WITH CHECK (${scope})`);
      expect(code, table).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator USING (true) WITH CHECK (true);`);
      expect(code, table).not.toMatch(new RegExp(`CREATE POLICY \\w+ ON public\\.${table} FOR (DELETE|ALL)`, 'u'));
    }
    for (const table of NEW_TABLES.filter((name) => name !== 'inventory_blocks')) {
      const update = statement(`CREATE POLICY ${table}_app_update ON public.${table} FOR UPDATE TO dz23_app`);
      expect(update, table).toContain(`USING (${scope})`);
      expect(update, table).toContain(`WITH CHECK (${scope})`);
    }
    expect(code).not.toMatch(/CREATE POLICY \w+ ON public\.inventory_blocks FOR UPDATE/u);
  });

  it('FIX-F5-O1: nenhum ON CONFLICT DO NOTHING sem alvo (depósitos pelo código, configuração pela empresa)', () => {
    const code = withoutComments(sql);
    expect(code).not.toMatch(/ON CONFLICT DO NOTHING/u);
    expect(code.match(/ON CONFLICT \(tenant_id, company_id, code\) DO NOTHING;/gu)).toHaveLength(2);
    expect(code).toContain(" ORDER BY scope.tenant_id, scope.company_id\nON CONFLICT (tenant_id, company_id) DO NOTHING;");
  });

  it('FIX-F5-O1: o down recusa fora de transação explícita ANTES de mudar qualquer coisa e não apaga depósito padrão editado', () => {
    const downCode = withoutComments(down);
    // FIX-F5-O2 (item 9): guarda sem relógio — o marcador da transação vem antes e a condição confere a mesma transação.
    const guard = `${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_RAZAO_DOWN_NOT_IN_TRANSACTION'`;
    expect(downCode).toContain(guard);
    expect(downCode).not.toContain('transaction_timestamp');
    const at = downCode.indexOf(guard);
    expect(downCode.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(downCode.indexOf(F5_DOWN_MARKER)).toBeLessThan(at);
    for (const change of ['LOCK TABLE', 'ALTER TABLE', 'DROP ', 'DELETE FROM', 'UPDATE public.']) {
      expect(downCode.indexOf(change), change).toBeGreaterThan(at);
    }
    // Depósito da abertura que alguém editou (updated_by de gente): recusa clara, antes de apagar.
    const edited = downCode.indexOf("RAISE EXCEPTION 'DZ23_F5_RAZAO_DOWN_DEPOSITO_EDITADO:%'");
    expect(edited).toBeGreaterThan(at);
    expect(edited).toBeLessThan(downCode.indexOf('DROP TABLE public.inventory_locations;'));
    expect(downCode).toContain("location.updated_by IS DISTINCT FROM 'system:migracao-f5-b1'");
  });

  it('depósito: código único, um padrão de venda por (empresa, unidade) inclusive sem unidade, unidade da empresa', () => {
    const block = tableBlock(sql, 'inventory_locations');
    expect(block).toContain('CONSTRAINT inventory_locations_code_key UNIQUE (tenant_id, company_id, code)');
    expect(block).toContain('FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id)');
    expect(block).toContain('CONSTRAINT inventory_locations_default_active_check CHECK ((NOT is_default_for_sales) OR active)');
    expect(sql).toContain('CREATE UNIQUE INDEX inventory_locations_default_for_sales_key ON public.inventory_locations USING btree (tenant_id, company_id, business_unit_id) NULLS NOT DISTINCT WHERE is_default_for_sales;');
    // Guarda: unidade não muda depois do 1º movimento; desativar com saldo → INVENTORY_LOCATION_HAS_STOCK.
    expect(sql).toContain('DZ23_INVENTORY_LOCATION_UNIT_LOCKED');
    expect(sql).toContain('DZ23_INVENTORY_LOCATION_HAS_STOCK');
  });

  it('lote, saldo por depósito × lote, reserva, bloqueio e configuração no formato da ADR-0007', () => {
    const lots = tableBlock(sql, 'inventory_lots');
    expect(lots).toContain('CONSTRAINT inventory_lots_code_key UNIQUE (tenant_id, company_id, product_id, code)');
    for (const column of ['manufactured_on date', 'expires_on date', 'supplier_party_id uuid']) expect(lots).toContain(column);
    expect(sql).toContain('ADD COLUMN tracks_lots boolean DEFAULT false NOT NULL');
    expect(sql).toContain('ADD COLUMN tracks_expiry boolean DEFAULT false NOT NULL');

    const balances = tableBlock(sql, 'inventory_location_balances');
    for (const column of ['on_hand numeric(15,3) DEFAULT 0 NOT NULL', 'reserved numeric(15,3) DEFAULT 0 NOT NULL', 'blocked numeric(15,3) DEFAULT 0 NOT NULL']) {
      expect(balances).toContain(column);
    }
    expect(balances).toContain('CONSTRAINT inventory_location_balances_key UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, location_id, product_id, lot_id)');
    expect(balances).toContain('CONSTRAINT inventory_location_balances_available_check CHECK (((reserved + blocked) <= on_hand))');

    const reservations = tableBlock(sql, 'inventory_reservations');
    expect(quotedList(/owner_kind_check CHECK \(\(owner_kind = ANY \(ARRAY\[([^\]]*)\]/u.exec(reservations)?.[1] ?? '')).toEqual(['venda', 'ordem_servico', 'manual']);
    expect(quotedList(/status_check CHECK \(\(status = ANY \(ARRAY\[([^\]]*)\]/u.exec(reservations)?.[1] ?? '')).toEqual(['ativa', 'consumida', 'liberada', 'expirada']);
    expect(sql).toContain("CREATE UNIQUE INDEX inventory_reservations_owner_active_key ON public.inventory_reservations USING btree (tenant_id, company_id, owner_kind, owner_id, owner_line_id) WHERE (status = 'ativa'::text);");

    const blocks = tableBlock(sql, 'inventory_blocks');
    expect(blocks).toContain('releases_block_id uuid');
    expect(blocks).toContain('released_at timestamp with time zone');
    expect(sql).toMatch(/CREATE TRIGGER trg_inventory_blocks_append_only BEFORE UPDATE OR DELETE ON public\.inventory_blocks FOR EACH ROW EXECUTE FUNCTION dz23_private\.inventory_reject_mutation\(\);/u);

    const settings = tableBlock(sql, 'inventory_settings');
    expect(settings).toContain('reserve_on_sales_order boolean DEFAULT false NOT NULL');
    expect(settings).toContain('expiry_alert_days integer DEFAULT 30 NOT NULL');
    expect(settings).toContain('CHECK (((expiry_alert_days >= 1) AND (expiry_alert_days <= 365)))');
  });

  it('saldo da empresa ganha valor em centavos (inteiro seguro), custo desconhecido e máximo', () => {
    expect(sql).toContain('ADD COLUMN stock_value_cents bigint DEFAULT 0 NOT NULL');
    expect(sql).toContain('ADD COLUMN cost_unknown boolean DEFAULT false NOT NULL');
    expect(sql).toContain('ADD COLUMN max_stock numeric(15,3)');
    expect(sql).toContain('CHECK (((stock_value_cents >= 0) AND (stock_value_cents <= 9007199254740991)))');
  });

  it('razão: colunas novas, 17 tipos, estorno único, devolução não única e exclusividade entre os dois', () => {
    for (const column of [
      'ADD COLUMN location_id uuid', 'ADD COLUMN lot_id uuid', 'ADD COLUMN value_cents bigint DEFAULT 0 NOT NULL',
      'ADD COLUMN previous_value_cents bigint', 'ADD COLUMN resulting_value_cents bigint', 'ADD COLUMN origin_kind text',
      'ADD COLUMN origin_id text', 'ADD COLUMN origin_line_id text', 'ADD COLUMN reverses_movement_id uuid',
      'ADD COLUMN returned_movement_id uuid', 'ADD COLUMN fingerprint text',
    ]) {
      expect(sql, column).toContain(column);
    }
    const kinds = /ADD CONSTRAINT inventory_stock_movements_movement_type_check CHECK \(\(movement_type = ANY \(ARRAY\[([^\]]*)\]/u.exec(sql);
    expect(kinds, 'CHECK dos tipos').not.toBeNull();
    expect(quotedList(kinds![1]!)).toEqual([...MOVEMENT_KINDS]);
    expect(sql).toContain('ADD CONSTRAINT inventory_stock_movements_reverses_key UNIQUE (tenant_id, company_id, reverses_movement_id)');
    expect(sql).not.toMatch(/UNIQUE \(tenant_id, company_id, returned_movement_id\)/u);
    expect(sql).toContain('CREATE INDEX idx_inventory_stock_movements_returned ON public.inventory_stock_movements USING btree (tenant_id, company_id, returned_movement_id) WHERE (returned_movement_id IS NOT NULL);');
    expect(sql).toContain('ADD CONSTRAINT inventory_stock_movements_reversal_kind_check CHECK (((reverses_movement_id IS NULL) OR (returned_movement_id IS NULL)))');
    // cost_difference_cents não é coluna do razão (ADR-0007 §2.5 (3)).
    expect(withoutComments(sql)).not.toContain('cost_difference_cents');
  });

  it('effect_key: índice único novo FILTRADO por location_id IS NOT NULL; o índice por produto dos legados fica (P-02)', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX uq_inventory_stock_movements_effect_key_v2 ON public.inventory_stock_movements USING btree (tenant_id, company_id, effect_key) WHERE ((effect_key IS NOT NULL) AND (location_id IS NOT NULL));');
    expect(withoutComments(sql)).not.toMatch(/DROP INDEX[^;]*uq_inventory_stock_movement_effect_product/u);
  });

  it('só-inserção no razão: gatilho e REVOKE UPDATE, DELETE do dz23_app (P-10)', () => {
    expect(sql).toMatch(/CREATE TRIGGER trg_inventory_stock_movements_append_only BEFORE UPDATE OR DELETE ON public\.inventory_stock_movements FOR EACH ROW EXECUTE FUNCTION dz23_private\.inventory_reject_mutation\(\);/u);
    expect(sql).toMatch(/CREATE TRIGGER trg_inventory_stock_movements_no_truncate BEFORE TRUNCATE ON public\.inventory_stock_movements FOR EACH STATEMENT EXECUTE FUNCTION dz23_private\.inventory_reject_mutation\(\);/u);
    expect(sql).toContain('REVOKE ALL ON TABLE public.inventory_stock_movements FROM dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.inventory_stock_movements TO dz23_app;');
  });

  it('meio-par em SQL: round_half_even_cents SECURITY INVOKER com search_path fixo; o backfill não usa o round do Postgres (P-09)', () => {
    expect(sql).toMatch(/CREATE FUNCTION dz23_private\.round_half_even_cents\(p_value numeric\) RETURNS bigint\s+LANGUAGE plpgsql IMMUTABLE STRICT SECURITY INVOKER\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.round_half_even_cents(numeric) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.round_half_even_cents(numeric) FROM PUBLIC;');
    const backfill = sql.slice(sql.indexOf('-- 9. Abertura do legado'));
    expect(backfill.length).toBeGreaterThan(100);
    expect(withoutComments(backfill)).not.toMatch(/pg_catalog\.round\(/u);
    expect(backfill).toContain('dz23_private.round_half_even_cents(');
    expect(backfill).toContain('dz23_private.allocate_cents_largest_remainder(');
  });

  it('gatilhos adiados: o da empresa confere o valor no caminho novo; o do depósito × lote exige movimento na transação', () => {
    expect(sql).toContain('CREATE OR REPLACE FUNCTION dz23_private.enforce_inventory_item_stock_ledger()');
    expect(sql).toContain('INVENTORY_STOCK_VALUE_LEDGER_REQUIRED');
    expect(sql).toContain('INVENTORY_ZERO_STOCK_WITH_VALUE');
    expect(sql).toMatch(/CREATE CONSTRAINT TRIGGER trg_inventory_item_stock_ledger AFTER INSERT OR UPDATE OF stock, stock_value_cents ON public\.inventory_item_stock\s+DEFERRABLE INITIALLY DEFERRED/u);
    expect(sql).toMatch(/CREATE CONSTRAINT TRIGGER trg_inventory_location_balances_ledger AFTER INSERT OR UPDATE OF on_hand ON public\.inventory_location_balances\s+DEFERRABLE INITIALLY DEFERRED/u);
    expect(sql).toContain('INVENTORY_LOCATION_BALANCE_LEDGER_REQUIRED');
  });

  it('backfill: Depósito principal e um por unidade, todos padrão de venda; abertura por produto e depósito; relatório', () => {
    const backfill = sql.slice(sql.indexOf('-- 9. Abertura do legado'));
    expect(backfill).toContain("'PRINCIPAL'");
    expect(backfill).toContain("'UN-' || unit.code");
    expect(backfill).toContain("'opening_balance'");
    expect(backfill).toContain("'opening:' ||");
    expect(backfill).toContain("'20261213000200_f5_razao_de_estoque_v2'");
    expect(backfill).toContain('public.legacy_migration_reports');
    // RLS durante o backfill: trava, NO FORCE e row_security off; o FORCE volta antes do fim.
    expect(backfill).toContain("SELECT pg_catalog.set_config('row_security', 'off', true);");
    expect(backfill).toContain('ALTER TABLE public.inventory_stock_movements NO FORCE ROW LEVEL SECURITY;');
    expect(backfill).toContain('ALTER TABLE public.inventory_stock_movements FORCE ROW LEVEL SECURITY;');
  });

  it('conferência final falha fechada (RLS, políticas, privilégios, gatilhos, funções e somas da abertura)', () => {
    const check = sql.slice(sql.indexOf('DO $f5b1_check$'));
    expect(check.length).toBeGreaterThan(500);
    for (const code of [
      'DZ23_F5_RAZAO_RLS', 'DZ23_F5_RAZAO_POLICIES', 'DZ23_F5_RAZAO_PRIVILEGE', 'DZ23_F5_RAZAO_TRIGGER', 'DZ23_F5_RAZAO_FUNCTION_UNSAFE',
      'DZ23_F5_RAZAO_SECURITY_DEFINER_OWNER',
    ]) {
      expect(check, code).toContain(code);
    }
    expect(sql).toContain('DZ23_F5_RAZAO_OPENING_MISMATCH');
    expect(sql).toContain('DZ23_F5_RAZAO_DEFAULT_LOCATION_MISSING');
  });

  it('down/: recusa com dado de uso, devolve UPDATE/DELETE ao dz23_app e volta o gatilho e os tipos da F2', () => {
    expect(down).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DZ23_F5_RAZAO_DOWN_HAS_ROWS');
    expect(down).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.inventory_stock_movements TO dz23_app;');
    expect(down).toContain("ADD CONSTRAINT inventory_stock_movements_movement_type_check CHECK ((movement_type = ANY (ARRAY['entry'::text, 'output'::text, 'adjustment'::text, 'pos_sale'::text, 'pos_reversal'::text])))");
    expect(down).toMatch(/CREATE CONSTRAINT TRIGGER trg_inventory_item_stock_ledger AFTER INSERT OR UPDATE OF stock ON public\.inventory_item_stock\s+DEFERRABLE INITIALLY DEFERRED/u);
    for (const table of NEW_TABLES) expect(down, table).toContain(`DROP TABLE public.${table};`);
    expect(down).toContain('DROP FUNCTION dz23_private.round_half_even_cents(numeric);');
  });
});
