import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  ADJUSTMENT_INDEXES,
  ADJUSTMENT_MODES,
  CONTRACT_ADJUSTMENT_STATUSES,
  CONTRACT_BILLING_STATUSES,
  CONTRACT_DISCOUNT_TYPES,
  CONTRACT_END_MODES,
  CONTRACT_PAYMENT_METHODS,
  CONTRACT_STATUSES,
} from '../api/src/recurring-contracts/index.js';
import { BILLING_FREQUENCIES } from '../shared/src/recurrence.js';

/*
 * F2-D1: migração 20261202000800_f2_contratos_recorrentes.sql (contrato recorrente, itens,
 * cobranças por competência e reajustes). Teste estático; o efeito no banco real (empresa B não lê
 * nem grava linha da A como dz23_app, competência repetida recusada, CHECKs, FKs compostas,
 * search_text) fica em recurring-contracts.integration.test.ts, banco descartável dz23_f2_d1.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202000800_f2_contratos_recorrentes.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

const TABLES = ['sales_contracts', 'sales_contract_items', 'sales_contract_billings', 'sales_contract_adjustments'] as const;
const CHILDREN = ['sales_contract_items', 'sales_contract_billings', 'sales_contract_adjustments'] as const;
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
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_MIGRATION_ROLE:%'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_DEPENDENCY_MISSING:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|DELETE FROM|ALTER TABLE public\.(parties|catalog_items|salespeople)/u);
  });

  it('colunas padrão nas 4 tabelas; contrato com deleted_at, search_text e legacy_source; dinheiro em numeric(14,2)', () => {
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
      expect(body, nameOf).not.toMatch(/\b(real|double precision|float\d?|money|bigint)\b/u);
      expect(body, nameOf).not.toMatch(/_cents\b/u);
    }
    const contracts = table('sales_contracts');
    expect(contracts).toMatch(/\n\s+deleted_at timestamp with time zone,/u);
    expect(contracts).toMatch(/\n\s+search_text text,/u);
    expect(contracts).toMatch(/\n\s+legacy_source text,/u);
    expect(contracts).toMatch(/\n\s+party_id uuid NOT NULL,/u);
    expect(contracts).toMatch(/\n\s+discount_amount numeric\(14,2\) DEFAULT 0,/u);
    expect(contracts).toMatch(/\n\s+terms jsonb,/u);
    const items = table('sales_contract_items');
    expect(items).toMatch(/\n\s+item_id uuid NOT NULL,/u);
    expect(items).toMatch(/\n\s+quantity numeric\(14,4\) NOT NULL,/u);
    expect(items).toMatch(/\n\s+unit_price numeric\(14,2\) NOT NULL,/u);
    const billings = table('sales_contract_billings');
    expect(billings).toMatch(/\n\s+competence text NOT NULL,/u);
    expect(billings).toMatch(/\n\s+amount numeric\(14,2\) NOT NULL,/u);
    expect(billings).toMatch(/\n\s+sales_document_id uuid,/u);
    const adjustments = table('sales_contract_adjustments');
    expect(adjustments).toMatch(/\n\s+accumulated_percent numeric\(9,6\),/u);
    expect(adjustments).toMatch(/\n\s+before_amount numeric\(14,2\) NOT NULL,/u);
    expect(adjustments).toMatch(/\n\s+after_amount numeric\(14,2\),/u);
    expect(adjustments).toMatch(/\n\s+notified_at timestamp with time zone,/u);
    expect(adjustments).toMatch(/\n\s+decided_by text,/u);
  });

  it('domínios iguais aos do TypeScript', () => {
    const contracts = table('sales_contracts');
    expect(listIn(contracts, 'sales_contracts_status_check', 'status')).toEqual([...CONTRACT_STATUSES]);
    expect(listIn(contracts, 'sales_contracts_frequency_check', 'billing_frequency')).toEqual([...BILLING_FREQUENCIES]);
    expect(listIn(contracts, 'sales_contracts_end_mode_check', 'end_mode')).toEqual([...CONTRACT_END_MODES]);
    // F3-E6: 'pix_automatico' entrou depois, pela migração 20261203001300 (conferida em f3-pix-automatico-migration.test.ts).
    expect(listIn(contracts, 'sales_contracts_payment_method_check', 'payment_method')).toEqual(CONTRACT_PAYMENT_METHODS.filter((method) => method !== 'pix_automatico'));
    expect(listIn(contracts, 'sales_contracts_discount_type_check', 'discount_type')).toEqual([...CONTRACT_DISCOUNT_TYPES]);
    expect(listIn(contracts, 'sales_contracts_adjustment_mode_check', 'adjustment_mode')).toEqual([...ADJUSTMENT_MODES]);
    expect(listIn(contracts, 'sales_contracts_adjustment_index_check', 'adjustment_index')).toEqual([...ADJUSTMENT_INDEXES]);
    expect(listIn(table('sales_contract_billings'), 'sales_contract_billings_status_check', 'status')).toEqual([...CONTRACT_BILLING_STATUSES]);
    const adjustments = table('sales_contract_adjustments');
    expect(listIn(adjustments, 'sales_contract_adjustments_status_check', 'status')).toEqual([...CONTRACT_ADJUSTMENT_STATUSES]);
    expect(listIn(adjustments, 'sales_contract_adjustments_mode_check', 'mode')).toEqual([...ADJUSTMENT_MODES]);
    expect(listIn(adjustments, 'sales_contract_adjustments_index_check', 'index_code')).toEqual([...ADJUSTMENT_INDEXES]);
  });

  it('regras de forma no banco: fim coerente, reajuste coerente, desconto coerente, uma parcela por cobrança', () => {
    const contracts = table('sales_contracts');
    for (const constraint of [
      'sales_contracts_number_check', 'sales_contracts_end_check', 'sales_contracts_adjustment_check',
      'sales_contracts_discount_check', 'sales_contracts_billing_day_check', 'sales_contracts_active_day_check',
      'sales_contracts_generate_days_check', 'sales_contracts_installments_check', 'sales_contracts_billings_generated_check',
      'sales_contracts_terms_check',
    ]) {
      expect(contracts, constraint).toContain(`CONSTRAINT ${constraint} CHECK`);
    }
    expect(contracts).toContain('CONSTRAINT sales_contracts_installments_check CHECK ((installments_per_billing = 1))');
    expect(contracts).toContain("(end_mode = 'ate_data'::text) AND (end_date IS NOT NULL) AND (end_count IS NULL) AND (end_date >= start_date)");
    expect(table('sales_contract_items')).toContain('CONSTRAINT sales_contract_items_quantity_check CHECK ((quantity > (0)::numeric))');
    expect(table('sales_contract_billings')).toContain("CONSTRAINT sales_contract_billings_competence_check CHECK ((competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'::text))");
    expect(table('sales_contract_adjustments')).toContain("CONSTRAINT sales_contract_adjustments_competence_check CHECK ((competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'::text))");
  });

  it('competência única por contrato (cobrança e reajuste) e número único por empresa', () => {
    expect(table('sales_contract_billings')).toContain('CONSTRAINT sales_contract_billings_competence_key UNIQUE (tenant_id, company_id, contract_id, competence)');
    expect(table('sales_contract_adjustments')).toContain('CONSTRAINT sales_contract_adjustments_competence_key UNIQUE (tenant_id, company_id, contract_id, competence)');
    expect(table('sales_contracts')).toContain('CONSTRAINT sales_contracts_number_key UNIQUE (tenant_id, company_id, number)');
    expect(table('sales_contract_items')).toContain('CONSTRAINT sales_contract_items_line_key UNIQUE (tenant_id, company_id, contract_id, line_number)');
  });

  it('FKs compostas (tenant_id, company_id, id): pessoa, vendedor, item, variação e contrato da mesma empresa; venda sem FK (D4)', () => {
    const contracts = table('sales_contracts');
    expect(contracts).toContain('CONSTRAINT sales_contracts_scope_id_key UNIQUE (tenant_id, company_id, id)');
    expect(contracts).toContain('CONSTRAINT sales_contracts_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(contracts).toContain('CONSTRAINT sales_contracts_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id)');
    const items = table('sales_contract_items');
    expect(items).toContain('CONSTRAINT sales_contract_items_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts(tenant_id, company_id, id) ON DELETE CASCADE');
    expect(items).toContain('CONSTRAINT sales_contract_items_item_fkey FOREIGN KEY (tenant_id, company_id, item_id) REFERENCES public.catalog_items(tenant_id, company_id, id)');
    expect(items).toContain('CONSTRAINT sales_contract_items_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, item_id, id)');
    for (const child of ['sales_contract_billings', 'sales_contract_adjustments']) {
      expect(table(child)).toContain(`CONSTRAINT ${child}_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts(tenant_id, company_id, id)`);
    }
    expect(table('sales_contract_billings')).not.toContain('REFERENCES public.sales_documents');
  });

  it('índices por (tenant_id, company_id, ...) e busca em gin trigram', () => {
    expect(sql).toContain('CREATE INDEX idx_sales_contracts_party ON public.sales_contracts USING btree (tenant_id, company_id, party_id) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX idx_sales_contracts_due ON public.sales_contracts USING btree (tenant_id, company_id, status, next_billing_date) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX idx_sales_contracts_search_text ON public.sales_contracts USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX idx_sales_contract_items_item ON public.sales_contract_items USING btree (tenant_id, company_id, item_id);');
    expect(sql).toContain('CREATE INDEX idx_sales_contract_billings_document ON public.sales_contract_billings USING btree (tenant_id, company_id, sales_document_id) WHERE (sales_document_id IS NOT NULL);');
  });

  it('search_text sempre calculado pelo banco com search_normalize (número, pessoa e observações)', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.set_sales_contract_search_text()', '$search$;');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain('dz23_private.search_normalize(');
    expect(fn).toContain('FROM public.parties');
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.set_sales_contract_search_text() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_sales_contracts_search_text BEFORE INSERT OR UPDATE ON public.sales_contracts FOR EACH ROW EXECUTE FUNCTION dz23_private.set_sales_contract_search_text();');
  });

  it('RLS ligado e forçado; políticas _app_* pela empresa da transação e _migrator; DELETE só nos itens', () => {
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
    const remove = block(sql, 'CREATE POLICY sales_contract_items_app_delete ON public.sales_contract_items', ';');
    expect(remove).toContain('FOR DELETE TO dz23_app');
    expect(remove).toContain(`USING (${SCOPE})`);
    for (const nameOf of ['sales_contracts', 'sales_contract_billings', 'sales_contract_adjustments']) expect(sql).not.toContain(`${nameOf}_app_delete`);
    expect(sql.match(/CREATE POLICY /gu)).toHaveLength(17);
  });

  it('privilégio mínimo: REVOKE geral; app sem TRUNCATE; DELETE só nos itens; UPDATE só das colunas editáveis', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM PUBLIC;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.sales_contracts TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT, DELETE ON TABLE public.sales_contract_items TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.sales_contract_billings TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.sales_contract_adjustments TO dz23_app;');
    const updates = sql.match(/^GRANT UPDATE \(([^)]*)\) ON TABLE public\.(\w+) TO dz23_app;$/gmu) ?? [];
    expect(updates).toHaveLength(4);
    for (const grant of updates) {
      const columns = grant.slice(grant.indexOf('(') + 1, grant.indexOf(')')).split(',').map((column) => column.trim());
      expect(columns).toContain('updated_at');
      expect(columns).toContain('updated_by');
      for (const fixed of ['id', 'tenant_id', 'company_id', 'created_at', 'created_by', 'contract_id', 'number', 'competence', 'search_text']) {
        expect(columns, grant).not.toContain(fixed);
      }
    }
    expect(sql).not.toMatch(/GRANT [^;]*(TRUNCATE|REFERENCES|TRIGGER)[^;]*public\.sales_contract/u);
    expect(sql.match(/^GRANT /gmu)).toHaveLength(8);
  });

  it('conferência final falha fechada (RLS forçado, políticas exatas, privilégios, gatilho e função)', () => {
    const check = block(sql, 'DO $f2_contratos_check$', '$f2_contratos_check$;');
    expect(check).toContain('relforcerowsecurity');
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_RLS_MISSING:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_POLICY_MISSING:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_PRIVILEGE:%:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_APP_ACCESS_MISSING:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_TRIGGER_MISSING'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_FUNCTION_PUBLIC'");
    expect(check).toContain("'TRUNCATE,REFERENCES,TRIGGER'");
    for (const nameOf of TABLES) expect(check).toContain(`'${nameOf}'`);
  });

  it('down/: só desfaz sem dados e apaga dos filhos para o pai, depois a função', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_CONTRACTS_NOT_EMPTY:%'");
    const order = [
      ...CHILDREN.map((child) => `DROP TABLE public.${child};`),
      'DROP TABLE public.sales_contracts;',
      'DROP FUNCTION dz23_private.set_sales_contract_search_text();',
    ];
    let last = down.indexOf('DZ23_CONTRACTS_NOT_EMPTY');
    for (const statement of order) {
      const at = down.indexOf(statement);
      expect(at, statement).toBeGreaterThan(last);
      last = at;
    }
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
