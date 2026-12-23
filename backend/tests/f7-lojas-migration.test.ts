import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MARKETPLACE_IDS } from '../api/src/marketplaces/marketplace.port.js';
import { ORDER_EVENT_KINDS, ORDER_STATES } from '../api/src/marketplaces/orders/orders.repository.js';
import { SALES_ORIGINS } from '../shared/src/sales.js';

/* F7-B4 (estático): 20270101000500_f7_lojas.sql e o down. O comportamento no banco: f7-lojas-pedidos.integration.test.ts. */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');
const up = () => read('20270101000500_f7_lojas.sql');
const down = () => read('down/20270101000500_f7_lojas.sql');
const TABLES = ['marketplace_stores', 'marketplace_item_mappings', 'marketplace_orders', 'marketplace_order_events', 'marketplace_sync_cursors'];
const listIn = (sql: string, constraint: string) => {
  const body = new RegExp(`${constraint}\\s+CHECK \\([^\\n]*?(?:ARRAY\\[|IN \\()([^\\])]+)`, 'u').exec(sql)?.[1] ?? '';
  return [...body.matchAll(/'([^']+)'/gu)].map((match) => match[1]);
};

describe('F7-B4: migração 20270101000500 (lojas)', () => {
  it('bloco padrão na up e no down', () => {
    for (const sql of [up(), down()]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_LOJAS_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('cria as cinco tabelas, todas com RLS ligado e forçado, sem DELETE para o app', () => {
    expect([...up().matchAll(/CREATE TABLE public\.(\w+) \(/gu)].map((match) => match[1])).toEqual(TABLES);
    for (const table of TABLES) {
      expect(up()).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(up()).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(up()).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(up()).not.toMatch(/GRANT[^;]*DELETE/u);
    expect(up()).toContain('GRANT SELECT, INSERT ON TABLE public.marketplace_order_events TO dz23_app;');
    expect(up()).not.toMatch(/GRANT UPDATE[^;]*marketplace_order_events/u);
  });

  it('as listas do banco são as do código', () => {
    expect(listIn(up(), 'sales_documents_origin_check')).toEqual([...SALES_ORIGINS]);
    expect(SALES_ORIGINS).toContain('marketplace');
    expect(listIn(up(), 'marketplace_stores_marketplace_check')).toEqual([...MARKETPLACE_IDS]);
    expect(listIn(up(), 'marketplace_orders_state_check')).toEqual([...ORDER_STATES]);
    expect(listIn(up(), 'marketplace_order_events_kind_check')).toEqual([...ORDER_EVENT_KINDS]);
  });

  it('um pedido por loja, uma venda por pedido, e loja ativa só com depósito', () => {
    expect(up()).toContain('CONSTRAINT marketplace_orders_external_key UNIQUE (tenant_id, company_id, store_id, external_id)');
    expect(up()).toContain('CONSTRAINT marketplace_orders_sale_key UNIQUE (tenant_id, company_id, sales_document_id)');
    expect(up()).toMatch(/marketplace_stores_active_location_check CHECK \(status <> 'ativa'::text OR location_id IS NOT NULL/u);
    expect(up()).toContain('FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations (tenant_id, company_id, id)');
    expect(up()).toContain('FOREIGN KEY (tenant_id, company_id, sales_document_id) REFERENCES public.sales_documents (tenant_id, company_id, id)');
  });

  it('R-F7-50: a resposta de quem pagou tem coluna própria, conferida e gravável pelo app', () => {
    expect(up()).toMatch(/\n {4}informed_payers jsonb,\n/u);
    expect(up()).toContain("CONSTRAINT marketplace_orders_payers_check CHECK (informed_payers IS NULL OR pg_catalog.jsonb_typeof(informed_payers) = 'object'::text)");
    expect(up()).toMatch(/GRANT UPDATE \([^;]*\binformed_payers\b[^;]*ON TABLE public\.marketplace_orders TO dz23_app;/u);
  });

  it('o down recusa fora de transação e com dado, antes de mudar qualquer coisa', () => {
    expect(down()).toContain('DZ23_F7_LOJAS_DOWN_NOT_IN_TRANSACTION');
    expect(down().indexOf('DOWN_COM_DADOS')).toBeGreaterThan(0);
    expect(down().indexOf('DOWN_COM_DADOS')).toBeLessThan(down().indexOf('DROP TABLE'));
    expect([...down().matchAll(/DROP TABLE public\.(\w+);/gu)].map((match) => match[1])).toEqual([...TABLES].reverse());
    expect(listIn(down(), 'sales_documents_origin_check')).toEqual(SALES_ORIGINS.filter((origin) => origin !== 'marketplace'));
  });
});
