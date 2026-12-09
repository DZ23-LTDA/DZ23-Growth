import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-FIX9: a migração 20261203001801 e o down (texto), e a guarda de transação dos downs 001799/001800 (item 15).
 * O comportamento no Postgres está em f3-fix9.integration.test.ts; o ciclo up → down → up em migration-cycle.integration.test.ts.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql';
const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
const withoutComments = (text: string) => text.replace(/--[^\n]*/gu, '');
const exists = (path: string) => {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
};

/** O bloco `CREATE [OR REPLACE] FUNCTION dz23_private.<nome>(` … `$tag$;` de um texto de migração. */
function functionBlock(text: string, fn: string): string {
  const start = text.search(new RegExp(`^CREATE (OR REPLACE )?FUNCTION dz23_private\\.${fn}\\(`, 'mu'));
  expect(start, fn).toBeGreaterThanOrEqual(0);
  // F3-FIX10 (lote 12): sem terminador o bloco não é cortado em silêncio — o teste falha dizendo qual função.
  const tagMatch = /AS (\$[a-z_]*\$)/u.exec(text.slice(start));
  expect(tagMatch, `${fn}: corpo $tag$ não encontrado`).not.toBeNull();
  const tag = tagMatch![1]!;
  const first = text.indexOf(tag, start);
  const close = text.indexOf(`${tag};\n`, first + tag.length);
  expect(close, `${fn}: fim do corpo (${tag};) não encontrado`).toBeGreaterThan(first);
  const end = close + tag.length + 2;
  return text.slice(start, end).replace(/^CREATE FUNCTION/u, 'CREATE OR REPLACE FUNCTION');
}

const RECREATED = ['privacy_retention_until', 'privacy_document_fact_date', 'f3_anonymize_party_finance', 'f3_anonymize_party_dda', 'privacy_purge_expired'];

