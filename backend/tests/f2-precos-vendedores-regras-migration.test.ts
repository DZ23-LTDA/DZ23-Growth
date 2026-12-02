import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  COMMISSION_BASES,
  COMMISSION_RULE_SCOPES,
  PRICE_LIST_APPLIES_TO,
  PRICE_LIST_KINDS,
} from '../api/src/pricing/index.js';

/*
 * F2-C1: migração 20261202000600_f2_precos_vendedores_regras.sql (tabelas de preço, vendedores e
 * regras de comissão). Teste estático; o efeito no banco real (empresa B não lê nem grava linha da
 * A como dz23_app, CHECKs, FK composta, único parcial) fica em pricing.integration.test.ts, banco
 * descartável dz23_f2_c1.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202000600_f2_precos_vendedores_regras.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

const TABLES = ['price_lists', 'price_list_items', 'salespeople', 'commission_rules'] as const;
const SOFT_DELETE_TABLES = ['price_lists', 'salespeople', 'commission_rules'] as const;
const SCOPE = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

function table(nameOf: string): string {
  return block(sql, `CREATE TABLE public.${nameOf} (`, '\n);');
}

function listIn(source: string, constraint: string, column: string): string[] {
  const match = source.match(new RegExp(`CONSTRAINT ${constraint} CHECK \\(${column} IN \\(([^)]*)\\)\\)`, 'u'));
  expect(match, constraint).not.toBeNull();
  return match![1]!.split(',').map((value) => value.trim().replace(/'/gu, ''));
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_PRECOS_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|DELETE FROM/u);
  });

  it('colunas padrão nas 4 tabelas; deleted_at e legacy_source onde o plano manda; dinheiro em numeric(14,2)', () => {
    for (const nameOf of TABLES) {
      const body = table(nameOf);
      expect(body, nameOf).toMatch(/\n\s+id uuid DEFAULT pg_catalog\.gen_random_uuid\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+tenant_id text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+company_id text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+created_at timestamp with time zone DEFAULT pg_catalog\.now\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+updated_at timestamp with time zone DEFAULT pg_catalog\.now\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+created_by text,/u);
      expect(body, nameOf).toMatch(/\n\s+updated_by text,/u);
      expect(body, nameOf).toContain(`CONSTRAINT ${nameOf}_pkey PRIMARY KEY (id)`);
      expect(body, nameOf).toContain(`CONSTRAINT ${nameOf}_scope_check CHECK`);
      expect(body, nameOf).not.toMatch(/\b(real|double precision|float\d?|money)\b/u);
    }
    for (const nameOf of SOFT_DELETE_TABLES) {
      expect(table(nameOf), nameOf).toMatch(/\n\s+deleted_at timestamp with time zone,/u);
    }
    expect(table('salespeople')).toMatch(/\n\s+legacy_source text,/u);
    expect(table('commission_rules')).toMatch(/\n\s+legacy_source text,/u);
    expect(table('price_list_items')).toMatch(/\n\s+price numeric\(14,2\) NOT NULL,/u);
    expect(table('price_list_items')).toContain('CONSTRAINT price_list_items_price_check CHECK (price >= (0)::numeric)');
  });

  it('domínios iguais aos do TypeScript (tipo, aplicação, escopo e base)', () => {
    expect(listIn(table('price_lists'), 'price_lists_kind_check', 'kind')).toEqual([...PRICE_LIST_KINDS]);
    expect(listIn(table('price_lists'), 'price_lists_applies_to_check', 'applies_to')).toEqual([...PRICE_LIST_APPLIES_TO]);
    expect(listIn(table('commission_rules'), 'commission_rules_scope_kind_check', 'scope')).toEqual([...COMMISSION_RULE_SCOPES]);
    expect(listIn(table('commission_rules'), 'commission_rules_base_check', 'base')).toEqual([...COMMISSION_BASES]);
  });

  it('regras de forma no banco: ajuste só na percentual, validade em ordem, alvo do escopo, percentuais em pontos-base', () => {
    const lists = table('price_lists');
    expect(lists).toContain("CONSTRAINT price_lists_adjustment_check CHECK ((((kind = 'percentual'::text) AND (adjustment_bp IS NOT NULL) AND (adjustment_bp > '-10000'::integer) AND (adjustment_bp <= 100000)) OR ((kind = 'fixa'::text) AND (adjustment_bp IS NULL))))");
    expect(lists).toContain('CONSTRAINT price_lists_validity_check CHECK (((valid_from IS NULL) OR (valid_to IS NULL) OR (valid_to >= valid_from)))');
    expect(table('salespeople')).toContain('CONSTRAINT salespeople_default_commission_check CHECK (((default_commission_bp IS NULL) OR ((default_commission_bp >= 0) AND (default_commission_bp <= 10000))))');
    const rules = table('commission_rules');
    expect(rules).toContain('CONSTRAINT commission_rules_percent_check CHECK (((percent_bp >= 0) AND (percent_bp <= 10000)))');
    expect(rules).toContain("CONSTRAINT commission_rules_target_check CHECK ((((scope = 'geral'::text) AND (category_id IS NULL) AND (item_id IS NULL)) OR ((scope = 'categoria'::text) AND (category_id IS NOT NULL) AND (item_id IS NULL)) OR ((scope = 'item'::text) AND (item_id IS NOT NULL) AND (category_id IS NULL))))");
    expect(rules).toContain('CONSTRAINT commission_rules_validity_check CHECK (((valid_from IS NULL) OR (valid_to IS NULL) OR (valid_to >= valid_from)))');
  });

  it('filhos apontam para o pai por FK composta (tenant_id, company_id, id): nunca para outra empresa', () => {
    expect(table('price_lists')).toContain('CONSTRAINT price_lists_scope_id_key UNIQUE (tenant_id, company_id, id)');
    expect(table('salespeople')).toContain('CONSTRAINT salespeople_scope_id_key UNIQUE (tenant_id, company_id, id)');
    expect(table('price_list_items')).toContain('CONSTRAINT price_list_items_price_list_fkey FOREIGN KEY (tenant_id, company_id, price_list_id) REFERENCES public.price_lists(tenant_id, company_id, id) ON DELETE CASCADE');
    expect(table('commission_rules')).toContain('CONSTRAINT commission_rules_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id)');
    expect(table('price_list_items')).toContain('CONSTRAINT price_list_items_target_key UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, price_list_id, item_id, variant_id)');
  });

  it('únicos parciais (só ativos) e índices por (tenant_id, company_id, ...)', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX uq_price_lists_name ON public.price_lists USING btree (tenant_id, company_id, pg_catalog.lower(pg_catalog.btrim(name))) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE UNIQUE INDEX uq_salespeople_user ON public.salespeople USING btree (tenant_id, company_id, user_id) WHERE ((user_id IS NOT NULL) AND (deleted_at IS NULL));');
    expect(sql).toContain('CREATE INDEX idx_price_list_items_item ON public.price_list_items USING btree (tenant_id, company_id, item_id);');
    expect(sql).toContain('CREATE INDEX idx_salespeople_scope ON public.salespeople USING btree (tenant_id, company_id, active) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX idx_commission_rules_scope ON public.commission_rules USING btree (tenant_id, company_id, salesperson_id) WHERE (deleted_at IS NULL);');
  });

  it('RLS ligado e forçado; políticas _app_* pela empresa da transação e _migrator; DELETE só nos itens da lista', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`ALTER TABLE public.${nameOf} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${nameOf} FORCE ROW LEVEL SECURITY;`);
      const select = block(sql, `CREATE POLICY ${nameOf}_app_select ON public.${nameOf}`, ';');
      expect(select).toContain('FOR SELECT TO dz23_app');
      expect(select).toContain(`USING (${SCOPE})`);
      const insert = block(sql, `CREATE POLICY ${nameOf}_app_insert ON public.${nameOf}`, ';');
      expect(insert).toContain('FOR INSERT TO dz23_app');
      expect(insert).toContain(`WITH CHECK (${SCOPE})`);
      const update = block(sql, `CREATE POLICY ${nameOf}_app_update ON public.${nameOf}`, ';');
      expect(update).toContain('FOR UPDATE TO dz23_app');
      expect(update).toContain(`USING (${SCOPE})`);
      expect(update).toContain(`WITH CHECK (${SCOPE})`);
      expect(sql).toContain(`CREATE POLICY ${nameOf}_migrator ON public.${nameOf} TO dz23_migrator`);
    }
    const remove = block(sql, 'CREATE POLICY price_list_items_app_delete ON public.price_list_items', ';');
    expect(remove).toContain('FOR DELETE TO dz23_app');
    expect(remove).toContain(`USING (${SCOPE})`);
    for (const nameOf of SOFT_DELETE_TABLES) expect(sql).not.toContain(`${nameOf}_app_delete`);
    expect(sql.match(/CREATE POLICY /gu)).toHaveLength(17);
  });

  it('privilégio mínimo: REVOKE geral; app sem TRUNCATE; DELETE só nos itens; UPDATE só das colunas editáveis', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM PUBLIC;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.price_lists TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT, DELETE ON TABLE public.price_list_items TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.salespeople TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.commission_rules TO dz23_app;');
    const updates = sql.match(/^GRANT UPDATE \(([^)]*)\) ON TABLE public\.(\w+) TO dz23_app;$/gmu) ?? [];
    expect(updates).toHaveLength(4);
    for (const grant of updates) {
      const columns = grant.slice(grant.indexOf('(') + 1, grant.indexOf(')')).split(',').map((column) => column.trim());
      expect(columns).toContain('updated_at');
      expect(columns).toContain('updated_by');
      for (const fixed of ['id', 'tenant_id', 'company_id', 'created_at', 'created_by']) expect(columns, grant).not.toContain(fixed);
    }
    expect(sql).not.toMatch(/GRANT [^;]*(TRUNCATE|REFERENCES|TRIGGER)[^;]*public\.(price_lists|price_list_items|salespeople|commission_rules)/u);
    expect(sql.match(/^GRANT /gmu)).toHaveLength(8);
  });

  it('conferência final falha fechada (RLS forçado, políticas exatas, privilégios)', () => {
    const check = block(sql, 'DO $f2_precos_check$', '$f2_precos_check$;');
    expect(check).toContain('relforcerowsecurity');
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_PRECOS_RLS_MISSING:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_PRECOS_POLICY_MISSING:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_PRECOS_PRIVILEGE:%:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_PRECOS_APP_ACCESS_MISSING:%'");
    expect(check).toContain("'TRUNCATE,REFERENCES,TRIGGER'");
    for (const nameOf of TABLES) expect(check).toContain(`'${nameOf}'`);
  });

  it('down/: só desfaz sem dados e apaga na ordem dos filhos para o pai', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_PRICING_NOT_EMPTY:%'");
    const order = ['DROP TABLE public.commission_rules;', 'DROP TABLE public.salespeople;', 'DROP TABLE public.price_list_items;', 'DROP TABLE public.price_lists;'];
    let last = down.indexOf('DZ23_PRICING_NOT_EMPTY');
    for (const statement of order) {
      const at = down.indexOf(statement);
      expect(at, statement).toBeGreaterThan(last);
      last = at;
    }
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
