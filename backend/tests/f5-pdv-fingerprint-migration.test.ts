import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F5-D3: migração 20261213000750_f5_pdv_fingerprint.sql (teste estático; o efeito no banco fica em f5-pdv-venda.integration.test.ts,
 * banco descartável dz23_f5_d3). ADR-0008 §2.6 e §8; plano Tarefa D3:
 *   1. pos_finalize_idempotency.fingerprint (SHA-256 em hexadecimal, nulo nas linhas antigas) — SEM índice único novo;
 *   2. pos_sales.terminal_id com FK composta para pos_terminals e backfill pelo terminal do turno (FORCE desligado só na transação);
 *   3. pos_sale_items.price_divergence_cents, stock_pending, lot_id (FK composta para inventory_lots); COMMENT "turno" no register_id;
 *   4. bloco padrão F5 (papel, lock_timeout, search_path vazio) e o down/ com a guarda e TODAS as mudanças no MESMO DO.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000750_f5_pdv_fingerprint.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F5-D3: migração da impressão digital da venda do PDV (estático)', () => {
  it('ordena depois da C3 (000700) e antes da C4 (000800); bloco padrão F5: papel, dependências, lock_timeout, search_path vazio', () => {
    expect(name > '20261213000700').toBe(true);
    expect(name < '20261213000800').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_MIGRATION_ROLE:%'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_DEPENDENCY_MISSING:%'");
    expect(code).toContain("'public.pos_terminals', 'public.inventory_lots'");
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/\bCONCURRENTLY\b/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('impressão digital: coluna nula com CHECK de SHA-256 hexadecimal; SEM índice único novo (os da chave já existem)', () => {
    expect(code).toContain('ALTER TABLE public.pos_finalize_idempotency ADD COLUMN fingerprint text;');
    expect(code).toContain("CHECK ((fingerprint IS NULL) OR (fingerprint ~ '^[0-9a-f]{64}$'::text))");
    expect(code).not.toMatch(/CREATE\s+(UNIQUE\s+)?INDEX/iu);
  });

  it('terminal da venda: FK composta para pos_terminals e backfill pelo terminal do turno, com o FORCE de volta e conferência', () => {
    expect(code).toContain('ALTER TABLE public.pos_sales ADD COLUMN terminal_id uuid;');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, terminal_id)\n    REFERENCES public.pos_terminals (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(code).toContain('SET terminal_id = register.terminal_id');
    const noForce = code.indexOf('ALTER TABLE public.pos_sales NO FORCE ROW LEVEL SECURITY;');
    const update = code.indexOf('UPDATE public.pos_sales AS sale');
    const check = code.indexOf('DO $f5d3_backfill$');
    const force = code.indexOf('ALTER TABLE public.pos_sales FORCE ROW LEVEL SECURITY;');
    expect(noForce).toBeGreaterThan(0);
    expect(update).toBeGreaterThan(noForce);
    expect(check).toBeGreaterThan(update);
    expect(force).toBeGreaterThan(check);
    expect(code).toContain('ALTER TABLE public.pos_cash_registers FORCE ROW LEVEL SECURITY;');
    expect(code).toContain("COMMENT ON COLUMN public.pos_sales.register_id IS\n  'F5-D3 (ADR-0008 §2.1): turno da venda");
  });

  it('linha da venda: divergência de preço (nula ou ≠ 0), pendência de estoque (NOT NULL DEFAULT false) e lote (FK composta)', () => {
    expect(code).toContain('ALTER TABLE public.pos_sale_items ADD COLUMN price_divergence_cents bigint;');
    expect(code).toContain('CHECK ((price_divergence_cents IS NULL) OR (price_divergence_cents <> 0))');
    expect(code).toContain('ALTER TABLE public.pos_sale_items ADD COLUMN stock_pending boolean DEFAULT false NOT NULL;');
    expect(code).toContain('ALTER TABLE public.pos_sale_items ADD COLUMN lot_id uuid;');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, lot_id)\n    REFERENCES public.inventory_lots (tenant_id, company_id, id) ON DELETE RESTRICT');
  });

  it('conferência final: colunas, restrições e RLS ENABLE + FORCE nas tabelas do PDV', () => {
    const final = code.slice(code.indexOf('DO $f5d3_check$'));
    for (const piece of ["ARRAY['pos_finalize_idempotency', 'fingerprint']", "ARRAY['pos_sales', 'terminal_id']", "ARRAY['pos_sale_items', 'lot_id']",
      "'pos_sales_terminal_fkey'", "'pos_sale_items_lot_fkey'", 'relrowsecurity AND class_row.relforcerowsecurity']) {
      expect(final, piece).toContain(piece);
    }
  });

  it('down/: marcador da transação, papel e transação conferidos ANTES de tudo, contagem com o FORCE desligado e todas as mudanças no MESMO DO', () => {
    expect(downCode).toContain("SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);");
    const body = downCode.slice(downCode.indexOf('DO $f5d3_down$'), downCode.indexOf('$f5d3_down$;'));
    const role = body.indexOf("IF CURRENT_USER <> 'dz23_migrator'");
    const transaction = body.indexOf('IF pg_catalog.txid_current_if_assigned() IS NULL');
    const refuse = body.indexOf("RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_DOWN_COM_VENDAS_V2:%'");
    const firstDrop = body.indexOf('DROP ');
    expect(role).toBeGreaterThan(0);
    expect(transaction).toBeGreaterThan(role);
    expect(refuse).toBeGreaterThan(transaction);
    expect(firstDrop).toBeGreaterThan(refuse);
    expect(body).toContain('ALTER TABLE public.pos_finalize_idempotency NO FORCE ROW LEVEL SECURITY;');
    expect(body).toContain('ALTER TABLE public.pos_finalize_idempotency FORCE ROW LEVEL SECURITY;');
    for (const drop of ['DROP COLUMN IF EXISTS fingerprint', 'DROP COLUMN IF EXISTS terminal_id', 'DROP COLUMN IF EXISTS lot_id', 'DROP COLUMN IF EXISTS stock_pending',
      'DROP COLUMN IF EXISTS price_divergence_cents']) {
      expect(body, drop).toContain(drop);
    }
    // Depois do bloco, só o SET final.
    expect(downCode.slice(downCode.indexOf('$f5d3_down$;') + '$f5d3_down$;'.length).trim()).toBe('SET LOCAL search_path TO DEFAULT;');
  });
});
