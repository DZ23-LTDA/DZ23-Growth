import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F3-FIX11: a migração 20261203001805 (menu_pinned conferido item a item; fin_charges.viewed_at) e o down dela (texto).
 * O comportamento no Postgres está em f3-fix10-downs.integration.test.ts (CHECK por item, down sem/com dado) e em
 * charges.integration.test.ts (viewed_at gravado uma vez); o ciclo up → down → up em migration-cycle.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql';
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const code = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F3-FIX11: migração 001805', () => {
  it('existe com o down/, no padrão do motor (lock_timeout, só o migrador, search_path vazio, sem BEGIN/COMMIT)', () => {
    expect(existsSync(new URL(NAME, scripts))).toBe(true);
    expect(existsSync(new URL(`down/${NAME}`, scripts))).toBe(true);
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/mu);
  });

  it('menu_pinned: a restrição confere item a item (nenhum item com vírgula), mantendo o teto de 25 e o formato', () => {
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain('ALTER TABLE public.company_settings DROP CONSTRAINT company_settings_menu_pinned_check;');
    expect(sql).toContain("pg_catalog.cardinality(pg_catalog.string_to_array(pg_catalog.array_to_string(menu_pinned, ','::text), ','::text)) = pg_catalog.cardinality(menu_pinned)");
    expect(sql).toContain('pg_catalog.cardinality(menu_pinned) <= 25');
  });

  it('viewed_at: coluna nula, uma vez, sem mexer em updated_at; o app só ganha UPDATE nela', () => {
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain('ALTER TABLE public.fin_charges ADD COLUMN viewed_at timestamp with time zone;');
    expect(sql).toContain('CHARGE_VIEWED_AT_IMMUTABLE');
    expect(sql).toContain('NEW.updated_at := OLD.updated_at;');
    expect(sql).toContain("SET search_path TO 'pg_catalog'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.fin_charge_viewed_guard() FROM PUBLIC;');
    expect(sql).toContain('GRANT UPDATE (viewed_at) ON TABLE public.fin_charges TO dz23_app;');
    expect(sql).not.toMatch(/SECURITY DEFINER/u);
    // Roda depois da guarda principal (que põe updated_at = now()): BEFORE do mesmo evento rodam por nome.
    expect('trg_fin_charges_viewed_at' > 'trg_fin_charges_guard').toBe(true);
    expect('trg_fin_charges_viewed_at' > 'trg_fin_charges_privacy_redaction').toBe(true);
  });

  it('down: tudo num DO que confere a transação; recusa com cobrança vista; volta o CHECK EXATO da 001804', () => {
    const down = code(read(new URL(`down/${NAME}`, scripts)));
    const top = down.replace(/\$([A-Za-z_][A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/gu, () => 'CORPO').split(';').map((part) => part.trim()).filter(Boolean);
    for (const statement of top) expect(statement, statement).toMatch(/^(SET LOCAL|SELECT pg_catalog\.set_config|DO CORPO)/u);
    const apply = /DO \$(\w+_down_apply)\$([\s\S]*?)\$\1\$/u.exec(down);
    expect(apply![2]).toMatch(/^\s*BEGIN\s+IF pg_catalog\.transaction_timestamp\(\) = pg_catalog\.statement_timestamp\(\) THEN/u);
    expect(down).toContain('DZ23_F3_FIX11_DOWN_HAS_ROWS:fin_charges.viewed_at');
    expect(down).toContain('ALTER TABLE public.fin_charges NO FORCE ROW LEVEL SECURITY;');
    expect(down).toContain('ALTER TABLE public.fin_charges DROP COLUMN viewed_at;');
    const original = /ADD CONSTRAINT company_settings_menu_pinned_check CHECK \(([\s\S]*?)\n {2}\);/u.exec(read(new URL('20261203001804_f3_fix10_import_unico_e_menu_fixado.sql', scripts)))![1]!;
    const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim();
    expect(normalize(down)).toContain(normalize(original));
    const text = read(new URL(`down/${NAME}`, scripts));
    expect(text).toContain(`--   \\i down/${NAME}\n--   COMMIT;`);
  });
});
