import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { WEBHOOK_EVENT_TYPES } from '../api/src/integration-events/event-catalog.js';

/* F7-B5 (estático): 20270101000600_f7_webhooks_saida.sql e o down. O comportamento no banco: f7-webhooks-saida.integration.test.ts. */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');
const up = () => read('20270101000600_f7_webhooks_saida.sql');
const down = () => read('down/20270101000600_f7_webhooks_saida.sql');
const TABLES = ['webhook_endpoints', 'webhook_outbound_events', 'webhook_deliveries', 'webhook_capture_state'];

describe('F7-B5: migração 20270101000600 (webhooks de saída)', () => {
  it('bloco padrão na up e no down', () => {
    for (const sql of [up(), down()]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });
  it('quatro tabelas com RLS ligado e forçado, sem DELETE para o app', () => {
    expect([...up().matchAll(/CREATE TABLE public\.(\w+) \(/gu)].map((match) => match[1])).toEqual(TABLES);
    for (const table of TABLES) {
      expect(up()).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(up()).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(up()).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(up()).not.toMatch(/GRANT[^;]*DELETE/u);
  });
  it('um evento por origem, uma entrega por evento e destino, e os tipos do banco são os do código', () => {
    expect(up()).toContain('CONSTRAINT webhook_outbound_events_source_key UNIQUE (tenant_id, company_id, source_kind, source_id)');
    expect(up()).toContain('CONSTRAINT webhook_deliveries_event_endpoint_key UNIQUE (tenant_id, company_id, event_id, endpoint_id)');
    const listed = /webhook_outbound_events_type_check CHECK \(type = ANY \(ARRAY\[([^\]]+)\]/u.exec(up())?.[1] ?? '';
    expect([...listed.matchAll(/'([^']+)'/gu)].map((match) => match[1])).toEqual([...WEBHOOK_EVENT_TYPES]);
  });
  it('não cria coluna de segredo, endereço nem conteúdo', () => {
    expect(up()).not.toMatch(/^\s{4}\w*(secret|url|payload|body|summary|phone|email|cents)\w*\s+(text|jsonb)/gimu);
  });
  it('o down recusa fora de transação e com dado, antes de apagar', () => {
    expect(down()).toContain('DZ23_F7_WEBHOOKS_DOWN_NOT_IN_TRANSACTION');
    expect(down().indexOf('DOWN_COM_DADOS')).toBeGreaterThan(0);
    expect(down().indexOf('DOWN_COM_DADOS')).toBeLessThan(down().indexOf('DROP TABLE'));
  });
});
