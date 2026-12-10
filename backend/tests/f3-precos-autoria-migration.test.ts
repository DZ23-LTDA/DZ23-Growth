import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-H3: a migração 20261203000150 (texto). O comportamento no Postgres está em
 * f3-precos-autoria.integration.test.ts (banco descartável dz23_f3_h3).
 *   1. item 34 da F2: tabelas de preço, itens de preço, vendedores e regras de comissão ganham
 *      created_by NOT NULL (linhas antigas sem autor → 'sistema:migracao-f3') e um gatilho que mantém
 *      updated_at = now() em todo UPDATE;
 *   2. "lockedPatch sem ownerId" (§10 da F2): o guarda do documento de venda deixa o dono (owner_id) da
 *      VENDA CONFIRMADA mudar (o app exige sales.approve e repassa os títulos em aberto); o resto segue travado;
 *   bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000150_f3_precos_autoria.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const TABLES = ['price_lists', 'price_list_items', 'salespeople', 'commission_rules'] as const;

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

describe(`F3-H3: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_MIGRATION_ROLE");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('1: linhas antigas sem autor recebem sistema:migracao-f3 ANTES do NOT NULL; autor vazio também não passa', () => {
    for (const table of TABLES) {
      const backfill = block(sql, `UPDATE public.${table} SET created_by = 'sistema:migracao-f3'`, ';');
      expect(backfill, table).toContain("WHERE created_by IS NULL OR pg_catalog.btrim(created_by) = ''");
      const notNull = `ALTER TABLE public.${table} ALTER COLUMN created_by SET NOT NULL;`;
      expect(sql, table).toContain(notNull);
      expect(sql.indexOf(backfill), table).toBeLessThan(sql.indexOf(notNull));
      expect(sql, table).toContain(`ADD CONSTRAINT ${table}_created_by_check CHECK (pg_catalog.char_length(pg_catalog.btrim(created_by)) >= 1)`);
    }
  });

  it('1: gatilho BEFORE UPDATE em cada tabela mantém updated_at = now() (SECURITY INVOKER, search_path fixo, sem PUBLIC)', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.pricing_touch_updated_at()', '$touch$;');
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain('NEW.updated_at := pg_catalog.now();');
    expect(sql).toContain('ALTER FUNCTION dz23_private.pricing_touch_updated_at() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.pricing_touch_updated_at() FROM PUBLIC;');
    for (const table of TABLES) {
      expect(sql, table).toContain(`CREATE TRIGGER trg_${table}_touch_updated_at BEFORE UPDATE ON public.${table}\n  FOR EACH ROW EXECUTE FUNCTION dz23_private.pricing_touch_updated_at();`);
    }
    // O backfill roda antes do gatilho: não mexe no updated_at das linhas antigas.
    expect(sql.indexOf("UPDATE public.commission_rules SET created_by = 'sistema:migracao-f3'")).toBeLessThan(sql.indexOf('CREATE TRIGGER trg_price_lists_touch_updated_at'));
  });

  it('2: o dono só muda em VENDA CONFIRMADA; vendedor, LGPD e demonstração seguem como na FIX18', () => {
    const guard = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard()', '$guard$;');
    expect(guard).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\s+SET search_path TO 'pg_catalog'/u);
    expect(guard).toMatch(/IF OLD\.kind = 'venda' AND OLD\.status = 'confirmada' AND NEW\.status = OLD\.status\s+AND NEW\.owner_id IS DISTINCT FROM OLD\.owner_id THEN\s+v_free := v_free \|\| ARRAY\['owner_id'\];/u);
    expect(guard).toMatch(/IF OLD\.kind = 'venda' AND OLD\.status = 'confirmada'\s+AND OLD\.salesperson_id IS NULL AND NEW\.salesperson_id IS NOT NULL THEN\s+v_free := v_free \|\| ARRAY\['salesperson_id'\];/u);
    expect(guard).toContain("pg_catalog.current_setting('dz23.privacy_sales_redaction', true) = 'on'");
    expect(guard).toContain("pg_catalog.current_setting('dz23.demo_removal', true) = 'on'");
    expect(guard).toContain("RAISE EXCEPTION 'SALE_LOCKED'");
    expect(guard).toContain("RAISE EXCEPTION 'SALES_DOCUMENT_KEY_IMMUTABLE'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;');
    expect(sql).toContain('ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;');
  });

  it('bloco final falha fechado: NOT NULL, sem autor vazio, gatilhos ligados, funções e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3_precos_autoria_check$', '$f3_precos_autoria_check$;');
    expect(check).toContain('a.attnotnull');
    expect(check).toContain("t.tgenabled = 'O'");
    expect(check).toContain('p.proowner = v_migrator');
    expect(check).toContain("n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain("pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, 'created_by', 'UPDATE')");
    for (const code of ['DZ23_F3_PRECOS_AUTORIA_NOT_NULL', 'DZ23_F3_PRECOS_AUTORIA_BACKFILL', 'DZ23_F3_PRECOS_AUTORIA_TRIGGER_MISSING',
      'DZ23_F3_PRECOS_AUTORIA_PRIVILEGE', 'DZ23_F3_PRECOS_AUTORIA_FUNCTION_OWNER', 'DZ23_F3_PRECOS_AUTORIA_FUNCTION_PUBLIC',
      'DZ23_F3_PRECOS_AUTORIA_GUARD', 'DZ23_F3_PRECOS_AUTORIA_SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`RAISE EXCEPTION '${code}`);
    }
  });

  it('down: tira os gatilhos antes de devolver o NULL do backfill, solta o NOT NULL e volta o guarda da FIX18', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    for (const table of TABLES) {
      const drop = `DROP TRIGGER trg_${table}_touch_updated_at ON public.${table};`;
      expect(down, table).toContain(drop);
      expect(down, table).toContain(`ALTER TABLE public.${table} DROP CONSTRAINT ${table}_created_by_check;`);
      expect(down, table).toContain(`ALTER TABLE public.${table} ALTER COLUMN created_by DROP NOT NULL;`);
      const restore = `UPDATE public.${table} SET created_by = NULL WHERE created_by = 'sistema:migracao-f3';`;
      expect(down, table).toContain(restore);
      expect(down.indexOf(drop), table).toBeLessThan(down.indexOf(restore));
    }
    expect(down).toContain('DROP FUNCTION dz23_private.pricing_touch_updated_at();');
    const guard = block(down, 'CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard()', '$guard$;');
    expect(guard).not.toContain("ARRAY['owner_id']");
    expect(guard).toMatch(/IF OLD\.kind = 'venda' AND OLD\.status = 'confirmada'\s+AND OLD\.salesperson_id IS NULL AND NEW\.salesperson_id IS NOT NULL THEN/u);
    expect(down).toContain('ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;');
  });
});
