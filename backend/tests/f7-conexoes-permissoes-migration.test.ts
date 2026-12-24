import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { COMPANY_DAY_CENTS, DEFAULT_LIMITS } from '../api/src/connection-permissions/index.js';

/** F7-K2: texto da migração 20270101001200 e da reversão. O comportamento no banco está em `f7-conexoes-permissoes.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001200_f7_conexoes_permissoes.sql');
const down = read('down/20270101001200_f7_conexoes_permissoes.sql');
const TABLES = ['connection_company_settings', 'connection_permissions', 'connection_daily_usage'];

describe('F7-K2: migração das permissões da conexão', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_CONEXOES_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it.each(TABLES)('%s: isolamento forçado, sem apagar e sem trocar a empresa', (table) => {
    expect(up).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
    expect(up).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
    expect(up).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
    expect(up).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    const update = new RegExp(`GRANT UPDATE \\(([^)]+)\\)\\s+ON TABLE public\\.${table} TO dz23_app;`, 'u').exec(up)?.[1]?.split(/,\s*/u) ?? [];
    expect(update.length).toBeGreaterThan(0);
    for (const column of ['id', 'tenant_id', 'company_id', 'amount_cents', 'business_date', 'connection_id', 'created_at']) expect(update).not.toContain(column);
    expect(up).not.toMatch(/GRANT[^;]*\bDELETE\b/u);
  });

  it('os padrões do banco são os mesmos do código, e a IA nasce desligada na empresa', () => {
    const defaultOf = (column: string) => Number(new RegExp(`\\b${column} (?:bigint|integer) DEFAULT (\\d+)`, 'u').exec(up)?.[1]);
    expect({
      perActionCents: defaultOf('per_action_cents'), perDayCents: defaultOf('per_day_cents'), invoicesPerDay: defaultOf('invoices_per_day'), messagesPerDay: defaultOf('messages_per_day'),
      deletionsPerDay: defaultOf('deletions_per_day'), bulkItems: defaultOf('bulk_items'),
    }).toEqual(DEFAULT_LIMITS);
    expect(defaultOf('day_cents')).toBe(COMPANY_DAY_CENTS);
    expect(up).toContain('mcp_enabled boolean DEFAULT false NOT NULL');
  });

  it('a conexão aponta para a autorização ou a chave da mesma empresa, e nenhuma conexão antiga ganha linha', () => {
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, grant_id) REFERENCES public.oauth_grants(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, api_key_id) REFERENCES public.developer_api_keys(tenant_id, company_id, id)');
    expect(up).not.toMatch(/INSERT INTO/u);
  });

  it('no fim, falha fechado; o down recusa fora de transação e com dado, antes de apagar', () => {
    const check = up.slice(up.indexOf('DO $f7k2_check$'));
    for (const code of ['RLS_MISSING', 'PRIVILEGE', 'TRIGGER_MISSING']) expect(check).toContain(`DZ23_F7_CONEXOES_${code}`);
    for (const guard of ['DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS']) {
      expect(down.indexOf(guard)).toBeGreaterThan(0);
      expect(down.indexOf(guard)).toBeLessThan(down.indexOf('DROP TABLE'));
    }
  });
});
