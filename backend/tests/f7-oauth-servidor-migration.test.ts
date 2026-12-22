import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F7-A5 (estático, REQ-F7-065): migração 20270101000300_f7_oauth_servidor.sql e o down. O comportamento no banco está em
 * f7-oauth-servidor.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');
const up = read('20270101000300_f7_oauth_servidor.sql');
const down = read('down/20270101000300_f7_oauth_servidor.sql');
const MUTABLE = ['oauth_clients', 'oauth_grants', 'oauth_codes', 'oauth_tokens'];
const TABLES = [...MUTABLE, 'oauth_audit_events'];

describe('F7-A5: migração 20270101000300 (servidor OAuth)', () => {
  it('bloco padrão na up e no down', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(up.indexOf('MIGRATION_ROLE:%')).toBeLessThan(up.indexOf('CREATE '));
  });

  it('só cria: cinco tabelas e uma função, sem mexer em tabela existente', () => {
    expect([...up.matchAll(/CREATE TABLE public\.(\w+) \(/gu)].map((match) => match[1])).toEqual(TABLES);
    expect([...up.matchAll(/CREATE FUNCTION (\S+)\(\)/gu)].map((match) => match[1])).toEqual(['dz23_private.oauth_state_forward_only']);
    expect([...up.matchAll(/ALTER TABLE public\.(\w+)/gu)].every((match) => TABLES.includes(match[1]!))).toBe(true);
    expect(up).not.toMatch(/\n(?:DROP|DELETE|UPDATE|TRUNCATE|INSERT) /u);
    expect(up).not.toContain('SECURITY DEFINER');
    // A trilha usa a recusa comum do projeto (rls-coverage.integration.test.ts exige).
    expect(up.match(/EXECUTE FUNCTION dz23_private\.reject_audit_mutation\(\)/gu)).toHaveLength(2);
  });

  it('RLS ligado e forçado; toda política do dz23_app filtra pela empresa ou pelo resumo exato', () => {
    for (const table of TABLES) {
      expect(up).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(up).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
    }
    const policies = [...up.matchAll(/CREATE POLICY (\w+) ON public\.\w+ FOR (\w+) TO dz23_app\n([^;]+);/gu)];
    expect(policies).toHaveLength(TABLES.length * 2 + MUTABLE.length + 2);
    for (const [, name, command, body] of policies) {
      if (name!.endsWith('_app_hash_lookup')) {
        expect(command).toBe('SELECT');
        expect(body).toMatch(/_hash = NULLIF\(pg_catalog\.current_setting\('dz23\.oauth_(?:code|token)_hash'::text, true\), ''::text\)/u);
      } else {
        expect(body, name).toContain("tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)");
        expect(body, name).toContain("company_id = pg_catalog.current_setting('dz23.company_id'::text, true)");
      }
    }
  });

  it('privilégio mínimo: sem DELETE; UPDATE só nas colunas de estado; trilha só com inserção', () => {
    const grants = up.match(/\nGRANT [^;]+;/gu)!.map((grant) => grant.trim());
    expect(grants.filter((grant) => grant.includes('UPDATE'))).toEqual([
      'GRANT UPDATE (name, redirect_uris, refresh_allowed, disabled_at, updated_at, updated_by) ON TABLE public.oauth_clients TO dz23_app;',
      'GRANT UPDATE (last_used_at, revoked_at, revoked_reason) ON TABLE public.oauth_grants TO dz23_app;',
      'GRANT UPDATE (used_at) ON TABLE public.oauth_codes TO dz23_app;',
      'GRANT UPDATE (used_at, revoked_at, revoked_reason) ON TABLE public.oauth_tokens TO dz23_app;',
    ]);
    expect(grants.filter((grant) => !grant.includes('UPDATE'))).toEqual(TABLES.map((table) => `GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`));
    for (const table of TABLES) expect(up).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
  });

  it('código, token e segredo só como SHA-256 em hex', () => {
    for (const column of ['secret_hash', 'code_hash', 'token_hash']) expect(up).toMatch(new RegExp(`${column} ~ '\\^\\[0-9a-f\\]\\{64\\}\\$'`, 'u'));
    const columns = [...up.matchAll(/\n {4}(\w+) (?:uuid|text|jsonb|boolean|timestamp)/gu)].map((match) => match[1]!);
    expect(columns.filter((column) => /^(?:token|code|secret|access_token|refresh_token|client_secret|state|verifier|code_verifier)$/u.test(column))).toEqual([]);
  });

  it('o down recusa fora de transação e com dado, e tira só o que a up criou', () => {
    expect(down).toContain('DZ23_F7_OAUTH_SERVIDOR_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F7_OAUTH_SERVIDOR_DOWN_COM_DADOS');
    expect(down.indexOf('DOWN_COM_DADOS')).toBeLessThan(down.indexOf('DROP TABLE'));
    expect([...down.matchAll(/DROP TABLE public\.(\w+);/gu)].map((match) => match[1])).toEqual([...TABLES].reverse());
    expect(down.match(/DROP FUNCTION/gu)).toHaveLength(1);
  });
});
