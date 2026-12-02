import { existsSync, readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F2-FIX13: migração 20261202003000_f2_fix13_lgpd_pdv_legado.sql. Teste estático; o efeito no banco
 * real fica em f2-fix13.integration.test.ts e privacy-subjects.integration.test.ts (dz23_f2_fix13).
 *   - item 4: o gatilho dos recursos movidos de workspace_records também recusa DELETE (só o migrador
 *     passa — a limpeza da LGPD roda pela função SECURITY DEFINER do dono e só faz UPDATE);
 *   - item 5: toda função SECURITY DEFINER criada nas migrações da F2 fica com dono dz23_migrator
 *     (ALTER FUNCTION ... OWNER TO) e o bloco final confere proowner;
 *   - item 6: motivo em branco do histórico de etapas não é sobrescrito (btrim(reason) <> '');
 *   - item 1: documento de venda travado aceita a troca das observações fiscais só na anonimização
 *     (chave local dz23.privacy_sales_redaction + pessoa já anonimizada);
 *   - item 3: pendência da venda do PDV para Vendas/comissão (pos_sale_sales_sync), RLS forçado.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202003000_f2_fix13_lgpd_pdv_legado.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const migration = read(new URL(name, scriptsDir));
const code = migration.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const down = read(new URL(`down/${name}`, scriptsDir));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

/** Toda função SECURITY DEFINER criada nas migrações da F2 (20261202*), com a assinatura de tipos. */
/** F2-FIX16: `upTo` limita às migrações até a FIX13 (as posteriores conferem o próprio dono no fim). */
function f2SecurityDefinerFunctions(upTo?: string): string[] {
  const found = new Set<string>();
  const files = readdirSync(scriptsDir).filter((file) => /^20261202\d+_.+\.sql$/u.test(file) && (upTo === undefined || file <= upTo));
  for (const file of files) {
    const source = read(new URL(file, scriptsDir));
    const pattern = /CREATE (?:OR REPLACE )?FUNCTION ([a-z0-9_]+\.[a-z0-9_]+)\(([^)]*)\)\s+RETURNS[\s\S]*?(?:AS \$[a-z_]*\$)/gu;
    for (const match of source.matchAll(pattern)) {
      if (!/SECURITY DEFINER/u.test(match[0])) continue;
      const types = match[2]!.split(',').map((arg) => arg.trim()).filter(Boolean).map((arg) => arg.split(/\s+/u).slice(1).join(' '));
      found.add(`${match[1]}(${types.join(', ')})`);
    }
  }
  return [...found].sort();
}

describe(`migração ${name}`, () => {
  it('existe, roda como migrador, com lock_timeout curto, search_path vazio e sem BEGIN/COMMIT; tem down', () => {
    expect(migration.length).toBeGreaterThan(0);
    expect(migration).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(migration).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(migration).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(code).not.toMatch(/\bBEGIN;|\bCOMMIT;/u);
    expect(down).toContain('trg_workspace_records_moved_resources');
    expect(down).toContain('DROP TABLE IF EXISTS public.pos_sale_sales_sync');
  });

  it('item 4: o gatilho dos recursos movidos passa a valer também para DELETE (o app é recusado; o migrador passa)', () => {
    const fn = block(migration, 'CREATE OR REPLACE FUNCTION dz23_private.refuse_moved_workspace_resource()', '$$;');
    expect(fn).toContain("TG_OP = 'DELETE'");
    expect(fn).toContain('OLD.resource');
    expect(fn).toContain("CURRENT_USER = 'dz23_migrator'");
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(migration).toMatch(/CREATE TRIGGER trg_workspace_records_moved_resources BEFORE INSERT OR UPDATE OR DELETE ON public\.workspace_records/u);
  });

  it('item 5: toda SECURITY DEFINER da F2 com ALTER FUNCTION ... OWNER TO dz23_migrator e conferência de proowner no fim', () => {
    const functions = f2SecurityDefinerFunctions();
    expect(functions.length).toBeGreaterThan(10);
    const owned = new Set<string>();
    for (const file of readdirSync(scriptsDir).filter((item) => /^20261202\d+_.+\.sql$/u.test(item))) {
      for (const match of read(new URL(file, scriptsDir)).matchAll(/ALTER FUNCTION ([a-z0-9_]+\.[a-z0-9_]+\([^)]*\)) OWNER TO dz23_migrator;/gu)) owned.add(match[1]!);
    }
    expect(functions.filter((signature) => !owned.has(signature))).toEqual([]);
    const check = block(migration, 'DO $f2_fix13_check$', '$f2_fix13_check$;');
    expect(check).toContain('p.proowner');
    expect(check).toContain("rolname = 'dz23_migrator'");
    // A conferência da FIX13 cobre as funções até ela; as de migrações posteriores (F2-FIX16 em diante)
    // são conferidas (dono e proowner) no bloco final da própria migração que as cria.
    for (const signature of f2SecurityDefinerFunctions(name)) expect(check, signature).toContain(`'${signature}'`);
    for (const file of readdirSync(scriptsDir).filter((item) => /^20261202\d+_.+\.sql$/u.test(item) && item > name)) {
      const source = read(new URL(file, scriptsDir));
      const later = functions.filter((signature) => source.includes(`ALTER FUNCTION ${signature} OWNER TO dz23_migrator;`));
      if (later.length > 0) expect(source, file).toMatch(/p\.proowner = v_migrator/u);
    }
  });

  it('item 6: motivo em branco do histórico de etapas não é sobrescrito', () => {
    const fn = block(migration, 'CREATE OR REPLACE FUNCTION dz23_private.privacy_redact_stage_history(', '$redact$;');
    expect(fn).toContain("pg_catalog.btrim(h.reason) <> ''");
    expect(fn).toContain('SECURITY DEFINER');
    expect(fn).toContain('PRIVACY_PARTY_NOT_ANONYMIZED');
  });

  it('item 1: documento travado só troca as observações fiscais com a chave local da anonimização e pessoa anonimizada', () => {
    const fn = block(migration, 'CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard()', '$guard$;');
    expect(fn).toContain('SALE_LOCKED');
    expect(fn).toContain("pg_catalog.current_setting('dz23.privacy_sales_redaction', true) = 'on'");
    expect(fn).toContain('p.anonymized_at IS NOT NULL');
    expect(fn).toContain("'fiscal_notes'");
  });

  it('item 3: pendência da venda do PDV (pos_sale_sales_sync) com RLS forçado, políticas _app_* e sem DELETE para o app', () => {
    expect(migration).toContain('CREATE TABLE public.pos_sale_sales_sync');
    expect(migration).toContain('ALTER TABLE public.pos_sale_sales_sync FORCE ROW LEVEL SECURITY;');
    for (const policy of ['pos_sale_sales_sync_app_select', 'pos_sale_sales_sync_app_insert', 'pos_sale_sales_sync_app_update', 'pos_sale_sales_sync_migrator']) {
      expect(migration).toContain(`CREATE POLICY ${policy}`);
    }
    expect(migration).toContain('GRANT SELECT, INSERT ON TABLE public.pos_sale_sales_sync TO dz23_app;');
    expect(code).not.toMatch(/GRANT[^;]*DELETE[^;]*pos_sale_sales_sync/u);
  });
});
