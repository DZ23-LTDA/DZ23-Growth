import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  COMMISSION_ENTRY_KINDS,
  COMMISSION_ENTRY_STATUSES,
  COMMISSION_PAYOUT_STATUSES,
} from '../api/src/commissions/index.js';
import { COMMISSION_BASES } from '../api/src/pricing/index.js';

/*
 * F2-C6: migração 20261202001200_f2_comissoes.sql (comissões da venda e pagamentos). Teste
 * estático; o efeito no banco real (empresa B não lê nem grava linha da A como dz23_app, único por
 * linha da venda, CHECKs de sinal e de pago) fica em commissions.integration.test.ts, banco
 * descartável dz23_f2_c6.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202001200_f2_comissoes.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

const TABLES = ['commission_entries', 'commission_payouts', 'commission_payout_lines'] as const;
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
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_COMISSOES_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|DELETE FROM/u);
  });

  it('colunas padrão; dinheiro em numeric(14,2), nunca float; percentual em pontos-base', () => {
    for (const nameOf of TABLES) {
      const body = table(nameOf);
      expect(body, nameOf).toMatch(/\n\s+id uuid DEFAULT pg_catalog\.gen_random_uuid\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+tenant_id text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+company_id text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+created_at timestamp with time zone DEFAULT pg_catalog\.now\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+created_by text,/u);
      expect(body, nameOf).toContain(`CONSTRAINT ${nameOf}_pkey PRIMARY KEY (id)`);
      expect(body, nameOf).toContain(`CONSTRAINT ${nameOf}_scope_check CHECK`);
      expect(body, nameOf).not.toMatch(/\b(real|double precision|float\d?|money)\b/u);
    }
    const entries = table('commission_entries');
    for (const column of ['base numeric(14,2) NOT NULL', 'amount numeric(14,2) NOT NULL', 'paid numeric(14,2) DEFAULT 0 NOT NULL', 'percent_bp integer NOT NULL']) {
      expect(entries).toContain(column);
    }
    expect(table('commission_payouts')).toContain('total numeric(14,2) NOT NULL');
    expect(table('commission_payout_lines')).toContain('amount numeric(14,2) NOT NULL');
  });

  it('domínios iguais aos do TypeScript (tipo, estado e base da entrada; estado do pagamento)', () => {
    const entries = table('commission_entries');
    expect(listIn(entries, 'commission_entries_kind_check', 'kind')).toEqual([...COMMISSION_ENTRY_KINDS]);
    expect(listIn(entries, 'commission_entries_status_check', 'status')).toEqual([...COMMISSION_ENTRY_STATUSES]);
    expect(listIn(entries, 'commission_entries_base_mode_check', 'base_mode')).toEqual([...COMMISSION_BASES]);
    expect(listIn(table('commission_payouts'), 'commission_payouts_status_check', 'status')).toEqual([...COMMISSION_PAYOUT_STATUSES]);
  });

  it('uma comissão (e um estorno) por linha da venda; um pagamento por chave de idempotência', () => {
    expect(table('commission_entries')).toContain('CONSTRAINT commission_entries_sale_item_kind_key UNIQUE (tenant_id, company_id, sale_item_id, kind)');
    expect(table('commission_payouts')).toContain('CONSTRAINT commission_payouts_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key)');
    expect(table('commission_payout_lines')).toContain('CONSTRAINT commission_payout_lines_entry_key UNIQUE (tenant_id, company_id, payout_id, entry_id)');
  });

  it('sinal e pago no banco: comissão ≥ 0 com pago entre 0 e o valor; estorno < 0 aponta a comissão estornada', () => {
    const entries = table('commission_entries');
    expect(entries).toContain("CONSTRAINT commission_entries_sign_check CHECK ((((kind = 'comissao'::text) AND (amount >= (0)::numeric) AND (base >= (0)::numeric) AND (paid >= (0)::numeric) AND (paid <= amount) AND (reversed_entry_id IS NULL)) OR ((kind = 'estorno'::text) AND (amount < (0)::numeric) AND (paid <= (0)::numeric) AND (paid >= amount) AND (reversed_entry_id IS NOT NULL) AND (status <> 'estornada'::text))))");
    expect(entries).toContain('CONSTRAINT commission_entries_percent_check CHECK (((percent_bp >= 0) AND (percent_bp <= 10000)))');
    expect(table('commission_payouts')).toContain('CONSTRAINT commission_payouts_amounts_check CHECK (((total > (0)::numeric) AND (period_to >= period_from)))');
    expect(table('commission_payout_lines')).toContain('CONSTRAINT commission_payout_lines_amount_check CHECK ((amount <> (0)::numeric))');
  });

  it('FK composta (tenant_id, company_id, id): venda, vendedor, estorno, pagamento e entrada nunca de outra empresa', () => {
    const entries = table('commission_entries');
    expect(entries).toContain('CONSTRAINT commission_entries_scope_id_key UNIQUE (tenant_id, company_id, id)');
    expect(entries).toContain('CONSTRAINT commission_entries_sale_fkey FOREIGN KEY (tenant_id, company_id, sale_id) REFERENCES public.sales_documents(tenant_id, company_id, id)');
    expect(entries).toContain('CONSTRAINT commission_entries_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id)');
    expect(entries).toContain('CONSTRAINT commission_entries_reversed_fkey FOREIGN KEY (tenant_id, company_id, reversed_entry_id) REFERENCES public.commission_entries(tenant_id, company_id, id)');
    const payouts = table('commission_payouts');
    expect(payouts).toContain('CONSTRAINT commission_payouts_scope_id_key UNIQUE (tenant_id, company_id, id)');
    expect(payouts).toContain('CONSTRAINT commission_payouts_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id)');
    const lines = table('commission_payout_lines');
    expect(lines).toContain('CONSTRAINT commission_payout_lines_payout_fkey FOREIGN KEY (tenant_id, company_id, payout_id) REFERENCES public.commission_payouts(tenant_id, company_id, id)');
    expect(lines).toContain('CONSTRAINT commission_payout_lines_entry_fkey FOREIGN KEY (tenant_id, company_id, entry_id) REFERENCES public.commission_entries(tenant_id, company_id, id)');
  });

  it('índices por (tenant_id, company_id, ...) para lista, resumo e pagamento', () => {
    expect(sql).toContain('CREATE INDEX idx_commission_entries_sale ON public.commission_entries USING btree (tenant_id, company_id, sale_id);');
    expect(sql).toContain('CREATE INDEX idx_commission_entries_salesperson ON public.commission_entries USING btree (tenant_id, company_id, salesperson_id, sale_issue_date);');
    expect(sql).toContain('CREATE INDEX idx_commission_entries_owner ON public.commission_entries USING btree (tenant_id, company_id, owner_id, sale_issue_date);');
    expect(sql).toContain('CREATE INDEX idx_commission_payouts_salesperson ON public.commission_payouts USING btree (tenant_id, company_id, salesperson_id, created_at);');
    expect(sql).toContain('CREATE INDEX idx_commission_payout_lines_entry ON public.commission_payout_lines USING btree (tenant_id, company_id, entry_id);');
  });

  it('RLS ligado e forçado; políticas _app_* pela empresa da transação e _migrator; app nunca apaga', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`ALTER TABLE public.${nameOf} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${nameOf} FORCE ROW LEVEL SECURITY;`);
      const select = block(sql, `CREATE POLICY ${nameOf}_app_select ON public.${nameOf}`, ';');
      expect(select).toContain('FOR SELECT TO dz23_app');
      expect(select).toContain(`USING (${SCOPE})`);
      const insert = block(sql, `CREATE POLICY ${nameOf}_app_insert ON public.${nameOf}`, ';');
      expect(insert).toContain(`WITH CHECK (${SCOPE})`);
      expect(sql).toContain(`CREATE POLICY ${nameOf}_migrator ON public.${nameOf} TO dz23_migrator`);
      expect(sql).not.toContain(`${nameOf}_app_delete`);
    }
    for (const nameOf of ['commission_entries', 'commission_payouts']) {
      const update = block(sql, `CREATE POLICY ${nameOf}_app_update ON public.${nameOf}`, ';');
      expect(update).toContain(`USING (${SCOPE})`);
      expect(update).toContain(`WITH CHECK (${SCOPE})`);
    }
    expect(sql).not.toContain('commission_payout_lines_app_update');
    expect(sql.match(/CREATE POLICY /gu)).toHaveLength(11);
  });

  it('privilégio mínimo: REVOKE geral; app lê e insere; UPDATE só de estado/pago; linhas do pagamento só-inserção', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM PUBLIC;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(sql).toContain(`GRANT SELECT, INSERT ON TABLE public.${nameOf} TO dz23_app;`);
    }
    expect(sql).toContain('GRANT UPDATE (status, paid, updated_at, updated_by) ON TABLE public.commission_entries TO dz23_app;');
    expect(sql).toContain('GRANT UPDATE (status, updated_at, updated_by) ON TABLE public.commission_payouts TO dz23_app;');
    expect(sql.match(/^GRANT UPDATE /gmu)).toHaveLength(2);
    expect(sql).not.toMatch(/GRANT [^;]*(DELETE|TRUNCATE)[^;]*TO dz23_app/u);
  });

  it('conferência final falha fechada (RLS, políticas e privilégio)', () => {
    const check = block(sql, 'DO $f2_comissoes_check$', '$f2_comissoes_check$;');
    expect(check).toContain('DZ23_F2_COMISSOES_RLS_MISSING');
    expect(check).toContain('DZ23_F2_COMISSOES_POLICY_MISSING');
    expect(check).toContain('DZ23_F2_COMISSOES_PRIVILEGE');
    expect(check).toContain('DZ23_F2_COMISSOES_APP_ACCESS_MISSING');
  });

  it('down: só desfaz vazio, dos filhos para o pai, como migrador', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_COMMISSIONS_NOT_EMPTY:%'");
    const order = ['DROP TABLE public.commission_payout_lines;', 'DROP TABLE public.commission_payouts;', 'DROP TABLE public.commission_entries;'].map((statement) => down.indexOf(statement));
    expect(order.every((position) => position > -1)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });
});
