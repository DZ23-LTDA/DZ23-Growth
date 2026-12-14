import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-C2: conferência estática da migração 20261213000500_f5_recebimentos.sql (e do down). O comportamento no Postgres
 * real (RLS, gatilhos, privilégios, travas, ciclo up → down → up) está em f5-recebimentos.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL('20261213000500_f5_recebimentos.sql', scriptsDir));
const down = read(new URL('down/20261213000500_f5_recebimentos.sql', scriptsDir));

const TABLES = ['purchase_receipts', 'purchase_receipt_lines', 'purchase_receipt_divergences'] as const;
const FUNCTIONS = ['dz23_private.purchase_receipt_guard()', 'dz23_private.purchase_receipt_line_guard()', 'dz23_private.purchase_receipt_divergence_guard()'] as const;

function tableBody(name: string): string {
  const start = up.indexOf(`CREATE TABLE public.${name} (`);
  expect(start, name).toBeGreaterThan(-1);
  return up.slice(start, up.indexOf('\n);', start));
}

const code = (source: string) => source.split('\n').map((line) => line.replace(/--.*$/u, '')).join('\n');

describe('F5-C2: migração dos recebimentos (estática)', () => {
  it('bloco padrão da F5: lock_timeout, papel dz23_migrator, search_path vazio, dependências (compras, razão v2, nota recebida, títulos)', () => {
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_MIGRATION_ROLE:%'");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_DEPENDENCY_MISSING:%'");
    for (const table of ['purchase_orders', 'purchase_order_lines', 'inventory_stock_movements', 'inventory_lots', 'fiscal_received_documents', 'fin_documents']) {
      expect(up, table).toContain(`pg_catalog.to_regclass('public.${table}') IS NULL`);
    }
    expect(up.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('cria as 3 tabelas com escopo e nada destrutivo; não altera tabela existente', () => {
    for (const table of TABLES) {
      const body = tableBody(table);
      expect(body, table).toContain('tenant_id text NOT NULL');
      expect(body, table).toContain('company_id text NOT NULL');
      expect(body, table).toContain(`CONSTRAINT ${table}_scope_check CHECK`);
    }
    const executable = code(up);
    expect(executable).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX|FUNCTION|TRIGGER|POLICY)\b/iu);
    expect(executable).not.toMatch(/\bDELETE\s+FROM\b/iu);
    expect(executable).not.toMatch(/\bALTER\s+TABLE\s+(ONLY\s+)?public\.(?!purchase_receipt|%I)/iu);
    expect(executable).not.toMatch(/\bSECURITY\s+DEFINER\b/iu);
    expect(executable).not.toMatch(/\bON\s+CONFLICT\b(?!\s*\()/iu);
    expect(up.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('estados, reservas da C3/C4, centavos em bigint com CHECK, quantidade numeric(15,3) e fator numeric(10,4)', () => {
    const receipts = tableBody('purchase_receipts');
    expect(receipts).toContain("CHECK (status = ANY (ARRAY['rascunho'::text, 'em_conferencia'::text, 'confirmado'::text, 'cancelado'::text]))");
    expect(receipts).toContain('received_fiscal_document_id uuid');
    expect(receipts).toContain('payable_document_id uuid');
    for (const column of ['freight_cents', 'insurance_cents', 'other_cents', 'discount_cents', 'goods_cents', 'total_cost_cents']) {
      expect(receipts, column).toMatch(new RegExp(`\\b${column} bigint\\b`, 'u'));
    }
    const lines = tableBody('purchase_receipt_lines');
    expect(lines).toContain('qty numeric(15,3) NOT NULL');
    expect(lines).toContain('stock_qty numeric(15,3) NOT NULL');
    expect(lines).toContain('conversion_factor numeric(10,4) NOT NULL');
    expect(lines).toContain('cost_cents bigint NOT NULL');
    expect(lines).toContain('CONSTRAINT purchase_receipt_lines_product_check CHECK (product_cents = (');
    expect(code(up)).not.toMatch(/\b(real|double precision|float\d?)\b/iu);
    const divergences = tableBody('purchase_receipt_divergences');
    expect(divergences).toContain("'quantidade_a_mais'::text, 'quantidade_a_menos'::text, 'preco_diferente'::text, 'item_nao_pedido'::text");
    expect(divergences).toContain("CHECK (blocking = (kind <> 'quantidade_a_menos'::text))");
  });

  it('FK compostas: pedido e linha do pedido, pessoa, depósito, unidade, catálogo, título e lote (com o produto)', () => {
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, purchase_order_id) REFERENCES public.purchase_orders(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, order_line_id) REFERENCES public.purchase_order_lines(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, supplier_party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations(tenant_id, company_id, id)');
    // A nota recebida (F4) tem tenant/company em uuid: sem FK aqui; a C3 liga com FK em purchase_xml_entries.
    expect(code(up)).not.toMatch(/REFERENCES public\.fiscal_received_documents/u);
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, payable_document_id) REFERENCES public.fin_documents(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, lot_id, product_id) REFERENCES public.inventory_lots(tenant_id, company_id, id, product_id)');
    // O movimento do razão é conferido pelo gatilho (o razão é só inserção), sem FK: o down/ da F5-B1 não passa a depender desta.
    expect(code(up)).not.toMatch(/REFERENCES public\.inventory_stock_movements/u);
    expect(code(up)).not.toMatch(/REFERENCES public\.\w+\(id\)/u);
  });

  it('idempotência por autor; um movimento por linha; uma divergência por linha e tipo', () => {
    expect(up).toContain('CREATE UNIQUE INDEX purchase_receipts_idempotency_key ON public.purchase_receipts USING btree (tenant_id, company_id, created_by, idempotency_key);');
    expect(up).toContain('CREATE UNIQUE INDEX purchase_receipt_lines_movement_key ON public.purchase_receipt_lines USING btree (tenant_id, company_id, stock_movement_id) WHERE (stock_movement_id IS NOT NULL);');
    expect(up).toContain('CONSTRAINT purchase_receipt_divergences_line_kind_key UNIQUE (tenant_id, company_id, receipt_id, receipt_line_id, kind)');
  });

  it('RLS ENABLE + FORCE, políticas por empresa (SELECT/INSERT/UPDATE/DELETE onde há) e GRANT mínimo por coluna', () => {
    const loop = up.slice(up.indexOf('DO $f5c2_rls$'), up.indexOf('$f5c2_rls$;'));
    for (const table of TABLES) expect(loop, table).toContain(`'${table}'`);
    expect(loop).toContain("'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY'");
    expect(loop).toContain("'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY'");
    expect(loop).toContain("current_setting(''dz23.tenant_id''::text, true)");
    expect(loop).toContain("current_setting(''dz23.company_id''::text, true)");
    expect(loop).toContain("'REVOKE ALL ON TABLE public.%I FROM PUBLIC'");
    expect(loop).toContain("'GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app'");
    expect(up).toMatch(/GRANT UPDATE \(status, [^)]*payable_document_id[^)]*\) ON TABLE public\.purchase_receipts TO dz23_app;/u);
    expect(up).toContain('GRANT UPDATE (stock_movement_id, lot_id, updated_by) ON TABLE public.purchase_receipt_lines TO dz23_app;');
    expect(up).toContain('GRANT UPDATE (accepted_at, accepted_by) ON TABLE public.purchase_receipt_divergences TO dz23_app;');
    expect(up).toContain('GRANT DELETE ON TABLE public.purchase_receipt_lines TO dz23_app;');
    expect(up).toContain('GRANT DELETE ON TABLE public.purchase_receipt_divergences TO dz23_app;');
    expect(up).not.toMatch(/GRANT (ALL|DELETE) ON TABLE public\.purchase_receipts\b/u);
  });

  it('gatilhos de guarda SECURITY INVOKER com search_path=pg_catalog, dono dz23_migrator, sem PUBLIC; o bloco final confere tudo', () => {
    for (const fn of FUNCTIONS) {
      expect(up, fn).toContain(`CREATE FUNCTION ${fn} RETURNS trigger`);
      expect(up, fn).toContain(`ALTER FUNCTION ${fn} OWNER TO dz23_migrator;`);
      expect(up, fn).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`);
    }
    expect((up.match(/SET search_path TO 'pg_catalog'/gu) ?? []).length).toBe(FUNCTIONS.length);
    const check = up.slice(up.indexOf('DO $f5c2_check$'), up.indexOf('$f5c2_check$;'));
    for (const marker of ['DZ23_F5_RECEBIMENTOS_RLS_MISSING', 'DZ23_F5_RECEBIMENTOS_POLICY_MISSING', 'DZ23_F5_RECEBIMENTOS_PRIVILEGE', 'DZ23_F5_RECEBIMENTOS_TRIGGER_MISSING',
      'DZ23_F5_RECEBIMENTOS_FUNCTION_UNSAFE', 'DZ23_F5_RECEBIMENTOS_FUNCTION_PUBLIC', 'DZ23_F5_RECEBIMENTOS_SECURITY_DEFINER_OWNER']) {
      expect(check, marker).toContain(marker);
    }
    // FIX-O9: um privilégio por chamada (lista com vírgula = "qualquer um").
    expect(code(check)).not.toMatch(/has_(table|any_column|column)_privilege\([^)]*'[A-Z]+\s*,\s*[A-Z]+'/u);
  });

  it('o banco prova a entrada: confirmado exige movimento de cada linha igual ao custo e à quantidade, e divergência que pede aceite aceita', () => {
    const guard = up.slice(up.indexOf('CREATE FUNCTION dz23_private.purchase_receipt_line_guard()'), up.indexOf('ALTER FUNCTION dz23_private.purchase_receipt_line_guard()'));
    expect(guard).toContain("movement.movement_type = 'purchase_receipt'");
    expect(guard).toContain('movement.quantity = NEW.stock_qty');
    expect(guard).toContain('movement.value_cents = NEW.cost_cents');
    const receipt = up.slice(up.indexOf('CREATE FUNCTION dz23_private.purchase_receipt_guard()'), up.indexOf('ALTER FUNCTION dz23_private.purchase_receipt_guard()'));
    expect(receipt).toContain('PURCHASE_RECEIPT_NOT_POSTED');
    expect(receipt).toContain('PURCHASE_DIVERGENCE_NOT_ACCEPTED');
    expect(receipt).toContain('PURCHASE_RECEIPT_TOTAL_MISMATCH');
  });

  it('down: recusa fora de transação e com dado; apaga as 3 tabelas e as 3 funções; volta o search_path', () => {
    expect(down).toContain('DZ23_F5_RECEBIMENTOS_DOWN_NOT_IN_TRANSACTION');
    // Junção O3: guarda do FIX-F5-O2 (marcador da transação antes, condição no primeiro DO; sem relógio).
    expect(down).toContain(`${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_DOWN_NOT_IN_TRANSACTION'`);
    expect(down.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(down.indexOf(F5_DOWN_MARKER)).toBeLessThan(down.indexOf(F5_DOWN_GUARD));
    expect(down).not.toContain('transaction_timestamp');
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_MIGRATION_ROLE:%'");
    expect(down).toContain('DZ23_F5_RECEBIMENTOS_DOWN_HAS_ROWS');
    // FIX-F5-O3 (B8): com IF EXISTS, como os outros downs das ondas 2 e 3.
    for (const table of TABLES) expect(down, table).toContain(`DROP TABLE IF EXISTS public.${table};`);
    for (const fn of FUNCTIONS) expect(down, fn).toContain(`DROP FUNCTION IF EXISTS ${fn};`);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
