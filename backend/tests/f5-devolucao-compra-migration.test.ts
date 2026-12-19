import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-C5: conferência estática da migração 20261213000900_f5_devolucao_compra.sql (e do down). O comportamento no Postgres
 * real (RLS, gatilhos, privilégios, ciclo up → down → up) está em f5-devolucao-compra.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL('20261213000900_f5_devolucao_compra.sql', scriptsDir));
const down = read(new URL('down/20261213000900_f5_devolucao_compra.sql', scriptsDir));

const TABLES = ['purchase_returns', 'purchase_return_lines'] as const;
const FUNCTIONS = ['dz23_private.purchase_return_guard()', 'dz23_private.purchase_return_line_guard()'] as const;

function tableBody(name: string): string {
  const start = up.indexOf(`CREATE TABLE public.${name} (`);
  expect(start, name).toBeGreaterThan(-1);
  return up.slice(start, up.indexOf('\n);', start));
}

const code = (source: string) => source.split('\n').map((line) => line.replace(/--.*$/u, '')).join('\n');

describe('F5-C5: migração da devolução de compra (estática)', () => {
  it('bloco padrão da F5: lock_timeout, papel dz23_migrator, search_path vazio, dependências (recebimentos, razão, títulos, conta da compra)', () => {
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_MIGRATION_ROLE:%'");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_DEPENDENCY_MISSING:%'");
    for (const table of ['purchase_receipts', 'purchase_receipt_lines', 'inventory_stock_movements', 'inventory_lots', 'fin_documents', 'fin_documents_purchase_receipt_payable_key']) {
      expect(up, table).toContain(`pg_catalog.to_regclass('public.${table}') IS NULL`);
    }
    expect(up.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('cria as 2 tabelas com escopo e nada destrutivo; não altera tabela existente; sem a palavra proibida', () => {
    for (const table of TABLES) {
      const body = tableBody(table);
      expect(body, table).toContain('tenant_id text NOT NULL');
      expect(body, table).toContain('company_id text NOT NULL');
      expect(body, table).toContain(`CONSTRAINT ${table}_scope_check CHECK`);
    }
    const executable = code(up);
    expect(executable).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX|FUNCTION|TRIGGER|POLICY)\b/iu);
    expect(executable).not.toMatch(/\bDELETE\s+FROM\b/iu);
    expect(executable).not.toMatch(/\bALTER\s+TABLE\s+(ONLY\s+)?public\.(?!purchase_return|%I)/iu);
    expect(executable).not.toMatch(/\bSECURITY\s+DEFINER\b/iu);
    expect(executable).not.toMatch(/\bON\s+CONFLICT\b(?!\s*\()/iu);
    expect(up.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('estados, efeito financeiro e pendência fiscal; dinheiro em bigint com CHECK; diferença de custo com sinal; quantidade numeric(15,3)', () => {
    const returns = tableBody('purchase_returns');
    expect(returns).toContain("CHECK (status = ANY (ARRAY['registrando'::text, 'confirmada'::text]))");
    expect(returns).toContain("'abatimento'::text, 'credito_fornecedor'::text, 'misto'::text, 'sem_valor'::text, 'sem_financeiro'::text");
    expect(returns).toContain("CHECK (fiscal_note_status = ANY (ARRAY['pendente_fase_futura'::text]))");
    for (const column of ['value_cents', 'cost_difference_cents', 'abated_cents', 'supplier_credit_cents']) {
      expect(returns, column).toMatch(new RegExp(`\\b${column} bigint\\b`, 'u'));
    }
    expect(returns).toContain("cost_difference_cents >= '-9007199254740991'::bigint");
    expect(returns).toContain('abated_cents + supplier_credit_cents = value_cents');
    const lines = tableBody('purchase_return_lines');
    expect(lines).toContain('qty numeric(15,3) NOT NULL');
    expect(lines).toContain('value_cents bigint NOT NULL');
    expect(lines).toContain('cost_difference_cents bigint DEFAULT 0 NOT NULL');
    expect(lines).toContain('stock_movement_id uuid NOT NULL');
    expect(code(up)).not.toMatch(/\b(real|double precision|float\d?)\b/iu);
  });

  it('FK compostas: recebimento e linha do recebimento, pessoa, depósito, unidade, catálogo, lote (com o produto) e títulos', () => {
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES public.purchase_receipts(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, receipt_line_id) REFERENCES public.purchase_receipt_lines(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, supplier_party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, payable_document_id) REFERENCES public.fin_documents(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, credit_document_id) REFERENCES public.fin_documents(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, lot_id, product_id) REFERENCES public.inventory_lots(tenant_id, company_id, id, product_id)');
    // O movimento do razão é conferido pelo gatilho (o razão é só inserção), sem FK, como na F5-C2.
    expect(code(up)).not.toMatch(/REFERENCES public\.inventory_stock_movements/u);
    expect(code(up)).not.toMatch(/REFERENCES public\.\w+\(id\)/u);
  });

  it('idempotência por autor; uma linha do recebimento por devolução; um movimento por linha', () => {
    expect(up).toContain('CREATE UNIQUE INDEX purchase_returns_idempotency_key ON public.purchase_returns USING btree (tenant_id, company_id, created_by, idempotency_key);');
    expect(up).toContain('CONSTRAINT purchase_return_lines_receipt_line_key UNIQUE (tenant_id, company_id, return_id, receipt_line_id)');
    expect(up).toContain('CREATE UNIQUE INDEX purchase_return_lines_movement_key ON public.purchase_return_lines USING btree (tenant_id, company_id, stock_movement_id);');
  });

  it('RLS ENABLE + FORCE, políticas por empresa e GRANT mínimo (UPDATE só nas colunas da confirmação; nada de DELETE)', () => {
    const loop = up.slice(up.indexOf('DO $f5c5_rls$'), up.indexOf('$f5c5_rls$;'));
    for (const table of TABLES) expect(loop, table).toContain(`'${table}'`);
    expect(loop).toContain("'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY'");
    expect(loop).toContain("'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY'");
    expect(loop).toContain("current_setting(''dz23.tenant_id''::text, true)");
    expect(loop).toContain("current_setting(''dz23.company_id''::text, true)");
    expect(loop).toContain("'REVOKE ALL ON TABLE public.%I FROM PUBLIC'");
    expect(loop).toContain("'GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app'");
    expect(up).toMatch(/GRANT UPDATE \(status, value_cents, cost_difference_cents, finance_outcome, abated_cents, supplier_credit_cents, credit_document_id, confirmed_at\)\s+ON TABLE public\.purchase_returns TO dz23_app;/u);
    expect(code(up)).not.toMatch(/GRANT [^;]*\b(DELETE|ALL)\b[^;]*ON TABLE public\.purchase_return/u);
    expect(code(up)).not.toMatch(/GRANT UPDATE[^;]*ON TABLE public\.purchase_return_lines/u);
  });

  it('gatilhos de guarda SECURITY INVOKER com search_path=pg_catalog, dono dz23_migrator, sem PUBLIC; o bloco final confere tudo', () => {
    for (const fn of FUNCTIONS) {
      expect(up, fn).toContain(`CREATE FUNCTION ${fn} RETURNS trigger`);
      expect(up, fn).toContain(`ALTER FUNCTION ${fn} OWNER TO dz23_migrator;`);
      expect(up, fn).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`);
    }
    expect((up.match(/SET search_path TO 'pg_catalog'/gu) ?? []).length).toBe(FUNCTIONS.length);
    const check = up.slice(up.indexOf('DO $f5c5_check$'), up.indexOf('$f5c5_check$;'));
    for (const marker of ['DZ23_F5_DEVOLUCAO_COMPRA_RLS_MISSING', 'DZ23_F5_DEVOLUCAO_COMPRA_POLICY_MISSING', 'DZ23_F5_DEVOLUCAO_COMPRA_PRIVILEGE',
      'DZ23_F5_DEVOLUCAO_COMPRA_TRIGGER_MISSING', 'DZ23_F5_DEVOLUCAO_COMPRA_FUNCTION_UNSAFE', 'DZ23_F5_DEVOLUCAO_COMPRA_FUNCTION_PUBLIC',
      'DZ23_F5_DEVOLUCAO_COMPRA_SECURITY_DEFINER_OWNER']) {
      expect(check, marker).toContain(marker);
    }
    // FIX-O9: um privilégio por chamada (lista com vírgula = "qualquer um").
    expect(code(check)).not.toMatch(/has_(table|any_column|column)_privilege\([^)]*'[A-Z]+\s*,\s*[A-Z]+'/u);
  });

  it('o banco prova a saída: movimento purchase_return desta linha devolvendo o recebimento, quantidade e valor com sinal; não passa do recebido', () => {
    const guard = up.slice(up.indexOf('CREATE FUNCTION dz23_private.purchase_return_line_guard()'), up.indexOf('ALTER FUNCTION dz23_private.purchase_return_line_guard()'));
    expect(guard).toContain("movement.movement_type = 'purchase_return'");
    expect(guard).toContain('movement.returned_movement_id = v_receipt_line.stock_movement_id');
    expect(guard).toContain('movement.quantity = -NEW.qty AND movement.value_cents = -NEW.value_cents');
    expect(guard).toContain('PURCHASE_RETURN_EXCEEDS_RECEIVED');
    expect(guard).toContain('PURCHASE_RETURN_APPEND_ONLY');
    const header = up.slice(up.indexOf('CREATE FUNCTION dz23_private.purchase_return_guard()'), up.indexOf('ALTER FUNCTION dz23_private.purchase_return_guard()'));
    for (const marker of ['PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED', 'PURCHASE_RETURN_RECEIPT_MISMATCH', 'PURCHASE_RETURN_TOTAL_MISMATCH', 'PURCHASE_RETURN_CLOSED',
      'PURCHASE_RETURN_EMPTY', 'PURCHASE_RETURN_APPEND_ONLY']) {
      expect(header, marker).toContain(marker);
    }
  });

  it('down: guarda e mudanças num bloco DO único; recusa fora de transação e com dado; apaga as 2 tabelas e as 2 funções', () => {
    expect(down).toContain(`${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_DOWN_NOT_IN_TRANSACTION'`);
    expect(down.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(down.indexOf(F5_DOWN_MARKER)).toBeLessThan(down.indexOf(F5_DOWN_GUARD));
    expect(down).not.toContain('transaction_timestamp');
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_MIGRATION_ROLE:%'");
    expect(down).toContain('DZ23_F5_DEVOLUCAO_COMPRA_DOWN_HAS_ROWS');
    for (const table of TABLES) expect(down, table).toContain(`DROP TABLE IF EXISTS public.${table};`);
    for (const fn of FUNCTIONS) expect(down, fn).toContain(`DROP FUNCTION IF EXISTS ${fn};`);
    // Um bloco DO só: tudo entre o DO e o fim do bloco.
    const block = down.slice(down.indexOf('DO $f5c5_down$'), down.indexOf('$f5c5_down$;'));
    expect(block).toContain('DROP TABLE IF EXISTS public.purchase_returns;');
    expect((down.match(/\bDO \$/gu) ?? []).length).toBe(1);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
