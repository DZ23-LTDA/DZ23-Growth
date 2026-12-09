import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F3-FIX10: a migração 20261203001804 (import_id único no rascunho do PDF + company_settings.menu_pinned) e os downs
 * endurecidos da 001802/001803 (texto). O comportamento no Postgres está em f3-fix10-downs.integration.test.ts e o ciclo
 * up → down → up em migration-cycle.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261203001804_f3_fix10_import_unico_e_menu_fixado.sql';
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const code = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F3-FIX10: migração 001804', () => {
  it('existe com o down/, no padrão do motor (lock_timeout, só o migrador, search_path vazio, sem BEGIN/COMMIT)', () => {
    expect(existsSync(new URL(NAME, scripts))).toBe(true);
    expect(existsSync(new URL(`down/${NAME}`, scripts))).toBe(true);
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/mu);
  });

  it('import_id: troca o índice comum pelo ÚNICO parcial, mesmas colunas da FK', () => {
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain('DROP INDEX public.fin_statement_pdf_batches_import_idx;');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_statement_pdf_batches_import_key ON public.fin_statement_pdf_batches USING btree (tenant_id, company_id, bank_account_id, import_id) WHERE (import_id IS NOT NULL);');
  });

  it('menu_pinned: text[] não nulo, padrão vazio, até 25 ids minúsculos sem vazio nem nulo', () => {
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain("ALTER TABLE public.company_settings ADD COLUMN menu_pinned text[] DEFAULT '{}'::text[] NOT NULL;");
    expect(sql).toContain('pg_catalog.cardinality(menu_pinned) <= 25');
    expect(sql).toContain('pg_catalog.array_position(menu_pinned, NULL::text) IS NULL');
    expect(sql).toContain("^([a-z][a-z0-9_-]{0,39}(,|$))*$");
  });

  it('down: tudo num comando que confere a transação; recusa com menu fixado; volta o índice da 001803 igual', () => {
    const down = code(read(new URL(`down/${NAME}`, scripts)));
    expect(down).toContain('DZ23_F3_FIX10_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F3_FIX10_DOWN_HAS_ROWS:company_settings.menu_pinned');
    expect(down).toContain('ALTER TABLE public.company_settings DROP COLUMN menu_pinned;');
    const pdfUp = read(new URL('20261203001803_f3_pdf_extratos_conferencia.sql', scripts));
    const original = /CREATE INDEX fin_statement_pdf_batches_import_idx [^;]+;/u.exec(pdfUp)![0];
    expect(down).toContain(original);
  });
});

describe('F3-FIX10: downs 001802, 001803 e 001804 — recusa fora de transação sem mudar nada', () => {
  const downs = ['20261203001802_f3_tarifa_do_provedor.sql', '20261203001803_f3_pdf_extratos_conferencia.sql', NAME];

  it.each(downs)('%s: nada que muda o banco fica fora de um DO (todo comando de topo é SET, SELECT ou DO)', (name) => {
    const sql = code(read(new URL(`down/${name}`, scripts)));
    // Tira os corpos $tag$…$tag$ e olha os comandos de topo.
    const top = sql.replace(/\$([A-Za-z_][A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/gu, () => 'CORPO').split(';').map((part) => part.trim()).filter(Boolean);
    for (const statement of top) expect(statement, statement).toMatch(/^(SET LOCAL|SELECT pg_catalog\.set_config|DO CORPO)/u);
    // O bloco que muda o banco confere a transação de novo (no psql sem ON_ERROR_STOP a recusa anterior não para nada).
    const apply = /DO \$(\w+_down_apply)\$([\s\S]*?)\$\1\$/u.exec(sql);
    expect(apply, name).not.toBeNull();
    expect(apply![2]).toMatch(/^\s*BEGIN\s+IF pg_catalog\.transaction_timestamp\(\) = pg_catalog\.statement_timestamp\(\) THEN/u);
  });

  it.each(downs)('%s: o HINT e o cabeçalho põem BEGIN, \\i e COMMIT em linhas separadas (\\i consome a linha)', (name) => {
    const text = read(new URL(`down/${name}`, scripts));
    expect(text).not.toMatch(/\\i down\/\S+\s+COMMIT;/u);
    expect(text).toContain(`--   \\i down/${name}\n--   COMMIT;`);
  });
});
