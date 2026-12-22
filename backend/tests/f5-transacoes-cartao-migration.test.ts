import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CARD_TRANSACTION_STATUSES } from '../api/src/pos/tef/index.js';

/*
 * F5-D4: migração 20261213000450_f5_transacoes_cartao.sql (teste estático; o efeito no banco fica em
 * f5-transacoes-cartao.integration.test.ts, banco descartável dz23_f5_d4). ADR-0008 §2.3 e §8, plano Tarefa D4:
 *   1. pos_card_transactions com os estados do plano, centavos com CHECK, chave idempotente única por empresa, uma cobrança
 *      em andamento ou incerta por carrinho, nenhum dado de cartão (formato de cada coluna e nada de 13+ dígitos);
 *   2. unidade e terminal do turno pelo gatilho; transições e imutáveis pelo gatilho de guarda; nada é apagado;
 *   3. RLS por empresa e unidade, GRANT mínimo, bloco final; FK composta para a venda sobre a chave que já existe desde a F2-FIX17;
 *   4. down/ recusa com linha gravada e tira tudo o que a ida criou (e só isso: a chave da F2-FIX17 fica).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000450_f5_transacoes_cartao.sql';
// Junção F5 onda 2: arquivo ausente falha alto (antes virava '' e uma asserção negativa passava por acaso).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('F5-D4: migração das transações de cartão (estático)', () => {
  it('existe com o down/, ordena depois da D1 (000300) e da E2 (000400) e antes da C2 (000500); confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261213000400').toBe(true);
    expect(name < '20261213000500').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_TEF_MIGRATION_ROLE:%'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_TEF_DEPENDENCY_MISSING:%'");
    expect(code).toContain("'public.pos_terminals', 'public.pos_cash_registers', 'public.pos_sales', 'public.pos_settings'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F5_TEF_MIGRATION_ROLE:%'");
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(code).not.toMatch(/\bCONCURRENTLY\b/u);
  });

  it('pos_card_transactions: estados do plano, centavos com CHECK, parcelas, colunas padrão e FKs compostas', () => {
    const table = block(code, 'CREATE TABLE public.pos_card_transactions (', '\n);');
    const statuses = CARD_TRANSACTION_STATUSES.map((status) => `'${status}'::text`).join(', ');
    expect(table).toContain(`CHECK ((status = ANY (ARRAY[${statuses}])))`);
    expect(CARD_TRANSACTION_STATUSES).toEqual(['pendente', 'aprovada', 'negada', 'cancelada', 'incerta']);
    expect(table).toContain('amount_cents bigint NOT NULL');
    expect(table).toContain("CHECK ((amount_cents > 0) AND (amount_cents <= '99999999999999'::bigint))");
    expect(table).toContain("CHECK ((installments BETWEEN 1 AND 12) AND ((method = 'credito'::text) OR (installments = 1)))");
    expect(table).toContain('fee_cents bigint');
    expect(table).toContain('(fee_ppm BETWEEN 0 AND 1000000)');
    for (const column of ['id uuid NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL', 'created_at timestamp with time zone', 'updated_at timestamp with time zone',
      'created_by text NOT NULL', 'updated_by text', 'version integer DEFAULT 1 NOT NULL']) {
      expect(table, column).toContain(column);
    }
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, terminal_id)\n      REFERENCES public.pos_terminals (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, register_id)\n      REFERENCES public.pos_cash_registers (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, sale_id)\n      REFERENCES public.pos_sales (tenant_id, company_id, id) ON DELETE RESTRICT');
    // A chave composta de pos_sales é da F2-FIX17 (20261202003300): a D4 só confere, não cria nem mexe em tabela existente.
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_TEF_DEPENDENCY_MISSING:%', 'pos_sales_tenant_company_id_key (F2-FIX17, 20261202003300)';");
    expect(code).not.toMatch(/ALTER TABLE public\.pos_sales\b/u);
    expect(table).not.toMatch(/ON DELETE CASCADE/u);
  });

  it('nenhum dado de cartão: só bandeira, NSU, autorização, parcelas, valor e 4 últimos dígitos, cada um com formato; nada de 13+ dígitos nos textos', () => {
    const table = block(code, 'CREATE TABLE public.pos_card_transactions (', '\n);');
    expect(table).toContain("CHECK ((card_last4 IS NULL) OR (card_last4 ~ '^[0-9]{4}$'::text))");
    expect(table).toContain("(nsu ~ '^[0-9A-Za-z]{1,20}$'::text)");
    expect(table).toContain("(authorization_code ~ '^[0-9A-Za-z]{1,12}$'::text)");
    for (const column of ['cart_ref', 'brand', 'decline_reason', 'cancel_reason']) expect(table, column).toContain(`(${column} !~ '[0-9]{13,}'::text)`);
    expect(table).not.toMatch(/\b(pan|card_number|numero_cartao|track|trilha|cvv|cvc)\b/iu);
  });

  it('idempotência: chave única por empresa (com impressão do pedido), chave do desfazimento única, uma cobrança aberta por carrinho', () => {
    const table = block(code, 'CREATE TABLE public.pos_card_transactions (', '\n);');
    expect(table).toContain('CONSTRAINT pos_card_transactions_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key)');
    expect(table).toContain("(request_fingerprint ~ '^[0-9a-f]{64}$'::text)");
    expect(code).toContain("CREATE UNIQUE INDEX pos_card_transactions_cart_open_key ON public.pos_card_transactions USING btree (tenant_id, company_id, register_id, cart_ref)\n  WHERE (status = ANY (ARRAY['pendente'::text, 'incerta'::text]));");
    expect(code).toContain('CREATE UNIQUE INDEX pos_card_transactions_cancel_key ON public.pos_card_transactions USING btree (tenant_id, company_id, cancel_idempotency_key)');
    expect(code).toContain('CREATE UNIQUE INDEX pos_card_transactions_provider_ref_key ON public.pos_card_transactions USING btree (tenant_id, company_id, provider, provider_ref)');
    // Fila da reconsulta e leitura determinística (desempate por id).
    expect(code).toContain('USING btree (tenant_id, company_id, next_check_at, id)');
    expect(code).toContain('USING btree (tenant_id, company_id, created_at DESC, id DESC)');
  });

  it('gatilhos: escopo do turno na inserção (nasce pendente), guarda de transições/imutáveis, nada é apagado', () => {
    const scope = block(code, 'CREATE FUNCTION dz23_private.f5_pos_card_transactions_scope()', '$scope$;');
    expect(scope).toContain("HINT = 'DZ23_POS_TEF_SHIFT_NOT_FOUND'");
    expect(scope).toContain("HINT = 'DZ23_POS_TEF_TERMINAL_MISMATCH'");
    expect(scope).toContain("NEW.status <> 'pendente'");
    expect(scope).toContain('NEW.business_unit_id := v_unit;');
    const guard = block(code, 'CREATE FUNCTION dz23_private.f5_pos_card_transactions_guard()', '$guard$;');
    expect(guard).toContain("OLD.status IN ('negada', 'cancelada')");
    expect(guard).toContain('NEW.amount_cents IS DISTINCT FROM OLD.amount_cents');
    expect(guard).toContain('(OLD.sale_id IS NOT NULL AND NEW.sale_id IS DISTINCT FROM OLD.sale_id)');
    expect(guard).toContain('(NEW.version <> OLD.version + 1)');
    expect(code).toContain('CREATE TRIGGER trg_pos_card_transactions_no_delete BEFORE DELETE ON public.pos_card_transactions');
    expect(code).not.toMatch(/SECURITY DEFINER/u);
  });

  it('RLS por empresa e unidade, GRANT mínimo (sem DELETE; UPDATE só nas colunas que mudam) e o bloco final', () => {
    expect(code).toContain('ALTER TABLE public.pos_card_transactions ENABLE ROW LEVEL SECURITY;');
    expect(code).toContain('ALTER TABLE public.pos_card_transactions FORCE ROW LEVEL SECURITY;');
    for (const policy of ['pos_card_transactions_app_select', 'pos_card_transactions_app_insert', 'pos_card_transactions_app_update', 'pos_card_transactions_migrator']) {
      expect(code, policy).toContain(`CREATE POLICY ${policy} ON public.pos_card_transactions`);
    }
    expect(code).toContain("pg_catalog.current_setting('dz23.business_unit_ids'::text, true)");
    expect(code).toContain('REVOKE ALL ON TABLE public.pos_card_transactions FROM PUBLIC;');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.pos_card_transactions TO dz23_app;');
    const updateGrant = block(code, 'GRANT UPDATE (', 'TO dz23_app;');
    for (const immutable of ['amount_cents', 'idempotency_key', 'request_fingerprint', 'terminal_id', 'register_id', 'method', 'installments', 'cart_ref', 'tenant_id']) {
      expect(updateGrant, immutable).not.toMatch(new RegExp(`\\b${immutable}\\b`, 'u'));
    }
    expect(code).not.toMatch(/GRANT[^;]*DELETE[^;]*pos_card_transactions/u);
    const check = block(code, 'DO $f5d4_check$', '$f5d4_check$;');
    for (const marker of ['DZ23_F5_TEF_RLS_MISSING', 'DZ23_F5_TEF_POLICY_MISSING', 'DZ23_F5_TEF_PRIVILEGE', 'DZ23_F5_TEF_TRIGGER_MISSING', 'DZ23_F5_TEF_FUNCTION_UNSAFE',
      'DZ23_F5_TEF_SECURITY_DEFINER_OWNER']) {
      expect(check, marker).toContain(marker);
    }
    // Um privilégio por chamada de has_table_privilege (lista com vírgula responde "algum deles").
    expect(code).not.toMatch(/has_table_privilege\([^)]*'[A-Z]+,\s*[A-Z]+'/u);
  });

  it('down/: recusa com cobrança gravada; tira tabela e funções; não mexe na chave composta de pos_sales (F2-FIX17)', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F5_TEF_DOWN_HAS_ROWS:%'");
    expect(downCode).toContain('DROP TABLE IF EXISTS public.pos_card_transactions;');
    for (const fn of ['f5_pos_card_transactions_scope', 'f5_pos_card_transactions_guard', 'f5_pos_card_transactions_no_delete']) {
      expect(downCode, fn).toContain(`DROP FUNCTION IF EXISTS dz23_private.${fn}();`);
    }
    expect(downCode).not.toMatch(/pos_sales_tenant_company_id_key|ALTER TABLE public\.pos_sales/u);
    expect(downCode).not.toMatch(/\bDELETE FROM\b/u);
  });
});
