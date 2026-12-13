import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { LIVE_FISCAL_STATUSES } from '../api/src/fiscal/issuance/state-machine.js';

/*
 * F4-FIX-DS-C (C-01): migração 20261210001230_f4_fix_vinculo_origem_nota.sql (teste estático; o efeito no banco fica em
 * f4-fix-vinculo-origem-nota.integration.test.ts, banco descartável dz23_f4_fixc).
 *   - o guarda da venda é o da 20261210000850 (linha por linha) + a nota viva achada pela ORIGEM (ciclo do contrato pela
 *     cobrança, PDV pela marca {"pdvSaleId": ...}) + a marca do PDV imutável;
 *   - down/ devolve o guarda da 20261210000850 palavra por palavra.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001230_f4_fix_vinculo_origem_nota.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const h1 = read(new URL('20261210000850_f4_vinculo_origem_nota.sql', scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function guardOf(source: string): string {
  const from = source.indexOf('CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard()');
  const to = source.indexOf('$guard$;', from);
  expect(from).toBeGreaterThan(-1);
  return source.slice(from, to);
}

describe('F4-FIX-DS-C: guarda da venda acha a nota viva pela origem (estático)', () => {
  it('existe com o down/, vem depois da 000850, confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210001221').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_FIX_VINCULO_ORIGEM_NOTA_MIGRATION_ROLE:%'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_FIX_VINCULO_ORIGEM_NOTA_MIGRATION_ROLE:%'");
    for (const dependency of ['public.sales_documents', 'public.fiscal_documents', 'public.fiscal_document_origins', 'public.sales_contract_billings']) {
      expect(code).toContain(`'${dependency}'`);
    }
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('guarda = o da 000850 + nota pela origem (contrato e PDV) + marca do PDV imutável; estados vivos = os da D4', () => {
    const before = guardOf(h1);
    const after = guardOf(sql);
    const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('--'));
    // Tudo o que o guarda da H1 fazia continua, fora a linha da origem `venda` que ganhou os outros caminhos (OR).
    for (const line of lines(before)) {
      if (line.startsWith("AND ((d.origin_kind = 'venda'") || line.startsWith('OR EXISTS (SELECT 1 FROM public.fiscal_document_origins')) continue;
      expect(lines(after), line).toContain(line);
    }
    expect(after).toContain("AND ((d.origin_kind = 'venda' AND d.origin_id = OLD.id::text)");
    expect(after).toMatch(/d\.origin_kind = 'contrato_ciclo'\s+AND d\.origin_id IN \(SELECT \(b\.contract_id::text \|\| ':' \|\| b\.id::text\) FROM public\.sales_contract_billings AS b/u);
    expect(after).toContain('AND b.sales_document_id = OLD.id');
    expect(after).toContain("OR (d.origin_kind = 'pdv' AND v_pos_ref IS NOT NULL AND d.origin_id = v_pos_ref)");
    expect(after).toContain("jsonb_extract_path_text(OLD.internal_notes::jsonb, 'pdvSaleId')");
    expect(after).toContain("RAISE EXCEPTION 'SALE_POS_MARKER_IMMUTABLE'");
    expect(after).toContain('OR EXISTS (SELECT 1 FROM public.fiscal_document_origins AS o');
    const live = after.slice(after.indexOf('d.canonical_status = ANY'), after.indexOf('])', after.indexOf('d.canonical_status = ANY')));
    expect([...live.matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1]).sort()).toEqual([...LIVE_FISCAL_STATUSES].sort());
    expect(code).toContain('ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;');
    expect(code).toContain('REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;');
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_FIX_VINCULO_ORIGEM_NOTA_GUARD_UNSAFE'");
  });

  it('down devolve o guarda da 000850 palavra por palavra', () => {
    expect(guardOf(down)).toBe(guardOf(h1));
    expect(downCode).toContain('ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;');
    expect(downCode).not.toContain('DROP ');
  });
});
