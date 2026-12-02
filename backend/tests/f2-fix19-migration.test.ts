import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F2-FIX19 (parecer Codex da FIX17/18, achado 1): a migração 20261202003500 (texto). O comportamento no
 * Postgres está em f2-fix19.integration.test.ts (banco descartável dz23_f2_fix19).
 *   - finance_party_alive recriada: partyId preenchido que não é pessoa desta empresa → 23503
 *     PARTY_NOT_FOUND (só no INSERT e no UPDATE que muda o partyId: registro antigo não trava);
 *     pessoa excluída → 23503 PARTY_DELETED (como na 003400);
 *   - o comentário corrigido: quem confere a pessoa é o gatilho, não "a API";
 *   - bloco final falha fechado e confere o dono (proowner) de toda SECURITY DEFINER dos esquemas da app;
 *   - down volta o corpo da 003400.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261202003500_f2_fix19_titulo_pessoa_da_empresa.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const fix18 = read(resolve(scripts, '20261202003400_f2_fix18_vendedor_credito_guardas.sql'));

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

describe('F2-FIX19: migração 20261202003500 (título do Financeiro com pessoa da mesma empresa)', () => {
  it('existe, com o padrão das migrações (papel, lock_timeout, search_path vazio) e o down', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(down.length).toBeGreaterThan(0);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).not.toMatch(/\bDROP TABLE\b|\bDELETE FROM\b|\bUPDATE public\./u);
  });

  it('recria finance_party_alive: PARTY_NOT_FOUND (pessoa fora da empresa) e PARTY_DELETED; SECURITY INVOKER, dono migrador', () => {
    const fn = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.finance_party_alive()', '$finance_party$;');
    expect(fn).not.toMatch(/SECURITY DEFINER/u);
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain("MESSAGE = 'PARTY_NOT_FOUND'");
    expect(fn).toContain("MESSAGE = 'PARTY_DELETED'");
    expect(fn).toContain("ERRCODE = '23503'");
    // Código estável para a API (DeepSeek): HINT fixo em cada recusa.
    expect(fn.match(/HINT = 'DZ23_FINANCE_PARTY_NOT_FOUND'/gu)).toHaveLength(2);
    expect(fn.match(/HINT = 'DZ23_FINANCE_PARTY_DELETED'/gu)).toHaveLength(1);
    expect(fn).toContain('p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = v_party::uuid');
    expect(fn).toContain('FOR KEY SHARE');
    // Registro antigo: a recusa de "não encontrada" vale só para pessoa nova no título.
    expect(fn).toMatch(/v_changed := TG_OP = 'INSERT' OR OLD\.resource IS DISTINCT FROM NEW\.resource\s+OR \(OLD\.data ->> 'partyId'\) IS DISTINCT FROM v_party;/u);
    expect(fn).toMatch(/IF NOT FOUND THEN\s+IF v_changed THEN/u);
    // A 003400 deixava passar "IF FOUND AND ..." (não achou = gravava): não mais.
    expect(fn).not.toContain('IF FOUND AND v_deleted_at IS NOT NULL');
    expect(sql).toContain('ALTER FUNCTION dz23_private.finance_party_alive() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.finance_party_alive() FROM PUBLIC;');
  });

  it('o comentário falso da 003400 ("a API valida a pessoa") é corrigido na migração nova', () => {
    expect(fix18).toContain('a API valida a pessoa');
    const header = sql.slice(0, sql.indexOf('SET LOCAL lock_timeout'));
    expect(header).toMatch(/a API não\s+(?:--\s*)?validava/u);
    expect(header).toMatch(/quem confere a pessoa do título é ESTE gatilho/u);
    expect(header).not.toMatch(/a API valida a pessoa\)/u);
  });

  it('bloco final falha fechado: função, gatilho e dono (proowner) de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f2_fix19_check$', '$f2_fix19_check$;');
    expect(check).toContain('NOT p.prosecdef AND p.proowner = v_migrator');
    expect(check).toContain("t.tgname = 'trg_workspace_records_finance_party_alive'");
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('p.proowner IS DISTINCT FROM v_migrator');
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_FIX19_SECURITY_DEFINER_OWNER:%'");
  });

  it('down: volta o corpo da 003400 (só PARTY_DELETED) e mantém o gatilho', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    const fn = block(down, 'CREATE OR REPLACE FUNCTION dz23_private.finance_party_alive()', '$finance_party$;');
    expect(fn).toContain('IF FOUND AND v_deleted_at IS NOT NULL THEN');
    expect(fn).not.toContain('PARTY_NOT_FOUND');
    expect(down).not.toContain('DROP TRIGGER');
    expect(down).toContain('ALTER FUNCTION dz23_private.finance_party_alive() OWNER TO dz23_migrator;');
  });
});
