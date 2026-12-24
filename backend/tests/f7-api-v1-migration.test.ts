import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-C2: texto da migração 20270101000850. O comportamento no Postgres está em f7-api-v1.integration.test.ts. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101000850_f7_api_v1.sql');
const down = read('down/20270101000850_f7_api_v1.sql');
const actionsOf = (sql: string) => [.../CONSTRAINT oauth_audit_events_action_check CHECK \(action = ANY \(ARRAY\[([\s\S]*?)\]\)\)/u.exec(sql)![1]!.matchAll(/'(\w+)'/gu)].map(([, action]) => action);

describe('F7-C2: migração da API v1', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_API_V1_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    for (const table of ['companies', 'oauth_audit_events']) {
      const lock = up.indexOf(`LOCK TABLE public.${table} IN ACCESS EXCLUSIVE MODE;`);
      expect(lock).toBeGreaterThan(0);
      expect(lock).toBeLessThan(up.indexOf(`ALTER TABLE public.${table}`));
    }
  });

  it('a chave é única por empresa e credencial, com RLS forçado, sem DELETE para o aplicativo e sem coluna para o corpo', () => {
    expect(up).toContain('CREATE UNIQUE INDEX uq_public_api_idempotency_keys ON public.public_api_idempotency_keys USING btree (tenant_id, company_id, credential_ref, key_hash);');
    expect(up).toContain('ALTER TABLE public.public_api_idempotency_keys FORCE ROW LEVEL SECURITY;');
    expect([...up.matchAll(/^GRANT .*$/gmu)].map(([line]) => line)).toEqual([
      'GRANT SELECT, INSERT ON TABLE public.public_api_idempotency_keys TO dz23_app;',
      'GRANT UPDATE (request_hash, status, attempt, locked_until, response_status, resource_id) ON TABLE public.public_api_idempotency_keys TO dz23_app;',
      'GRANT EXECUTE ON FUNCTION dz23_private.public_api_purge_idempotency(text, text, integer) TO dz23_app;',
    ]);
    const table = /CREATE TABLE public\.public_api_idempotency_keys \(([\s\S]*?)\n\);/u.exec(up)![1]!;
    expect(table).not.toMatch(/\b(?:body|payload|response_body|idempotency_key) /u);
  });

  it('a marca de teste nasce desligada, não sai e só entra em empresa sem movimento', () => {
    expect(up).toContain('ADD COLUMN is_test boolean DEFAULT false NOT NULL;');
    for (const code of ['COMPANY_TEST_MARK_FINAL', 'COMPANY_TEST_MARK_SCOPE', 'COMPANY_TEST_MARK_HAS_DATA']) expect(up).toContain(`RAISE EXCEPTION '${code}'`);
    expect(up).not.toMatch(/UPDATE public\.companies/u);
  });

  it('a trilha do OAuth só ganha uma ação, e o down devolve a lista da 000300', () => {
    const before = actionsOf(read('20270101000300_f7_oauth_servidor.sql'));
    expect(actionsOf(up)).toEqual([...before, 'acesso_recusado']);
    expect(actionsOf(down)).toEqual(before);
  });

  it('o down recusa com dado antes de tirar qualquer coisa', () => {
    const refusal = down.indexOf('DOWN_COM_DADOS');
    expect(refusal).toBeGreaterThan(down.indexOf('DOWN_NOT_IN_TRANSACTION'));
    expect(refusal).toBeLessThan(down.search(/^(?:DROP|ALTER TABLE public\.\w+ DROP)/mu));
  });
});
