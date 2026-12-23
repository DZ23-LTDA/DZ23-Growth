import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-B7: texto das migrações 20270101000800 (nova) e 20270101000400 (LOCK que a junção pediu). */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101000800_f7_cobranca_na_fila.sql');
const down = read('down/20270101000800_f7_cobranca_na_fila.sql');
const guardOf = (sql: string) => /FUNCTION dz23_private\.fin_dunning_dispatch_guard\(\) RETURNS trigger\n([\s\S]*?\n\$guard\$;)/u.exec(sql)?.[1];

describe('F7-B7: migração da cobrança na fila', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_COBRANCA_NA_FILA_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('liga por chave da mesma empresa, uma mensagem por despacho, só no WhatsApp', () => {
    expect(up).toMatch(/FOREIGN KEY \(tenant_id, company_id, inbox_message_id\) REFERENCES public\.inbox_messages \(tenant_id, company_id, id\)\s+DEFERRABLE INITIALLY DEFERRED/u);
    expect(up).toMatch(/CREATE UNIQUE INDEX \w+ ON public\.fin_dunning_dispatches USING btree \(tenant_id, company_id, inbox_message_id\)/u);
    expect(up).toMatch(/CHECK \(inbox_message_id IS NULL OR channel = 'whatsapp'::text\)/u);
  });

  it('a função das empresas com fila vencida é fechada: só ids, só a API, caminho de busca fixo', () => {
    expect(up).toMatch(/FUNCTION public\.list_due_omnichannel_outbox_scopes\(p_limit integer\) RETURNS TABLE\(tenant_id text, company_id text\)[\s\S]*?SECURITY DEFINER\s+SET search_path TO 'pg_catalog'/u);
    expect([...up.matchAll(/^GRANT .*$/gmu)].map(([line]) => line)).toEqual(['GRANT EXECUTE ON FUNCTION public.list_due_omnichannel_outbox_scopes(integer) TO dz23_app;']);
    expect(up).toContain('REVOKE ALL ON FUNCTION public.list_due_omnichannel_outbox_scopes(integer) FROM PUBLIC;');
  });

  it('não apaga nem reescreve nada; o down recusa com dado antes de tirar a coluna e devolve a guarda da F3 palavra por palavra', () => {
    expect(up).not.toMatch(/\b(?:DROP|DELETE|TRUNCATE)\b/u);
    expect(down.indexOf('DOWN_COM_DADOS')).toBeGreaterThan(0);
    expect(down.indexOf('DOWN_NOT_IN_TRANSACTION')).toBeGreaterThan(0);
    expect(down.indexOf('DOWN_COM_DADOS')).toBeLessThan(down.search(/^(?:DROP|ALTER TABLE public\.fin_dunning_dispatches DROP)/mu));
    expect(guardOf(down)).toBe(guardOf(read('20261203001600_f3_regua.sql')));
    expect(guardOf(up)).not.toBe(guardOf(down));
  });

  it('a 000400 trava a fila antes de mexer nela', () => {
    const sql = read('20270101000400_f7_saida_mensagens.sql');
    const lock = sql.indexOf('LOCK TABLE public.inbox_channel_outbox IN ACCESS EXCLUSIVE MODE;');
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(sql.indexOf('ALTER TABLE public.inbox_channel_outbox'));
  });
});