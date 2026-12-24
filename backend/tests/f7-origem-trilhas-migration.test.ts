import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-FIX-SEG-2: texto da migração 20270101001820 e da reversão. O comportamento no banco está em `f7-origem-trilhas.integration.test.ts` e `f7-conexoes-permissoes.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001820_f7_origem_trilhas.sql');
const down = read('down/20270101001820_f7_origem_trilhas.sql');
const COLUMNS = ['via_connection_id', 'via_client_name', 'via_function_key', 'via_operation_id'];
const NEW_TRAILS = "ARRAY['inbox_audit_events', 'fiscal_audit_events', 'oauth_audit_events']";
const TRAILS = "ARRAY['audit_trail', 'inbox_audit_events', 'fiscal_audit_events', 'oauth_audit_events']";

describe('F7-FIX-SEG-2: migração da origem nas trilhas', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_ORIGEM_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('um mecanismo só: as três trilhas ganham as colunas, e as quatro o mesmo valor padrão lido da transação', () => {
    expect(up).toContain(`FOREACH v_name IN ARRAY ${NEW_TRAILS} LOOP`);
    expect(up).toContain(`FOREACH v_name IN ARRAY ${TRAILS} LOOP`);
    for (const column of COLUMNS) {
      expect(up).toMatch(new RegExp(`ADD COLUMN ${column} (?:uuid|text)[,']`, 'u'));
      expect(up).toContain(`ALTER COLUMN ${column} SET DEFAULT NULLIF(pg_catalog.current_setting('dz23.${column}', true), '')`);
    }
    expect(up).toMatch(/BETWEEN 1 AND 200\)\) NOT VALID'/u);
  });

  it('as trilhas continuam só de inserção: nenhum gatilho, política ou linha antiga muda, e o único privilégio novo é o da contagem', () => {
    expect(up).not.toMatch(/CREATE POLICY|DROP |DISABLE|UPDATE public\.|INSERT INTO|DELETE FROM|ROW LEVEL SECURITY/u);
    expect(up.match(/^GRANT .*$/gmu)).toEqual(['GRANT UPDATE (items, invoices, messages, deletions) ON public.connection_daily_usage TO dz23_app;']);
  });

  it('no fim confere um privilégio por chamada (R-F7-74), os gatilhos e o RLS', () => {
    const check = up.slice(up.indexOf('DO $f7seg2_check$'));
    expect(check).not.toMatch(/'(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE)\s*,\s*(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE)/u);
    for (const code of ['PRIVILEGE', 'GUARD_MISSING', 'RLS_MISSING']) expect(check).toContain(`DZ23_F7_ORIGEM_${code}`);
  });

  it('o down recusa fora de transação e com dado, antes de apagar qualquer coisa, e devolve a contagem fixa', () => {
    for (const guard of ['DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS']) {
      expect(down.indexOf(guard)).toBeGreaterThan(0);
      expect(down.indexOf(guard)).toBeLessThan(down.indexOf('DROP CONSTRAINT'));
    }
    for (const column of COLUMNS) expect(down).toContain(`DROP COLUMN ${column}`);
    expect(down).toContain('REVOKE UPDATE (items, invoices, messages, deletions) ON public.connection_daily_usage FROM dz23_app;');
    expect(down).not.toContain('CONNECTION_USAGE_COUNT_INVALID');
  });
});
