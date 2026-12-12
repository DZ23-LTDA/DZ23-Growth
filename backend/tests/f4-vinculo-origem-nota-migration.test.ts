import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { LIVE_FISCAL_STATUSES } from '../api/src/fiscal/issuance/state-machine.js';
import { SALES_ORIGIN_KINDS } from '../api/src/fiscal/origins/index.js';

/*
 * F4-H1: migração 20261210000850_f4_vinculo_origem_nota.sql (teste estático; o efeito no banco fica em
 * f4-vinculo-origem-nota.integration.test.ts, banco descartável dz23_f4_h1).
 *   1. sales_documents.fiscal_operation_rule_id (nula, UPDATE só desta coluna para o app);
 *   2. fiscal_document_origins: só-inserção, RLS por empresa, FK composta para fiscal_documents, origens = as do TS;
 *   3. guarda da venda recriado igual ao da 20261203000150 + regra de operação livre na confirmada + trava da nota viva
 *      (estados vivos = os da máquina de estados da D4);
 *   4. down/ recusa com vínculo ou regra gravados e devolve o guarda da F3 palavra por palavra.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000850_f4_vinculo_origem_nota.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const f3 = read(new URL('20261203000150_f3_precos_autoria.sql', scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function guardOf(source: string): string {
  const from = source.indexOf('CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard()');
  const to = source.indexOf('$guard$;', from);
  expect(from).toBeGreaterThan(-1);
  return source.slice(from, to);
}

describe('F4-H1: migração do vínculo nota ↔ origem (estático)', () => {
  it('existe com o down/, vem depois da 000800, confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000800').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_MIGRATION_ROLE:%'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_MIGRATION_ROLE:%'");
    for (const dependency of ['public.sales_documents', 'public.fiscal_documents']) expect(code).toContain(`'${dependency}'`);
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('coluna da regra de operação: nula, com UPDATE só dela para o app', () => {
    expect(code).toContain('ALTER TABLE public.sales_documents ADD COLUMN fiscal_operation_rule_id uuid;');
    expect(code).toContain('GRANT UPDATE (fiscal_operation_rule_id) ON TABLE public.sales_documents TO dz23_app;');
    expect(code).not.toMatch(/fiscal_operation_rule_id uuid NOT NULL/u);
  });

  it('vínculo só-inserção, RLS por empresa, FK composta e origens iguais às do TS', () => {
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, fiscal_document_id)');
    expect(code).toContain('REFERENCES public.fiscal_documents (tenant_id, company_id, id)');
    expect(code).toContain('CONSTRAINT fiscal_document_origins_document_key UNIQUE (tenant_id, company_id, fiscal_document_id)');
    const kinds = code.slice(code.indexOf('fiscal_document_origins_kind_check'), code.indexOf('\n', code.indexOf('fiscal_document_origins_kind_check')));
    expect([...kinds.matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1]).sort()).toEqual([...SALES_ORIGIN_KINDS].sort());
    expect(code).toContain('ALTER TABLE public.fiscal_document_origins ENABLE ROW LEVEL SECURITY;');
    expect(code).toContain('ALTER TABLE public.fiscal_document_origins FORCE ROW LEVEL SECURITY;');
    expect(code).toContain('CREATE POLICY fiscal_document_origins_app_select ON public.fiscal_document_origins FOR SELECT TO dz23_app');
    expect(code).toContain('CREATE POLICY fiscal_document_origins_app_insert ON public.fiscal_document_origins FOR INSERT TO dz23_app');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_document_origins TO dz23_app;');
    expect(code).toMatch(/BEFORE UPDATE OR DELETE ON public\.fiscal_document_origins\s+FOR EACH ROW EXECUTE FUNCTION dz23_private\.f4_fiscal_reject_mutation\(\)/u);
    expect(code).toMatch(/BEFORE TRUNCATE ON public\.fiscal_document_origins/u);
    expect(code).toContain('total_cents bigint NOT NULL');
  });

  it('guarda da venda = o da F3 + regra de operação livre na confirmada + trava da nota viva (estados vivos da D4)', () => {
    const before = guardOf(f3);
    const after = guardOf(sql);
    // Tudo o que o guarda da F3 fazia continua (linha por linha, fora os comentários).
    const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('--'));
    for (const line of lines(before)) expect(lines(after)).toContain(line);
    expect(after).toContain("RAISE EXCEPTION 'SALE_LOCKED_BY_FISCAL_DOCUMENT'");
    expect(after).toContain("v_free := v_free || ARRAY['fiscal_operation_rule_id'];");
    const live = after.slice(after.indexOf('d.canonical_status = ANY'), after.indexOf('])', after.indexOf('d.canonical_status = ANY')));
    expect([...live.matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1]).sort()).toEqual([...LIVE_FISCAL_STATUSES].sort());
    expect(code).toContain('ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;');
    expect(code).toContain('REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;');
  });

  it('down recusa com dado gravado, devolve o guarda da F3 e tira tabela, grant e coluna', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_DOWN_HAS_ROWS:vinculos=%,vendas_com_regra=%'");
    expect(guardOf(down)).toBe(guardOf(f3));
    expect(downCode).toContain('DROP TABLE public.fiscal_document_origins;');
    expect(downCode).toContain('REVOKE UPDATE (fiscal_operation_rule_id) ON TABLE public.sales_documents FROM dz23_app;');
    expect(downCode).toContain('ALTER TABLE public.sales_documents DROP COLUMN fiscal_operation_rule_id;');
    expect(downCode.indexOf('CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard()')).toBeLessThan(downCode.indexOf('DROP COLUMN fiscal_operation_rule_id'));
  });
});
