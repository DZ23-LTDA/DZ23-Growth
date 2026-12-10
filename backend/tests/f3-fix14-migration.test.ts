import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F3-FIX14: a migração 20261203001901 (título do razão recusa pessoa EXCLUÍDA no banco, como a F2) e o down dela
 * (texto). O comportamento no Postgres está em f3-fix14.integration.test.ts; o ciclo up → down → up em
 * migration-cycle.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql';
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const code = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const body = (sql: string) => /AS \$fin_party\$([\s\S]*?)\$fin_party\$;/u.exec(sql)?.[1] ?? '';

describe('F3-FIX14: migração 001901', () => {
  it('existe com o down/, no padrão do motor (lock_timeout, só o migrador, search_path vazio, sem BEGIN/COMMIT)', () => {
    expect(existsSync(new URL(NAME, scripts))).toBe(true);
    expect(existsSync(new URL(`down/${NAME}`, scripts))).toBe(true);
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/mu);
    // Não toca em linha de negócio: nada de UPDATE/DELETE/INSERT, VALIDATE ou varredura dos títulos.
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE|INSERT)\b/imu);
    expect(sql).not.toMatch(/VALIDATE CONSTRAINT/u);
  });

  it('gatilhos: BEFORE INSERT OR UPDATE OF party_id no título e BEFORE INSERT na renegociação (só-inserção), a mesma função', () => {
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain('CREATE TRIGGER trg_fin_documents_party_alive BEFORE INSERT OR UPDATE OF party_id ON public.fin_documents\n  FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_party_alive();');
    expect(sql).toContain('CREATE TRIGGER trg_fin_renegotiations_party_alive BEFORE INSERT ON public.fin_renegotiations\n  FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_party_alive();');
    // Linha derivada (baixa/estorno) não é conferida: a baixa do título antigo não pode quebrar.
    expect(sql).not.toMatch(/ON public\.fin_ledger_entries/u);
    // Roda depois da guarda do título (BEFORE do mesmo evento rodam por nome): a chave imutável vem primeiro.
    expect('trg_fin_documents_party_alive' > 'trg_fin_documents_guard').toBe(true);
  });

  it('função: SECURITY INVOKER, dono dz23_migrator, search_path fixo, sem EXECUTE para PUBLIC; recusa como a F2', () => {
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain('CREATE FUNCTION dz23_private.fin_party_alive() RETURNS trigger\n    LANGUAGE plpgsql\n    SET search_path TO \'pg_catalog\'');
    expect(sql).not.toMatch(/SECURITY DEFINER/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.fin_party_alive() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.fin_party_alive() FROM PUBLIC;');
    expect(sql).not.toMatch(/GRANT [^;]*fin_party_alive/u);
    const fn = body(sql);
    // Só pessoa nova: INSERT, ou UPDATE que muda party_id; nulo passa; o migrador passa.
    expect(fn).toContain('IF NEW.party_id IS NULL THEN');
    expect(fn).toContain("IF TG_OP = 'UPDATE' AND OLD.party_id IS NOT DISTINCT FROM NEW.party_id THEN");
    expect(fn).toContain("IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN");
    // A busca casa inquilino, empresa e id da linha nova, com a trava da F2.
    expect(fn).toContain('WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.party_id\n     FOR KEY SHARE;');
    // Mesmo padrão e mensagem da F2 (dz23_private.finance_party_alive).
    const f2 = read(new URL('20261202003500_f2_fix19_titulo_pessoa_da_empresa.sql', scripts));
    const refusal = "RAISE EXCEPTION USING\n      ERRCODE = '23503',\n      MESSAGE = 'PARTY_DELETED',\n      HINT = 'DZ23_FINANCE_PARTY_DELETED',\n      DETAIL = 'A pessoa do título foi excluída: escolha outra pessoa.';";
    expect(f2).toContain(refusal);
    expect(fn).toContain(refusal);
  });

  it('conferência final falha fechada: função, ACL, gatilhos, RLS forçado e dono de toda SECURITY DEFINER', () => {
    const sql = code(read(new URL(NAME, scripts)));
    for (const marker of ['DZ23_F3_FIX14_FUNCTION_UNSAFE', 'DZ23_F3_FIX14_FUNCTION_EXPOSED', 'DZ23_F3_FIX14_TRIGGER_MISSING:%\', \'trg_fin_documents_party_alive',
      'DZ23_F3_FIX14_TRIGGER_MISSING:%\', \'trg_fin_renegotiations_party_alive', 'DZ23_F3_FIX14_RLS_NOT_FORCED', 'DZ23_F3_FIX14_SECURITY_DEFINER_OWNER']) {
      expect(sql, marker).toContain(marker);
    }
    expect(sql).toContain('p.proowner IS DISTINCT FROM v_migrator');
    expect(sql).toContain('acl.grantee IN (0, v_app)');
  });

  it('down: confere a transação (duas vezes), só o migrador, tira os dois gatilhos e a função, sem mexer em dado', () => {
    const down = code(read(new URL(`down/${NAME}`, scripts)));
    const top = down.replace(/\$([A-Za-z_][A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/gu, () => 'CORPO').split(';').map((part) => part.trim()).filter(Boolean);
    for (const statement of top) expect(statement, statement).toMatch(/^(SET LOCAL|SELECT pg_catalog\.set_config|DO CORPO)/u);
    const tx = /DO \$(\w+_down_tx)\$([\s\S]*?)\$\1\$/u.exec(down);
    expect(tx![2]).toContain('DZ23_F3_FIX14_DOWN_NOT_IN_TRANSACTION');
    const apply = /DO \$(\w+_down_apply)\$([\s\S]*?)\$\1\$/u.exec(down);
    expect(apply![2]).toMatch(/^\s*BEGIN\s+IF pg_catalog\.transaction_timestamp\(\) = pg_catalog\.statement_timestamp\(\) THEN/u);
    expect(apply![2]).toContain('DROP TRIGGER trg_fin_documents_party_alive ON public.fin_documents;');
    expect(apply![2]).toContain('DROP TRIGGER trg_fin_renegotiations_party_alive ON public.fin_renegotiations;');
    expect(apply![2]).toContain('DROP FUNCTION dz23_private.fin_party_alive();');
    expect(down).toContain('DZ23_F3_FIX14_DOWN_MIGRATION_ROLE');
    expect(down).toContain('DZ23_F3_FIX14_DOWN_DEPENDENCY_MISSING');
    expect(down).not.toMatch(/^\s*(UPDATE|DELETE|INSERT|TRUNCATE)\b/imu);
    const text = read(new URL(`down/${NAME}`, scripts));
    expect(text).toContain(`--   \\i down/${NAME}\n--   COMMIT;`);
  });
});
