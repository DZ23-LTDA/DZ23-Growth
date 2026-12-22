import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F7-A1 (estático, REQ-F7-065): migração 20270101000100_f7_vinculos_atendimento.sql e o down. O comportamento no banco está
 * em f7-vinculos-atendimento.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');
const up = read('20270101000100_f7_vinculos_atendimento.sql');
const down = read('down/20270101000100_f7_vinculos_atendimento.sql');
const TABLES = ['inbox_contact_identities', 'inbox_conversation_links'];

describe('F7-A1: migração 20270101000100 (vínculos do atendimento)', () => {
  it('bloco padrão na up e no down', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(up.indexOf('MIGRATION_ROLE:%')).toBeLessThan(up.indexOf('ALTER TABLE public'));
  });

  it('cria só as duas tabelas; na tabela existente só acrescenta', () => {
    expect([...up.matchAll(/CREATE TABLE public\.(\w+) \(/gu)].map((match) => match[1])).toEqual(TABLES);
    expect(up).not.toMatch(/\bDROP (?:TABLE|COLUMN|CONSTRAINT|INDEX)\b/u);
    expect(up).not.toMatch(/\n\s*(?:DELETE|TRUNCATE|UPDATE) /u);
    expect(up).not.toContain('SECURITY DEFINER');
  });

  it('chaves compostas por empresa; cadastro gravado só quando o vínculo é certo (R-F7-03)', () => {
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties (tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, contact_id) REFERENCES public.inbox_contacts (tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, conversation_id) REFERENCES public.inbox_conversations (tenant_id, company_id, id)');
    expect(up).toContain("CHECK ((party_id IS NOT NULL) = (party_link_status = ANY (ARRAY['automatico'::text, 'confirmado'::text])))");
  });

  it('RLS ligado e forçado, política só pela empresa, sem DELETE e com UPDATE por coluna', () => {
    for (const table of TABLES) {
      expect(up).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(up).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(up).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
    }
    // O FORCE da tabela existente sai só para o preenchimento e volta na mesma transação.
    expect(up.indexOf('ALTER TABLE public.inbox_contacts NO FORCE')).toBeLessThan(up.lastIndexOf('ALTER TABLE public.inbox_contacts FORCE'));
    const policies = [...up.matchAll(/CREATE POLICY (\w+) ON public\.\w+ FOR \w+ TO dz23_app\n([^;]+);/gu)];
    expect(policies).toHaveLength(6);
    for (const [, name, body] of policies) {
      expect(body, name).toContain("tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)");
      expect(body, name).toContain("company_id = pg_catalog.current_setting('dz23.company_id'::text, true)");
    }
    expect(up.match(/\nGRANT [^;]+;/gu)!.map((grant) => grant.trim())).toEqual([
      'GRANT SELECT, INSERT ON TABLE public.inbox_contact_identities TO dz23_app;',
      'GRANT SELECT, INSERT ON TABLE public.inbox_conversation_links TO dz23_app;',
      'GRANT UPDATE (contact_id, replaced_at, replaced_by) ON TABLE public.inbox_contact_identities TO dz23_app;',
      'GRANT UPDATE (unlinked_at, unlinked_by) ON TABLE public.inbox_conversation_links TO dz23_app;',
    ]);
  });

  it('o down recusa fora de transação e com dado que se perderia', () => {
    expect(down).toContain('DZ23_F7_VINCULOS_ATENDIMENTO_DOWN_NOT_IN_TRANSACTION');
    expect(down.indexOf('DOWN_COM_DADOS')).toBeGreaterThan(0);
    expect(down.indexOf('DOWN_COM_DADOS')).toBeLessThan(down.indexOf('DROP TABLE'));
    expect([...down.matchAll(/DROP TABLE public\.(\w+);/gu)].map((match) => match[1])).toEqual([...TABLES].reverse());
  });
});
