import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MATCH_REASONS, MATCH_RULES, MATCH_STATES } from '../api/src/card-reconciliation/index.js';

/*
 * F5-D5: migração 20261213000870_f5_conciliacao_cartoes.sql (teste estático; o efeito no banco fica em
 * f5-conciliacao-cartoes.integration.test.ts, banco descartável dz23_f5_d5):
 *   1. arquivo (SHA-256 e chave únicos por empresa), linha (centavos, bruto − taxas = líquido, chave natural única, nenhum dado de
 *      cartão pelo detector da D4) e casamento (um ativo por linha e por parcela, estados do plano);
 *   2. só inserção no arquivo e na linha; guarda do casamento; nada é apagado; unidade pela venda;
 *   3. RLS por empresa (e unidade no casamento), GRANT mínimo, bloco final; sem FK para tabela que outra tarefa da F5 reverte;
 *   4. down/ no padrão F5 (papel, transação, guarda e mudanças no MESMO DO) que recusa com linha gravada.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000870_f5_conciliacao_cartoes.sql';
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

/** Ordem das guardas do down/: papel antes da transação; contagem de linhas antes do primeiro DROP. */
function assertDownGuardOrder(body: string): void {
  // FIX-O5 H-10: cada marcador PRESENTE antes de comparar a ordem (indexOf −1 é "menor" que tudo).
  for (const marker of ["'DZ23_F5_CARTOES_MIGRATION_ROLE:%'", "'DZ23_F5_CARTOES_DOWN_NOT_IN_TRANSACTION'", "'DZ23_F5_CARTOES_DOWN_HAS_ROWS:%'",
    'DROP TABLE IF EXISTS public.card_reconciliation_matches;']) {
    expect(body, marker).toContain(marker);
  }
  expect(body.indexOf("'DZ23_F5_CARTOES_MIGRATION_ROLE:%'")).toBeLessThan(body.indexOf("'DZ23_F5_CARTOES_DOWN_NOT_IN_TRANSACTION'"));
  expect(body.indexOf("'DZ23_F5_CARTOES_DOWN_HAS_ROWS:%'")).toBeLessThan(body.indexOf('DROP TABLE IF EXISTS public.card_reconciliation_matches;'));
}

