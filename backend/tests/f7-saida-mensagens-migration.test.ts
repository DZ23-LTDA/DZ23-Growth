import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F7-B1 (estático, REQ-F7-065): migração 20270101000400_f7_saida_mensagens.sql e o down. O comportamento no banco está em
 * f7-saida-mensagens.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');
const up = read('20270101000400_f7_saida_mensagens.sql');
const down = read('down/20270101000400_f7_saida_mensagens.sql');
const TABLES = ['inbox_channel_throttles', 'messaging_dunning_consent'];
const functionOf = (sql: string, name: string) => {
  const start = sql.search(new RegExp(`CREATE (?:OR REPLACE )?FUNCTION public\\.${name}`, 'u'));
  return start < 0 ? '' : sql.slice(start, sql.indexOf('$$;', start) + 3).replace('CREATE OR REPLACE FUNCTION', 'CREATE FUNCTION');
};

describe('F7-B1: migração 20270101000400 (saída de mensagens)', () => {
  it('bloco padrão na up e no down', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(up.indexOf('MIGRATION_ROLE:%')).toBeLessThan(up.indexOf('ALTER TABLE'));
  });

  it('não apaga dado e não reescreve tabela: nenhuma coluna nova tem valor padrão calculado', () => {
    expect([...up.matchAll(/CREATE TABLE public\.(\w+) \(/gu)].map((match) => match[1])).toEqual(TABLES);
    expect(up).not.toMatch(/\n\s*(?:DROP|DELETE|TRUNCATE) /u);
    expect([...up.matchAll(/ADD COLUMN \w+ [^,;]*DEFAULT ([^,;]+)/gu)].map((match) => match[1]!.trim())).toEqual(['0 NOT NULL']);
  });

  it('RLS ligado e forçado; política do dz23_app filtra pela empresa; privilégio mínimo, sem DELETE', () => {
    for (const table of TABLES) {
      for (const text of ['ENABLE', 'FORCE']) expect(up).toContain(`ALTER TABLE public.${table} ${text} ROW LEVEL SECURITY;`);
      expect(up).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
    }
    const policies = [...up.matchAll(/CREATE POLICY (\w+) ON public\.\w+ FOR \w+ TO dz23_app\n([^;]+);/gu)];
    expect(policies).toHaveLength(4);
    for (const [, name, body] of policies) for (const key of ['tenant_id', 'company_id']) expect(body, name).toContain(`${key} = pg_catalog.current_setting('dz23.${key}'::text, true)`);
    expect(up.match(/\nGRANT [^;]+;/gu)!.map((grant) => grant.trim())).toEqual([
      'GRANT USAGE ON SEQUENCE public.inbox_channel_outbox_queue_seq TO dz23_app;',
      'GRANT EXECUTE ON FUNCTION public.defer_omnichannel_dispatch(uuid, uuid, text, text) TO dz23_app;',
      'GRANT SELECT ON TABLE public.inbox_channel_throttles TO dz23_app;',
      'GRANT SELECT, INSERT ON TABLE public.messaging_dunning_consent TO dz23_app;',
      'GRANT UPDATE (mode, activated_at, activated_by, without_consent) ON TABLE public.messaging_dunning_consent TO dz23_app;',
    ]);
  });

  it('o claim mantém, palavra por palavra, o passo do lease esgotado (DEC-52) e só muda a escolha das candidatas', () => {
    const before = functionOf(read('20261128210000_omnichannel_lease_exhausted_sent.sql'), 'claim_omnichannel_outbox');
    const after = functionOf(up, 'claim_omnichannel_outbox');
    const upTo = before.indexOf('  WITH candidates AS (');
    expect(upTo).toBeGreaterThan(1000);
    expect(after.startsWith(before.slice(0, upTo))).toBe(true);
    expect(after.replace('      claimed_at = pg_catalog.clock_timestamp(),\n', '').endsWith(before.slice(before.indexOf('  ), claimed AS (')))).toBe(true);
    for (const rule of ['ahead.queue_seq < outbox.queue_seq', 'throttle.paused_until > pg_catalog.now()', 'last_claimed_at NULLS FIRST', 'SKIP LOCKED']) expect(after).toContain(rule);
  });

  it('o down recusa fora de transação e com dado, e devolve as duas funções exatamente como eram', () => {
    expect(down).toContain('DZ23_F7_SAIDA_MENSAGENS_DOWN_NOT_IN_TRANSACTION');
    expect(down.indexOf('DOWN_COM_DADOS')).toBeGreaterThan(0);
    expect(down.indexOf('DOWN_COM_DADOS')).toBeLessThan(down.indexOf('DROP '));
    for (const [file, name] of [['20261128210000_omnichannel_lease_exhausted_sent.sql', 'claim_omnichannel_outbox'], ['20261128160000_omnichannel_dispatch_at_most_once.sql', 'omnichannel_outbox_settle_message']] as const) {
      expect(functionOf(down, name), name).toBe(functionOf(read(file), name));
    }
    expect([...down.matchAll(/DROP TABLE public\.(\w+);/gu)].map((match) => match[1]).sort()).toEqual([...TABLES].sort());
  });
});