describe(`F3-FIX9: migração ${name}`, () => {
  const path = resolve(scripts, name);
  const downPath = resolve(scripts, 'down', name);

  it('existe, com o down, no padrão do motor (lock_timeout, só o migrador, dependências, search_path vazio, sem BEGIN/COMMIT)', () => {
    expect(exists(path), 'migração 001801').toBe(true);
    expect(exists(downPath), 'down da 001801').toBe(true);
    const sql = read(path);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('DZ23_F3_FIX9_DEPENDENCY_MISSING');
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/mu);
  });

  it('item 1: o CHECK do fuso do evento contábil aceita qualquer fuso de negócio (função da 001799), não o texto fixo', () => {
    const code = withoutComments(read(path));
    expect(code).toContain('ADD CONSTRAINT accounting_events_timezone_check CHECK (dz23_private.is_business_time_zone(timezone))');
    expect(code).not.toMatch(/accounting_events_timezone_check CHECK \(timezone = /u);
  });

  it('item 2: retrato dos encargos na baixa (três colunas juntas, só na baixa, regras conhecidas); item 5: sequência de inserção', () => {
    const code = withoutComments(read(path));
    for (const column of ['own_fine_cents bigint', 'own_interest_cents bigint', 'charges_rounding_rule text']) expect(code).toContain(`ADD COLUMN ${column}`);
    expect(code).toMatch(/fin_settlements_charges_snapshot_check CHECK \(\s*\(own_fine_cents IS NULL AND own_interest_cents IS NULL AND charges_rounding_rule IS NULL\)/u);
    expect(code).toContain("ARRAY['nbr5891-half-even-v1'::text, 'half-away-v1'::text]");
    // FIX10 (auditorias DeepSeek + Qwen, lote 12, ALTO): no ramo preenchido, as três colunas têm de ser NOT NULL — senão
    // BETWEEN/ANY com NULL viram NULL e o CHECK aceita um retrato parcial.
    expect(code).toMatch(/kind = 'baixa'\s+AND own_fine_cents IS NOT NULL AND own_interest_cents IS NOT NULL AND charges_rounding_rule IS NOT NULL/u);
    expect(code).toContain('ADD COLUMN insert_seq bigint');
    expect(code).toContain('ADD GENERATED ALWAYS AS IDENTITY');
  });

  it('item 12: guarda e expurgo pelo fuso da empresa — os corpos recriados são os da 001800 trocando só o fuso fixo', () => {
    const sql = read(path);
    const original = read(resolve(scripts, '20261203001800_f3_guarda_por_classe.sql'));
    for (const fn of RECREATED.slice(1)) {
      const recreated = functionBlock(sql, fn);
      expect(recreated, fn).not.toContain("AT TIME ZONE 'America/Sao_Paulo'");
      expect(recreated, fn).toContain('dz23_private.privacy_business_date(p_tenant_id, p_company_id, ');
      const back = recreated.replace(/dz23_private\.privacy_business_date\(p_tenant_id, p_company_id, ([^()]*(?:\([^()]*\))?[^()]*?)\)(?=[,)\s;])/gu,
        "($1 AT TIME ZONE 'America/Sao_Paulo')::date");
      expect(back, `${fn}: só o fuso muda`).toBe(functionBlock(original, fn));
    }
    expect(functionBlock(sql, 'privacy_purge_expired')).toContain('v_today date := dz23_private.privacy_business_date(p_tenant_id, p_company_id, pg_catalog.now());');
    expect(withoutComments(sql)).toMatch(/CREATE FUNCTION dz23_private\.privacy_business_date\(p_tenant_id text, p_company_id text, p_at timestamp with time zone\) RETURNS date\s+LANGUAGE sql STABLE/u);
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.privacy_business_date(text, text, timestamp with time zone) FROM PUBLIC;');
  });

  it("item 13: 'maior_ligado' sem nenhum ligado devolve NULL (não vence)", () => {
    expect(functionBlock(read(path), 'privacy_retention_until')).toContain("WHEN 'maior_ligado' THEN CASE WHEN v_linked IS NULL THEN NULL ELSE GREATEST(p_fact, v_linked) END");
  });

  it('down: devolve os corpos EXATOS da 001800, recusa com dado (à prova de RLS) e fora de transação', () => {
    const down = read(downPath);
    const original = read(resolve(scripts, '20261203001800_f3_guarda_por_classe.sql'));
    for (const fn of RECREATED) expect(functionBlock(down, fn), fn).toBe(functionBlock(original, fn));
    expect(down).toContain('DZ23_F3_FIX9_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F3_FIX9_DOWN_HAS_ROWS:accounting_events.timezone');
    expect(down).toContain('DZ23_F3_FIX9_DOWN_HAS_ROWS:fin_settlements.own_charges');
    expect(down).toMatch(/LOCK TABLE public\.accounting_events IN ACCESS EXCLUSIVE MODE;[\s\S]*NO FORCE ROW LEVEL SECURITY;[\s\S]*set_config\('row_security', 'off', true\)/u);
    expect(withoutComments(down)).toContain("ADD CONSTRAINT accounting_events_timezone_check CHECK (timezone = 'America/Sao_Paulo'::text)");
    expect(down.indexOf('DZ23_F3_FIX9_DOWN_NOT_IN_TRANSACTION')).toBeLessThan(down.indexOf('LOCK TABLE'));
  });
});

describe('F3-FIX9 item 15: downs 001799 e 001800 recusam rodar fora de transação', () => {
  it.each([
    ['20261203001799_f3_fuso_empresa.sql', 'DZ23_F3_FUSO_DOWN_NOT_IN_TRANSACTION'],
    ['20261203001800_f3_guarda_por_classe.sql', 'DZ23_F3_GUARDA_DOWN_NOT_IN_TRANSACTION'],
  ])('%s: a guarda vem antes de qualquer trava ou mudança', (file, code) => {
    const down = read(resolve(scripts, 'down', file));
    const guard = down.indexOf(code);
    expect(guard, code).toBeGreaterThan(0);
    expect(down).toContain('IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN');
    const firstChange = withoutComments(down).search(/^(LOCK TABLE|ALTER |DROP |CREATE |UPDATE |DELETE )/mu);
    expect(withoutComments(down).indexOf(code)).toBeLessThan(firstChange);
    // Ordem inversa: com a 001801 aplicada (ela usa o que este down apaga) recusa antes de mudar qualquer coisa.
    const dependent = withoutComments(down).indexOf(`${code.replace('NOT_IN_TRANSACTION', 'DEPENDENT_MIGRATION')}:20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql`);
    expect(dependent).toBeGreaterThan(0);
    expect(dependent).toBeLessThan(firstChange);
  });
});
