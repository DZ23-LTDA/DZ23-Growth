import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F7-A3 (estático, REQ-F7-065): migração 20270101000200_f7_politica_mensagens.sql e o down. O comportamento no banco está em
 * f7-politica-mensagens.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');
const up = read('20270101000200_f7_politica_mensagens.sql');
const down = read('down/20270101000200_f7_politica_mensagens.sql');
const TABLES = ['messaging_consent_events', 'messaging_consents', 'messaging_templates'];

describe('F7-A3: migração 20270101000200 (política de mensagens)', () => {
  it('bloco padrão na up e no down', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(up.indexOf('MIGRATION_ROLE:%')).toBeLessThan(up.indexOf('CREATE '));
  });

  it('só cria as três tabelas; não muda tabela existente nem apaga dado', () => {
    expect([...up.matchAll(/CREATE TABLE public\.(\w+) \(/gu)].map((match) => match[1])).toEqual(TABLES);
    expect([...up.matchAll(/ALTER TABLE public\.(\w+)/gu)].every((match) => TABLES.includes(match[1]!))).toBe(true);
    expect(up).not.toMatch(/\n(?:DROP|DELETE|UPDATE|TRUNCATE|INSERT) /u);
    expect(up).not.toContain('SECURITY DEFINER');
  });

  it('chaves compostas por empresa', () => {
    for (const [columns, table] of [['contact_id', 'inbox_contacts'], ['party_id', 'parties'], ['evidence_message_id', 'inbox_messages'], ['last_event_id', 'messaging_consent_events']]) {
      expect(up).toMatch(new RegExp(`FOREIGN KEY \\(tenant_id, company_id, ${columns}\\)\\s+REFERENCES public\\.${table} \\(tenant_id, company_id, id\\)`, 'u'));
    }
  });

  it('RLS ligado e forçado; toda política do dz23_app filtra pela empresa', () => {
    for (const table of TABLES) {
      expect(up).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(up).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(up).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
    }
    const policies = [...up.matchAll(/CREATE POLICY (\w+) ON public\.\w+ FOR \w+ TO dz23_app\n([^;]+);/gu)];
    expect(policies).toHaveLength(8);
    for (const [, name, body] of policies) {
      expect(body, name).toContain("tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)");
      expect(body, name).toContain("company_id = pg_catalog.current_setting('dz23.company_id'::text, true)");
    }
  });

  it('privilégio mínimo: sem DELETE; evento só com inserção', () => {
    expect(up.match(/\nGRANT [^;]+;/gu)!.map((grant) => grant.trim())).toEqual([
      ...TABLES.map((table) => `GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`),
      'GRANT UPDATE (status, last_event_id, last_event_seq, occurred_at, by_word, updated_at) ON TABLE public.messaging_consents TO dz23_app;',
      'GRANT UPDATE (category, body_text, variables, supported, status, meta_template_id, synced_at) ON TABLE public.messaging_templates TO dz23_app;',
    ]);
    expect(up.match(/EXECUTE FUNCTION dz23_private\.reject_audit_mutation\(\)/gu)).toHaveLength(2);
  });

  it('dar exige o texto mostrado; a identidade fica só como resumo; nenhuma coluna de telefone, nome, texto do cliente ou preço', () => {
    expect(up).toContain("CHECK (action <> 'concedido'::text OR pg_catalog.btrim(COALESCE(notice_text, ''::text)) <> ''::text)");
    expect(up).toContain("subject_hash ~ '^[0-9a-f]{64}$'");
    const columns = [...up.matchAll(/\n {4}(\w+) (?:uuid|text|jsonb|boolean|bigint|timestamp)/gu)].map((match) => match[1]!);
    expect(columns.length).toBeGreaterThan(25);
    expect(columns.filter((column) => /phone|telefone|bsuid|customer|name_|message_body|price|preco|cost|cents/u.test(column))).toEqual([]);
  });

  it('o down recusa fora de transação e com dado, e tira só o que a up criou', () => {
    expect(down).toContain('DZ23_F7_POLITICA_MENSAGENS_DOWN_NOT_IN_TRANSACTION');
    expect(down.indexOf('DOWN_COM_DADOS')).toBeGreaterThan(0);
    expect(down.indexOf('DOWN_COM_DADOS')).toBeLessThan(down.indexOf('DROP TABLE'));
    expect([...down.matchAll(/DROP TABLE public\.(\w+);/gu)].map((match) => match[1])).toEqual(['messaging_templates', 'messaging_consents', 'messaging_consent_events']);
    expect(down.match(/DROP FUNCTION/gu)).toHaveLength(1);
  });
});
