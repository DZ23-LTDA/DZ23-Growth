import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { RETURN_REQUEST_KINDS, RETURN_SOURCES } from '../api/src/fiscal/events/returns/index.js';

/*
 * F4-E4: migração 20261210001310_f4_devolucao_complementar.sql (teste estático; o efeito no banco fica em
 * f4-devolucao-complementar.integration.test.ts, banco descartável dz23_f4_e4).
 *   1. fiscal_return_requests: RLS ligado e forçado, política por empresa, FKs compostas (nota emitida e nota recebida); app só
 *      SELECT e INSERT (só-inserção);
 *   2. domínios do banco = os do TS (tipo e fonte); coerência fonte × referência e tipo × linhas/complemento; chave 44;
 *   3. gatilhos recusam UPDATE, DELETE e TRUNCATE;
 *   4. down/ existe e recusa com pedido gravado.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001310_f4_devolucao_complementar.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

const quoted = (text: string) => [...text.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
const sorted = (values: readonly string[]) => [...values].sort();
function constraint(source: string, id: string): string {
  const from = source.indexOf(`CONSTRAINT ${id} `);
  expect(from, id).toBeGreaterThan(-1);
  const to = source.indexOf('\n    CONSTRAINT ', from + 10);
  return source.slice(from, to === -1 ? source.indexOf('\n);', from) : to);
}

describe('F4-E4: migração dos pedidos de devolução e complementar (estático)', () => {
  it('existe com o down/, vem depois da 001250, confere papel e dependências, sem SECURITY DEFINER', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210001250_f4_servidor_das_telas.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_MIGRATION_ROLE:%'");
    for (const dependency of ['public.fiscal_documents', 'public.fiscal_received_documents']) expect(code).toContain(`'${dependency}'`);
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios iguais aos do TS e coerência fonte × referência e tipo × linhas', () => {
    expect(sorted(quoted(constraint(code, 'fiscal_return_requests_kind_check')))).toEqual(sorted(RETURN_REQUEST_KINDS));
    expect(sorted(quoted(constraint(code, 'fiscal_return_requests_source_check')))).toEqual(sorted(RETURN_SOURCES));
    const original = constraint(code, 'fiscal_return_requests_original_check');
    expect(original).toContain("(source = 'emitida'::text) AND (original_document_id IS NOT NULL) AND (original_received_id IS NULL)");
    expect(original).toContain("(source = 'recebida'::text) AND (original_received_id IS NOT NULL) AND (original_document_id IS NULL)");
    const payload = constraint(code, 'fiscal_return_requests_kind_payload_check');
    expect(payload).toContain('BETWEEN 1 AND 990');
    expect(payload).toContain("(kind = 'complementar'::text) AND (source = 'emitida'::text) AND (complement IS NOT NULL)");
    expect(constraint(code, 'fiscal_return_requests_access_key_check')).toContain('^[0-9]{6}[A-Z0-9]{12}[0-9]{26}$');
    expect(constraint(code, 'fiscal_return_requests_hash_check')).toContain('^[0-9a-f]{64}$');
  });

  it('RLS por empresa, FKs compostas, chave única por empresa, só SELECT e INSERT para o app', () => {
    expect(code).toContain('ALTER TABLE public.fiscal_return_requests ENABLE ROW LEVEL SECURITY;');
    expect(code).toContain('ALTER TABLE public.fiscal_return_requests FORCE ROW LEVEL SECURITY;');
    for (const action of ['select', 'insert']) expect(code).toContain(`CREATE POLICY fiscal_return_requests_app_${action} ON public.fiscal_return_requests`);
    expect(code).not.toMatch(/CREATE POLICY fiscal_return_requests_app_(update|delete)/u);
    expect(code).toContain('REFERENCES public.fiscal_documents (tenant_id, company_id, id)');
    expect(code).toContain('REFERENCES public.fiscal_received_documents (tenant_id, company_id, id)');
    expect(code).toContain('UNIQUE (tenant_id, company_id, idempotency_key_hash)');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_return_requests TO dz23_app;');
    expect(code).not.toMatch(/GRANT[^;]*(UPDATE|DELETE)[^;]*fiscal_return_requests TO/u);
  });

  it('só-inserção: UPDATE, DELETE e TRUNCATE recusados pela função da 000400', () => {
    expect(code).toContain('CREATE TRIGGER trg_fiscal_return_requests_append_only BEFORE UPDATE OR DELETE ON public.fiscal_return_requests');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_return_requests_no_truncate BEFORE TRUNCATE ON public.fiscal_return_requests');
    expect(code.match(/EXECUTE FUNCTION dz23_private\.f4_fiscal_reject_mutation\(\)/gu)).toHaveLength(2);
  });

  it('down/ roda como dz23_migrator, recusa com pedido gravado e só então apaga a tabela', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_MIGRATION_ROLE:%'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_DOWN_HAS_ROWS:%'");
    expect(downCode.indexOf('DZ23_F4_DEVOLUCAO_DOWN_HAS_ROWS')).toBeLessThan(downCode.indexOf('DROP TABLE public.fiscal_return_requests;'));
    expect(downCode).not.toContain('DROP FUNCTION');
  });
});
