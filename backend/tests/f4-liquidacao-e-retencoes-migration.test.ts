import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { NO_CASH_SETTLEMENT_SOURCES, SETTLEMENT_SOURCES } from '../api/src/finance/ledger/ledger.types.js';
import { FINANCE_SYSTEM_CATEGORIES, FINANCE_SYSTEM_CATEGORY_ACTOR, FINANCE_SYSTEM_CATEGORY_ID_INFO, FINANCE_SYSTEM_CATEGORY_POSITION } from '../api/src/finance/setup/index.js';
import { FISCAL_FINANCE_CONTRACT_VERSION, SETTLEMENT_REASONS, SETTLEMENT_STATES, SPLIT_PAYMENT_STATUSES, WITHHOLDING_KINDS } from '../api/src/fiscal/settlement/index.js';
import { FINANCE_ORIGINS, FISCAL_FINANCE_ORIGINS, PURCHASE_FINANCE_ORIGINS } from '../shared/src/finance.js';

// F5-C4: a 20261213000800 acrescentou 'compra' DEPOIS das do fiscal (f5-compra-a-pagar-migration.test.ts confere a lista inteira lá);
// aqui, a lista da 001370 (sem as origens de compras).
const ORIGINS_AT_001370 = FINANCE_ORIGINS.filter((origin) => !(PURCHASE_FINANCE_ORIGINS as readonly string[]).includes(origin));

/*
 * F4-H4: a migração 20261210001370 e o down (texto). O comportamento no Postgres está em
 * f4-liquidacao-e-retencoes.integration.test.ts (banco descartável).
 */
const dir = join(__dirname, '..', 'api', 'src', 'database', 'migration', 'scripts');
const up = readFileSync(join(dir, '20261210001370_f4_liquidacao_e_retencoes.sql'), 'utf8');
const down = readFileSync(join(dir, 'down', '20261210001370_f4_liquidacao_e_retencoes.sql'), 'utf8');
const withoutComments = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const list = (values: readonly string[]) => `ARRAY[${values.map((value) => `'${value}'::text`).join(', ')}]`;
const block = (sql: string, start: string, end: string) => {
  const from = sql.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  return sql.slice(from, sql.indexOf(end, from) + end.length);
};

