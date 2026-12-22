import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FINANCE_ORIGINS, FINANCE_PAYMENT_METHODS, FISCAL_FINANCE_ORIGINS, INSTALLMENT_STATUSES, ORIGIN_KEY_ORIGINS, PURCHASE_FINANCE_ORIGINS } from '../shared/src/finance.js';
import { NO_CASH_SETTLEMENT_SOURCES, SETTLEMENT_SOURCES } from '../api/src/finance/ledger/ledger.types.js';

/*
 * F3-B2: a migração 20261203000300 (texto). O comportamento no Postgres está em
 * f3-titulos-e-razao.integration.test.ts (banco descartável dz23_f3_b2).
 *   - 9 tabelas no bloco padrão da F3 (RLS forçado, políticas por empresa, FK compostas, privilégio mínimo);
 *   - dinheiro em bigint centavos; listas de origem, situação e forma de pagamento iguais às de shared/finance.ts;
 *   - só inserção (gatilho para todos e GRANT só SELECT, INSERT) em baixas, razão, transferências e renegociações;
 *   - rateio e parcelas conferidos por gatilho de restrição ADIADO (no COMMIT);
 *   - a parcela só muda o pago e a situação pela baixa/estorno (função SECURITY DEFINER disparada pela baixa);
 *   - caixa antes da abertura da conta recusado; bloco final falha fechado.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000300_f3_titulos_e_razao.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));

const TABLES = ['fin_renegotiations', 'fin_documents', 'fin_allocations', 'fin_installments', 'fin_renegotiation_items',
  'fin_settlements', 'fin_transfers', 'fin_ledger_entries', 'fin_document_attachments'] as const;
const APPEND_ONLY = ['fin_settlements', 'fin_ledger_entries', 'fin_transfers', 'fin_renegotiations', 'fin_renegotiation_items'] as const;
const POLICIES: Record<(typeof TABLES)[number], string[]> = {
  fin_renegotiations: ['app_select', 'app_insert', 'migrator'],
  fin_documents: ['app_select', 'app_insert', 'app_update', 'migrator'],
  fin_allocations: ['app_select', 'app_insert', 'app_delete', 'migrator'],
  fin_installments: ['app_select', 'app_insert', 'app_update', 'migrator'],
  fin_renegotiation_items: ['app_select', 'app_insert', 'migrator'],
  fin_settlements: ['app_select', 'app_insert', 'migrator'],
  fin_transfers: ['app_select', 'app_insert', 'migrator'],
  fin_ledger_entries: ['app_select', 'app_insert', 'migrator'],
  fin_document_attachments: ['app_select', 'app_insert', 'app_delete', 'migrator'],
};

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

const list = (values: readonly string[]) => `ARRAY[${values.map((value) => `'${value}'::text`).join(', ')}]`;

describe(`F3-B2: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_MIGRATION_ROLE");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_DEPENDENCY_MISSING");
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_bank_accounts')");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('cada tabela: escopo, UNIQUE (tenant_id, company_id, id) quando tem id, RLS forçado, políticas exatas e privilégio mínimo', () => {
    for (const table of TABLES) {
      const create = block(sql, `CREATE TABLE public.${table} (`, '\n);');
      expect(create, table).toContain('tenant_id text NOT NULL');
      expect(create, table).toContain('company_id text NOT NULL');
      expect(create, table).toContain('created_at timestamp with time zone DEFAULT now() NOT NULL');
      expect(create, table).toContain('created_by text NOT NULL');
      expect(create, table).toContain(`CONSTRAINT ${table}_scope_check CHECK`);
      if (!['fin_allocations', 'fin_renegotiation_items'].includes(table)) {
        expect(create, table).toContain('id uuid DEFAULT gen_random_uuid() NOT NULL');
        expect(create, table).toContain(`CONSTRAINT ${table}_tenant_company_id_key UNIQUE (tenant_id, company_id, id)`);
      }
      if ((APPEND_ONLY as readonly string[]).includes(table)) expect(create, table).not.toContain('updated_at');
      expect(sql, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      for (const policy of ['app_select', 'app_insert', 'app_update', 'app_delete', 'migrator']) {
        const statement = `CREATE POLICY ${table}_${policy} ON public.${table}`;
        if (POLICIES[table].includes(policy)) expect(sql, statement).toContain(statement);
        else expect(sql, statement).not.toContain(statement);
      }
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
    expect(sql).not.toMatch(/GRANT [^;]*TRUNCATE[^;]*TO dz23_app/u);
  });

  it('só inserção: GRANT só SELECT, INSERT; gatilho recusa UPDATE/DELETE de todos e TRUNCATE', () => {
    for (const table of APPEND_ONLY) {
      expect(sql, table).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
      expect(sql, table).not.toMatch(new RegExp(`GRANT (UPDATE|DELETE)[^;]* ON TABLE public\\.${table} TO`, 'u'));
      expect(sql, table).toContain(`CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON public.${table} FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();`);
      expect(sql, table).toContain(`CREATE TRIGGER trg_${table}_no_truncate BEFORE TRUNCATE ON public.${table} FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();`);
    }
    const reject = block(sql, 'CREATE FUNCTION dz23_private.fin_reject_mutation()', '$reject$;');
    expect(reject).toContain("RAISE EXCEPTION 'DZ23_FIN_APPEND_ONLY'");
    expect(reject).not.toContain('SECURITY DEFINER');
    // Mutáveis: UPDATE só nas colunas editáveis; rateio e anexos podem ser apagados (troca de rateio, anexo antes da baixa).
    expect(sql).toMatch(/GRANT UPDATE \(party_id, description, document_number, competence_date, fine_bp, interest_monthly_bp, status, owner_id, notes, updated_by\) ON TABLE public\.fin_documents TO dz23_app;/u);
    expect(sql).toMatch(/GRANT UPDATE \(due_date, discount_cents, discount_until, status, expected_bank_account_id, payment_method, owner_id, dunning_paused, cancelled_at, cancel_reason, updated_by\) ON TABLE public\.fin_installments TO dz23_app;/u);
    expect(sql).toContain('GRANT SELECT, INSERT, DELETE ON TABLE public.fin_allocations TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT, DELETE ON TABLE public.fin_document_attachments TO dz23_app;');
    for (const column of ['paid_cents', 'amount_cents', 'total_cents', 'direction', 'origin', 'origin_ref']) {
      expect(sql, column).not.toMatch(new RegExp(`GRANT UPDATE \\([^)]*\\b${column}\\b[^)]*\\)`, 'u'));
    }
  });

  it('dinheiro em bigint centavos dentro do inteiro seguro; sem float nem numeric', () => {
    for (const [table, columns] of Object.entries({
      fin_documents: ['total_cents'],
      fin_allocations: ['amount_cents'],
      fin_installments: ['amount_cents', 'discount_cents', 'paid_cents'],
      fin_settlements: ['principal_cents', 'fine_cents', 'interest_cents', 'discount_cents', 'total_cents'],
      fin_ledger_entries: ['amount_cents'],
      fin_transfers: ['amount_cents'],
      fin_renegotiations: ['adjustment_cents'],
      fin_renegotiation_items: ['open_cents'],
    })) {
      const create = block(sql, `CREATE TABLE public.${table} (`, '\n);');
      for (const column of columns) expect(create, `${table}.${column}`).toMatch(new RegExp(`${column} bigint`, 'u'));
      expect(create, table).toContain('9007199254740991');
    }
    expect(sql).not.toMatch(/\b(real|double precision|float|numeric)\b/u);
  });

  it('listas iguais às de shared/finance.ts: origens, situações da parcela, formas de pagamento e fontes da baixa', () => {
    const documents = block(sql, 'CREATE TABLE public.fin_documents (', '\n);');
    // F3-TARIFA: a 001802 acrescentou 'cobranca' no fim da lista (f3-tarifa-migration.test.ts confere a lista inteira lá);
    // aqui, a 000300 tem a lista de antes.
    // F4-H4: a 001370 acrescentou 'nota_fiscal' e 'nota_recebida' (f4-liquidacao-e-retencoes-migration.test.ts confere lá).
    // F5-C4: a 20261213000800 acrescentou 'compra' (f5-compra-a-pagar-migration.test.ts confere lá).
    expect(documents).toContain(`origin = ANY (${list(FINANCE_ORIGINS.filter((origin) => origin !== 'cobranca' && !(FISCAL_FINANCE_ORIGINS as readonly string[]).includes(origin)
      && !(PURCHASE_FINANCE_ORIGINS as readonly string[]).includes(origin)))})`);
    expect(documents).toContain(`direction = ANY (${list(['receber', 'pagar'])})`);
    expect(documents).toContain(`status = ANY (${list(['ativo', 'cancelado', 'renegociado'])})`);
    expect(documents).toContain('installments_count BETWEEN 1 AND 360');
    expect(documents).toContain('fine_bp BETWEEN 0 AND 1000');
    expect(documents).toContain('interest_monthly_bp BETWEEN 0 AND 1000');
    const installments = block(sql, 'CREATE TABLE public.fin_installments (', '\n);');
    expect(installments).toContain(`status = ANY (${list(INSTALLMENT_STATUSES)})`);
    expect(installments).toContain(`payment_method = ANY (${list(FINANCE_PAYMENT_METHODS)})`);
    expect(installments).toContain('CONSTRAINT fin_installments_document_number_key UNIQUE (document_id, number)');
    // A situação e o pago andam juntos, até para o dono.
    expect(installments).toContain("(status = 'aberta'::text AND paid_cents = 0)");
    expect(installments).toContain("(status = 'paga'::text AND paid_cents = amount_cents)");
    const settlements = block(sql, 'CREATE TABLE public.fin_settlements (', '\n);');
    // F4-H4: a 001370 acrescentou as fontes sem caixa 'retencao' e 'devolucao' (conferidas em f4-liquidacao-e-retencoes-migration.test.ts).
    expect(settlements).toContain(`source = ANY (${list(SETTLEMENT_SOURCES.filter((source) => !(NO_CASH_SETTLEMENT_SOURCES as readonly string[]).includes(source)))})`);
    expect(settlements).toContain(`method = ANY (${list(FINANCE_PAYMENT_METHODS)})`);
    expect(settlements).toContain('CONSTRAINT fin_settlements_reversal_of_key UNIQUE (reversal_of)');
    expect(settlements).toContain('total_cents = (((principal_cents + fine_cents) + interest_cents) - discount_cents)');
    const attachments = block(sql, 'CREATE TABLE public.fin_document_attachments (', '\n);');
    expect(attachments).toContain(`mime = ANY (${list(['application/pdf', 'image/png', 'image/jpeg'])})`);
    expect(attachments).toContain('size_bytes BETWEEN 1 AND 10485760');
  });

  it('únicos parciais: origem travada, fonte da baixa, idempotência; FK compostas para B1, pessoas e entre si', () => {
    expect(sql).toContain(`CREATE UNIQUE INDEX fin_documents_origin_key ON public.fin_documents USING btree (tenant_id, company_id, origin, origin_ref) WHERE ((origin_ref IS NOT NULL) AND (origin = ANY (${list(ORIGIN_KEY_ORIGINS)})));`);
    expect(sql).toContain("CREATE UNIQUE INDEX fin_settlements_source_key ON public.fin_settlements USING btree (tenant_id, company_id, source, source_ref) WHERE ((kind = 'baixa'::text) AND (source_ref IS NOT NULL) AND (source = ANY (ARRAY['cobranca'::text, 'lote'::text, 'pdv'::text, 'migracao'::text])));");
    for (const table of ['fin_documents', 'fin_settlements', 'fin_transfers', 'fin_renegotiations']) {
      expect(sql, table).toContain(`CREATE UNIQUE INDEX ${table}_idempotency_key ON public.${table} USING btree (tenant_id, company_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);`);
    }
    for (const [table, column, target] of [
      ['fin_documents', 'party_id', 'parties'],
      ['fin_documents', 'renegotiation_id', 'fin_renegotiations'],
      ['fin_allocations', 'document_id', 'fin_documents'],
      ['fin_allocations', 'category_id', 'fin_categories'],
      ['fin_allocations', 'cost_center_id', 'fin_cost_centers'],
      ['fin_installments', 'document_id', 'fin_documents'],
      ['fin_installments', 'expected_bank_account_id', 'fin_bank_accounts'],
      ['fin_settlements', 'installment_id', 'fin_installments'],
      ['fin_settlements', 'bank_account_id', 'fin_bank_accounts'],
      ['fin_settlements', 'reversal_of', 'fin_settlements'],
      ['fin_ledger_entries', 'category_id', 'fin_categories'],
      ['fin_ledger_entries', 'bank_account_id', 'fin_bank_accounts'],
      ['fin_ledger_entries', 'settlement_id', 'fin_settlements'],
      ['fin_ledger_entries', 'transfer_id', 'fin_transfers'],
      ['fin_ledger_entries', 'reversal_of', 'fin_ledger_entries'],
      ['fin_transfers', 'from_account_id', 'fin_bank_accounts'],
      ['fin_transfers', 'to_account_id', 'fin_bank_accounts'],
      ['fin_renegotiation_items', 'installment_id', 'fin_installments'],
      ['fin_document_attachments', 'document_id', 'fin_documents'],
    ] as const) {
      expect(block(sql, `CREATE TABLE public.${table} (`, '\n);'), `${table}.${column}`)
        .toContain(`FOREIGN KEY (tenant_id, company_id, ${column}) REFERENCES public.${target}(tenant_id, company_id, id)`);
    }
    const entries = block(sql, 'CREATE TABLE public.fin_ledger_entries (', '\n);');
    expect(entries).toContain("CHECK (((basis <> 'caixa'::text) OR (bank_account_id IS NOT NULL)))");
    expect(entries).toContain('CHECK (((transfer_id IS NOT NULL) OR (category_id IS NOT NULL)))');
    expect(entries).toContain('competence text GENERATED ALWAYS AS');
    expect(entries).toContain('CONSTRAINT fin_ledger_entries_reversal_of_key UNIQUE (reversal_of)');
    expect(sql).toContain('CREATE INDEX fin_ledger_entries_basis_date_idx ON public.fin_ledger_entries USING btree (tenant_id, company_id, basis, entry_date);');
  });

  it('rateio e parcelas: gatilho de restrição ADIADO confere soma = total, tipo da categoria e numeração', () => {
    const check = block(sql, 'CREATE FUNCTION dz23_private.fin_document_balance_check()', '$balance$;');
    for (const code of ['FINANCE_ALLOCATION_SUM_MISMATCH', 'FINANCE_ALLOCATION_KIND_MISMATCH', 'FINANCE_INSTALLMENT_SUM_MISMATCH']) {
      expect(check, code).toContain(`'${code}'`);
      expect(check, code).toContain(`HINT = 'DZ23_${code}'`);
    }
    expect(check).not.toContain('SECURITY DEFINER');
    for (const table of ['fin_documents', 'fin_allocations', 'fin_installments']) {
      expect(sql, table).toMatch(new RegExp(`CREATE CONSTRAINT TRIGGER trg_${table}_balance AFTER INSERT OR (UPDATE|DELETE)[^;]* ON public\\.${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private\\.fin_document_balance_check\\(\\);`, 'u'));
    }
  });

  it('baixa: função SECURITY DEFINER (dono dz23_migrator) recalcula o pago e a situação; recusa parcela fechada e acima do aberto', () => {
    const apply = block(sql, 'CREATE FUNCTION dz23_private.fin_settlement_apply()', '$apply$;');
    expect(apply).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\s+SET search_path TO 'pg_catalog'/u);
    expect(apply).not.toContain('current_setting');
    for (const code of ['INSTALLMENT_NOT_OPEN', 'SETTLEMENT_EXCEEDS_OPEN', 'SETTLEMENT_REVERSAL_MISMATCH', 'FINANCE_BEFORE_OPENING']) {
      expect(apply, code).toContain(`HINT = 'DZ23_${code}'`);
    }
    expect(apply).toContain('FOR UPDATE');
    expect(sql).toContain('ALTER FUNCTION dz23_private.fin_settlement_apply() OWNER TO dz23_migrator;');
    expect(sql).toContain('CREATE TRIGGER trg_fin_settlements_apply AFTER INSERT ON public.fin_settlements FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_settlement_apply();');
    const guard = block(sql, 'CREATE FUNCTION dz23_private.fin_installment_guard()', '$guard$;');
    for (const code of ['INSTALLMENT_STATUS_INVALID', 'INSTALLMENT_HAS_SETTLEMENTS', 'FINANCE_LEDGER_KEY_IMMUTABLE']) {
      expect(guard, code).toContain(`HINT = 'DZ23_${code}'`);
    }
    expect(guard).toContain("CURRENT_USER <> 'dz23_migrator'");
  });

  it('razão: caixa antes da abertura → DZ23_FIN_BEFORE_OPENING; estorno espelha a linha; categoria em uso não troca de tipo', () => {
    const entry = block(sql, 'CREATE FUNCTION dz23_private.fin_ledger_entry_guard()', '$guard$;');
    expect(entry).toContain("RAISE EXCEPTION 'DZ23_FIN_BEFORE_OPENING'");
    expect(entry).toContain("HINT = 'DZ23_FINANCE_ENTRY_REVERSAL_MISMATCH'");
    expect(sql).toContain('CREATE TRIGGER trg_fin_ledger_entries_guard BEFORE INSERT ON public.fin_ledger_entries FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_ledger_entry_guard();');
    expect(sql).toContain('CREATE TRIGGER trg_fin_categories_in_use BEFORE UPDATE OF kind ON public.fin_categories FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_category_in_use_guard();');
  });

  it('bloco final falha fechado: RLS, políticas, privilégios, gatilhos, funções e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3b2_check$', '$f3b2_check$;');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'APP_ACCESS_MISSING', 'TRIGGER_MISSING', 'FUNCTION_UNSAFE',
      'FUNCTION_PUBLIC', 'DEFERRABLE_MISSING', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`'DZ23_F3_TITULOS_E_RAZAO_${code}`);
    }
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
  });

  it('down: apaga gatilho novo de fin_categories, tabelas e funções da B2 na ordem das FKs, sem tocar na B1', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DROP TRIGGER trg_fin_categories_in_use ON public.fin_categories;');
    const order = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
      'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'];
    for (const table of order) expect(down, table).toContain(`DROP TABLE public.${table};`);
    for (let index = 1; index < order.length; index += 1) {
      expect(down.indexOf(`DROP TABLE public.${order[index - 1]};`)).toBeLessThan(down.indexOf(`DROP TABLE public.${order[index]};`));
    }
    expect(down).not.toMatch(/DROP TABLE public\.fin_(categories|cost_centers|bank_accounts|settings);/u);
  });
});