describe('F5-D5: migração da conciliação de cartões (estático)', () => {
  it('número entre a E3 (000850) e a C5 (000900); papel e dependências conferidos; sem CONCURRENTLY nem palavra proibida', () => {
    expect(name > '20261213000850').toBe(true);
    expect(name < '20261213000900').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_CARTOES_MIGRATION_ROLE:%'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_CARTOES_DEPENDENCY_MISSING:%', 'dz23_private.f5_contains_card_number(text) (F5-D4, 20261213000450)'");
    for (const text of [sql, down]) expect(text.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(code).not.toMatch(/\bCONCURRENTLY\b/u);
    expect(code).not.toMatch(/SECURITY DEFINER/u);
  });

  it('arquivo: SHA-256 único por empresa (o mesmo arquivo duas vezes = uma importação), chave idempotente única, tamanho limitado, nome sem cartão', () => {
    const table = block(code, 'CREATE TABLE public.card_acquirer_files (', '\n);');
    expect(table).toContain('CONSTRAINT card_acquirer_files_sha256_key UNIQUE (tenant_id, company_id, content_sha256)');
    expect(table).toContain('CONSTRAINT card_acquirer_files_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key)');
    expect(table).toContain('(size_bytes BETWEEN 1 AND 5242880) AND (line_count BETWEEN 1 AND 50000)');
    expect(table).toContain('NOT dz23_private.f5_card_recon_contains_card_number(file_name)');
    expect(table).toContain('REFERENCES public.fin_bank_accounts (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(table).not.toMatch(/\b(content|conteudo|raw|bytes)\b\s+(text|bytea)/iu);
  });

  it('linha: centavos com CHECK, bruto − MDR − antecipação = líquido, parcelas, chave natural única e NENHUM dado de cartão', () => {
    const table = block(code, 'CREATE TABLE public.card_acquirer_lines (', '\n);');
    for (const column of ['gross_cents bigint NOT NULL', 'mdr_fee_cents bigint NOT NULL', 'advance_fee_cents bigint NOT NULL', 'net_cents bigint NOT NULL']) {
      expect(table, column).toContain(column);
    }
    expect(table).toContain('((gross_cents - mdr_fee_cents - advance_fee_cents) = net_cents)');
    expect(table).toContain("((method = 'credito'::text) OR (installments_total = 1))");
    expect(table).toContain('CONSTRAINT card_acquirer_lines_natural_key UNIQUE (tenant_id, company_id, acquirer_document, kind, nsu, authorization_code, installment_number)');
    for (const column of ['merchant_code', 'nsu', 'authorization_code', 'brand']) {
      expect(table, column).toContain(`NOT dz23_private.f5_card_recon_contains_card_number(${column})`);
    }
    expect(table).toContain("CHECK ((card_last4 IS NULL) OR (card_last4 ~ '^[0-9]{4}$'::text))");
    expect(table).not.toMatch(/\b(pan|card_number|numero_cartao|track|trilha|cvv|cvc)\b/iu);
    // O invólucro chama a função da D4 no corpo (sem dependência que prenda o down/ da 000450).
    const wrapper = block(code, 'CREATE FUNCTION dz23_private.f5_card_recon_contains_card_number(p_value text)', '$card$;');
    expect(wrapper).toContain('LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE');
    expect(wrapper).toContain('RETURN dz23_private.f5_contains_card_number(p_value);');
  });

  it('casamento: regras, estados e motivos do código; um ativo por linha e por parcela; FK para a venda e para o financeiro; sem FK para tabela da D1/D4', () => {
    const table = block(code, 'CREATE TABLE public.card_reconciliation_matches (', '\n);');
    expect(table).toContain(`CHECK ((rule = ANY (ARRAY[${MATCH_RULES.map((rule) => `'${rule}'::text`).join(', ')}])))`);
    expect(table).toContain(`CHECK ((state = ANY (ARRAY[${MATCH_STATES.map((state) => `'${state}'::text`).join(', ')}])))`);
    for (const reason of MATCH_REASONS) expect(table, reason).toContain(`'${reason}'::text`);
    expect(code).toContain('CREATE UNIQUE INDEX card_reconciliation_matches_line_active_key ON public.card_reconciliation_matches USING btree (tenant_id, company_id, line_id)\n  WHERE (undone_at IS NULL);');
    expect(code).toContain('USING btree (tenant_id, company_id, sale_id, payment_index, kind, installment_number) WHERE ((undone_at IS NULL) AND (sale_id IS NOT NULL));');
    for (const target of ['public.pos_sales', 'public.fin_documents', 'public.fin_settlements', 'public.fin_transfers', 'public.card_acquirer_lines']) {
      expect(table, target).toContain(`REFERENCES ${target} (tenant_id, company_id, id) ON DELETE RESTRICT`);
    }
    expect(code).not.toMatch(/REFERENCES public\.(pos_card_transactions|pos_terminals|pos_cash_registers)\b/u);
    expect(table).not.toMatch(/ON DELETE CASCADE/u);
    expect(table).toContain("(kind = 'liquidacao'::text)");
    expect(table).toContain('CHECK (reasons <@ ARRAY[');
  });

  it('gatilhos: só inserção no arquivo e na linha; guarda do casamento (resultado e confirmação imutáveis; desfeito congela); unidade pela venda; nada apagado', () => {
    expect(code).toContain('CREATE TRIGGER trg_card_acquirer_files_append_only BEFORE UPDATE OR DELETE ON public.card_acquirer_files');
    expect(code).toContain('CREATE TRIGGER trg_card_acquirer_lines_append_only BEFORE UPDATE OR DELETE ON public.card_acquirer_lines');
    expect(code).toContain('CREATE TRIGGER trg_card_reconciliation_matches_no_delete BEFORE DELETE ON public.card_reconciliation_matches');
    const guard = block(code, 'CREATE FUNCTION dz23_private.f5_card_reconciliation_matches_guard()', '$guard$;');
    for (const column of ['state', 'sale_id', 'difference_cents', 'legacy_rounding', 'line_id']) expect(guard, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    expect(guard).toContain('OLD.confirmed_at IS NOT NULL AND');
    expect(guard).toContain('OR OLD.undone_at IS NOT NULL THEN');
    expect(guard).toContain('NEW.version <> OLD.version + 1');
    const scope = block(code, 'CREATE FUNCTION dz23_private.f5_card_reconciliation_matches_scope()', '$scope$;');
    expect(scope).toContain('NEW.business_unit_id := v_unit;');
    expect(scope).toContain('NEW.confirmed_at IS NOT NULL OR NEW.undone_at IS NOT NULL');
  });

  it('RLS (empresa; unidade no casamento), GRANT mínimo (sem DELETE; UPDATE só nas colunas de confirmar e desfazer) e o bloco final', () => {
    for (const table of ['card_acquirer_files', 'card_acquirer_lines', 'card_reconciliation_matches']) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(code).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(code).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    }
    expect(block(code, 'CREATE POLICY card_reconciliation_matches_app_select', ';')).toContain("current_setting('dz23.business_unit_ids'::text, true)");
    const updateGrant = block(code, 'GRANT UPDATE (', 'TO dz23_app;');
    for (const immutable of ['state', 'sale_id', 'line_id', 'difference_cents', 'tenant_id', 'business_unit_id', 'rule']) {
      expect(updateGrant, immutable).not.toMatch(new RegExp(`\\b${immutable}\\b`, 'u'));
    }
    expect(code).not.toMatch(/GRANT[^;]*DELETE/u);
    const check = block(code, 'DO $f5d5_check$', '$f5d5_check$;');
    for (const marker of ['DZ23_F5_CARTOES_RLS_MISSING', 'DZ23_F5_CARTOES_POLICY_MISSING', 'DZ23_F5_CARTOES_PRIVILEGE', 'DZ23_F5_CARTOES_TRIGGER_MISSING',
      'DZ23_F5_CARTOES_FUNCTION_UNSAFE', 'DZ23_F5_CARTOES_INDEX_MISSING', 'DZ23_F5_CARTOES_SECURITY_DEFINER_OWNER']) {
      expect(check, marker).toContain(marker);
    }
    expect(code).not.toMatch(/has_table_privilege\([^)]*'[A-Z]+,\s*[A-Z]+'/u);
  });

  it('FIX-O5 H-10: a conferência da ordem das guardas do down/ recusa marcador AUSENTE (indexOf −1 não passa)', () => {
    const body = block(downCode, 'DO $f5d5_down$', '$f5d5_down$;');
    expect(() => assertDownGuardOrder(body)).not.toThrow();
    for (const marker of ["'DZ23_F5_CARTOES_MIGRATION_ROLE:%'", "'DZ23_F5_CARTOES_DOWN_NOT_IN_TRANSACTION'", "'DZ23_F5_CARTOES_DOWN_HAS_ROWS:%'",
      'DROP TABLE IF EXISTS public.card_reconciliation_matches;']) {
      expect(() => assertDownGuardOrder(body.replaceAll(marker, '')), `sem ${marker}`).toThrow();
    }
  });

  it('down/: papel, transação explícita, guarda e mudanças no MESMO DO; recusa com linha gravada; tira só o que a ida criou', () => {
    expect(down).toContain("SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);");
    const body = block(downCode, 'DO $f5d5_down$', '$f5d5_down$;');
    assertDownGuardOrder(body);
    for (const table of ['card_reconciliation_matches', 'card_acquirer_lines', 'card_acquirer_files']) expect(body).toContain(`DROP TABLE IF EXISTS public.${table};`);
    expect(body).toContain('DROP FUNCTION IF EXISTS dz23_private.f5_card_recon_contains_card_number(text);');
    expect(downCode).not.toMatch(/f5_contains_card_number\(text\);/u);
    expect(downCode).not.toMatch(/\bDELETE FROM\b/u);
    // Nada fora do DO além da marca da transação e do search_path.
    expect(downCode.replace(body, '').replace(/SET LOCAL[^;]*;|SELECT pg_catalog\.set_config\([^;]*;|\$f5d5_down\$;/gu, '').trim()).toBe('');
  });
});
