import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-FIX-O8 (item 7): migração 20261210001410_f4_intencao_remocao_certificado.sql (teste estático; o efeito no banco fica
 * em f4-certificados.integration.test.ts).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001410_f4_intencao_remocao_certificado.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const TABLE = 'public.fiscal_certificate_removal_intents';

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('F4-FIX-O8 item 7: migração da intenção de remover o certificado (estático)', () => {
  it('existe com o down/, vem depois da 001401, confere papel e dependências, sem SECURITY DEFINER', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210001401_f4_nfgas.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_MIGRATION_ROLE:%'");
    for (const dependency of ['public.company_establishments', 'public.fiscal_certificates', 'public.fiscal_certificate_removals']) {
      expect(code).toContain(`'${dependency}'`);
    }
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('só-inserção: uma intenção por certificado, sem UPDATE/DELETE/TRUNCATE; RLS forçada; dz23_app só SELECT e INSERT', () => {
    const table = block(code, `CREATE TABLE ${TABLE} (`, ');\n');
    expect(table).toContain('CONSTRAINT fiscal_certificate_removal_intents_pkey PRIMARY KEY (tenant_id, company_id, certificate_id)');
    expect(table).toContain('REFERENCES public.fiscal_certificates (tenant_id, company_id, id)');
    expect(table).toContain('REFERENCES public.company_establishments (tenant_id, company_id, id)');
    expect(code).toContain(`BEFORE UPDATE OR DELETE ON ${TABLE} FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();`);
    expect(code).toContain(`BEFORE TRUNCATE ON ${TABLE} FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();`);
    expect(code).toContain(`ALTER TABLE ${TABLE} ENABLE ROW LEVEL SECURITY;`);
    expect(code).toContain(`ALTER TABLE ${TABLE} FORCE ROW LEVEL SECURITY;`);
    expect(code).toContain(`REVOKE ALL ON TABLE ${TABLE} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    expect(code).toContain(`GRANT SELECT, INSERT ON TABLE ${TABLE} TO dz23_app;`);
    expect(code).not.toMatch(/GRANT[^;]*(UPDATE|DELETE)[^;]*fiscal_certificate_removal_intents/u);
    const stamp = block(code, 'CREATE FUNCTION dz23_private.f4_certificate_removal_intent_stamp()', '$stamp$;');
    expect(stamp).toContain('v_establishment <> NEW.establishment_id');
    expect(stamp).toContain('NEW.requested_at := pg_catalog.now();');
  });

  it('bloco final confere privilégio exigido UM POR VEZ (AND), nunca com lista; 3 gatilhos, 2 FK, função e dono das SECURITY DEFINER', () => {
    const check = block(code, 'DO $f4_intencao_check$', '$f4_intencao_check$;');
    expect(check).toContain("NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT')");
    expect(check).toContain("NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT')");
    // Exigir com lista ("SELECT,INSERT") passaria com só um dos dois (F4-FIX-O8 item 10).
    expect(check).not.toMatch(/NOT pg_catalog\.has_table_privilege\([^)]*'[A-Z]+,[A-Z,]+'\)/u);
    expect(check).toContain('DZ23_F4_INTENCAO_REMOCAO_RLS_MISSING');
    expect(check).toContain('DZ23_F4_INTENCAO_REMOCAO_POLICY_MISSING');
    expect(check).toMatch(/<> 3 THEN\s+RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_TRIGGER_MISSING'/u);
    expect(check).toMatch(/<> 2 THEN\s+RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_FK_MISSING'/u);
    expect(check).toContain('DZ23_F4_INTENCAO_REMOCAO_FUNCTION_UNSAFE');
    expect(check).toContain('DZ23_F4_INTENCAO_REMOCAO_SECURITY_DEFINER_OWNER');
  });

  it('down recusa com qualquer intenção gravada antes de apagar; não toca na conclusão', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_DOWN_HAS_ROWS:%'");
    expect(downCode).toContain(`FROM ${TABLE};`);
    expect(downCode.indexOf('DOWN_HAS_ROWS')).toBeLessThan(downCode.indexOf('DROP TABLE'));
    expect(downCode).toContain(`DROP TABLE ${TABLE};`);
    expect(downCode).toContain('DROP FUNCTION dz23_private.f4_certificate_removal_intent_stamp();');
    expect(downCode).not.toContain('DROP TABLE public.fiscal_certificate_removals');
  });
});