describe('F4-H4: migração 20261210001370 (liquidação e retenções)', () => {
  const sql = withoutComments(up);

  it('bloco padrão: papel do migrador, lock_timeout curto, search_path vazio e dependências', () => {
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_MIGRATION_ROLE:%'");
    expect(sql).toContain("'public.fiscal_document_origins', 'public.accounting_event_cursors'");
  });

  it('origens do título = FINANCE_ORIGINS (as do fiscal no fim) e um crédito por nota de devolução', () => {
    expect(ORIGINS_AT_001370.slice(-2)).toEqual([...FISCAL_FINANCE_ORIGINS]);
    expect(sql).toContain(`ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (${list(ORIGINS_AT_001370)}))`);
    expect(sql).toContain("CREATE UNIQUE INDEX fin_documents_fiscal_credit_key ON public.fin_documents USING btree (tenant_id, company_id, origin_ref) WHERE (origin = 'nota_fiscal'::text);");
    expect(sql).toMatch(/fin_documents_fiscal_ref_check CHECK \(\(origin <> ALL \(ARRAY\['nota_fiscal'::text, 'nota_recebida'::text\]\)\)/u);
  });

  it('fontes da baixa = SETTLEMENT_SOURCES; conta nula só nas baixas sem caixa, sem encargos', () => {
    expect(NO_CASH_SETTLEMENT_SOURCES).toEqual(['retencao', 'devolucao']);
    expect(sql).toContain(`ADD CONSTRAINT fin_settlements_source_check CHECK (source = ANY (${list(SETTLEMENT_SOURCES)}))`);
    expect(sql).toContain('ALTER TABLE public.fin_settlements ALTER COLUMN bank_account_id DROP NOT NULL;');
    expect(sql).toContain(`ADD CONSTRAINT fin_settlements_cash_account_check CHECK ((source = ANY (${list(NO_CASH_SETTLEMENT_SOURCES)})) = (bank_account_id IS NULL))`);
    expect(sql).toContain('ADD CONSTRAINT fin_settlements_no_cash_amounts_check CHECK ((bank_account_id IS NOT NULL) OR (fine_cents = 0 AND interest_cents = 0 AND discount_cents = 0))');
    const apply = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.fin_settlement_apply()', '$apply$;');
    expect(apply).toContain('v_original.bank_account_id IS DISTINCT FROM NEW.bank_account_id OR v_original.source <> NEW.source');
    expect(apply).toContain('LANGUAGE plpgsql SECURITY DEFINER');
    expect(sql).toContain('ALTER FUNCTION dz23_private.fin_settlement_apply() OWNER TO dz23_migrator;');
  });

  it('categoria de sistema: as mesmas chaves, nomes, id (HKDF) e posição do TypeScript; só para a empresa da transação', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.f4_finance_system_category(', '$category$;');
    for (const entry of Object.values(FINANCE_SYSTEM_CATEGORIES)) expect(fn).toContain(`WHEN '${entry.key}' THEN '${entry.name}'`);
    expect(fn).toContain(`dz23_private.deterministic_uuid('${FINANCE_SYSTEM_CATEGORY_ID_INFO}', ARRAY[p_tenant_id, p_company_id, p_key])`);
    expect(fn).toContain(`'despesa', 'deducoes', p_key, ${FINANCE_SYSTEM_CATEGORY_POSITION}, '${FINANCE_SYSTEM_CATEGORY_ACTOR}'`);
    expect(fn).toContain("p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)");
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f4_finance_system_category(text, text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f4_finance_system_category(text, text, text) TO dz23_app;');
  });

  it('vínculo: colunas do contrato, CHECKs (líquido, diferença, estado/motivo, split reservado, versão), RLS forçada e sem DELETE', () => {
    const table = block(sql, 'CREATE TABLE public.fiscal_settlement_links (', '\n);');
    for (const kind of WITHHOLDING_KINDS) expect(table).toContain(`withheld_${kind}_cents bigint DEFAULT 0 NOT NULL`);
    expect(table).toContain('CONSTRAINT fiscal_settlement_links_difference_check CHECK (difference_cents = expected_net_cents - settled_cents)');
    expect(table).toContain(`state = ANY (${list(SETTLEMENT_STATES)})`);
    expect(table.replace(/\s+/gu, ' ')).toContain(`reason = ANY (${list(SETTLEMENT_REASONS)})`);
    expect(table).toContain(`split_status = ANY (${list(SPLIT_PAYMENT_STATUSES)})`);
    expect(table).toContain('CHECK ((segregated_ibs_cents IS NULL) AND (segregated_cbs_cents IS NULL) AND (split_reference IS NULL))');
    expect(table).toContain(`CHECK (contract_version = '${FISCAL_FINANCE_CONTRACT_VERSION}'::text)`);
    expect(table).toContain('UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, fiscal_document_id, fin_document_id)');
    expect(table).toContain('FOREIGN KEY (tenant_key, company_key, fin_document_id) REFERENCES public.fin_documents (tenant_id, company_id, id)');
    expect(sql).toContain('ALTER TABLE public.fiscal_settlement_links FORCE ROW LEVEL SECURITY;');
    expect(sql).toMatch(/CREATE POLICY fiscal_settlement_links_app_(select|insert|update)/u);
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_settlement_links TO dz23_app;');
    expect(sql).not.toMatch(/GRANT[^;]*DELETE[^;]*fiscal_settlement_links/u);
    expect(sql).toContain('DZ23_F4_LIQUIDACAO_RETENCOES_SECURITY_DEFINER_OWNER');
  });

  it('down: recusa com dado e devolve as listas, o NOT NULL e o corpo antigo da função', () => {
    const text = withoutComments(down);
    expect(text).toContain("RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_DOWN_HAS_ROWS:%'");
    expect(text).toContain('FROM public.fin_settlements WHERE source IN (\'retencao\', \'devolucao\') OR bank_account_id IS NULL');
    expect(text).toContain('ALTER TABLE public.fin_settlements ALTER COLUMN bank_account_id SET NOT NULL;');
    expect(text).toContain(`CHECK (source = ANY (${list(SETTLEMENT_SOURCES.filter((source) => !(NO_CASH_SETTLEMENT_SOURCES as readonly string[]).includes(source)))}))`);
    expect(text).toContain(`CHECK (origin = ANY (${list(ORIGINS_AT_001370.filter((origin) => !(FISCAL_FINANCE_ORIGINS as readonly string[]).includes(origin)))}))`);
    expect(text).toContain('v_original.bank_account_id <> NEW.bank_account_id OR v_original.method <> NEW.method');
    expect(text).toContain('DROP TABLE public.fiscal_settlement_links;');
    expect(text).toContain('DROP FUNCTION dz23_private.f4_finance_system_category(text, text, text);');
  });
});

describe('F4-F3: migração 20261210001371 (recebida a pagar)', () => {
  const sql = withoutComments(readFileSync(join(dir, '20261210001371_f4_recebida_a_pagar.sql'), 'utf8'));
  const text = withoutComments(readFileSync(join(dir, 'down', '20261210001371_f4_recebida_a_pagar.sql'), 'utf8'));

  it('uma conta a pagar por nota recebida (índice único parcial); só índice, sem tabela, função nem privilégio', () => {
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_RECEBIDA_A_PAGAR_MIGRATION_ROLE:%'");
    expect(sql).toContain("CREATE UNIQUE INDEX fin_documents_received_payable_key ON public.fin_documents USING btree (tenant_id, company_id, origin_ref) WHERE (origin = 'nota_recebida'::text);");
    expect(sql).not.toMatch(/CREATE (OR REPLACE )?FUNCTION|CREATE TABLE|CREATE TRIGGER|GRANT |REVOKE /u);
  });

  it('down: recusa com conta lançada e tira o índice', () => {
    expect(text).toContain("RAISE EXCEPTION 'DZ23_F4_RECEBIDA_A_PAGAR_DOWN_HAS_ROWS:%'");
    expect(text).toContain('DROP INDEX public.fin_documents_received_payable_key;');
  });
});
