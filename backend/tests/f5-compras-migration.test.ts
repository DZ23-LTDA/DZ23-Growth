import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-C1: conferência estática da migração 20261213000250_f5_compras.sql (e do down). O comportamento no Postgres real
 * (RLS, gatilhos, privilégios, ciclo up → down → up) está em f5-compras.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
/** Arquivo que some FALHA o teste (FIX-F5-O1: antes virava '' e a conferência podia passar no vazio). */
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL('20261213000250_f5_compras.sql', scriptsDir));
const down = read(new URL('down/20261213000250_f5_compras.sql', scriptsDir));

const TABLES = ['purchase_sequences', 'purchase_approval_rules', 'purchase_quotations', 'purchase_quotation_items', 'purchase_quotation_suppliers',
  'purchase_quotation_proposals', 'purchase_orders', 'purchase_order_lines', 'purchase_order_events'] as const;

function tableBody(name: string): string {
  const start = up.indexOf(`CREATE TABLE public.${name} (`);
  expect(start, name).toBeGreaterThan(-1);
  return up.slice(start, up.indexOf('\n);', start));
}

/** Sem comentários: as regras valem para o SQL executado, não para o texto explicativo. */
const code = (source: string) => source.split('\n').map((line) => line.replace(/--.*$/u, '')).join('\n');

describe('F5-C1: migração de compras (estática)', () => {
  it('existe com o par em down/ e o bloco padrão da F5: lock_timeout, papel dz23_migrator, search_path vazio, dependências', () => {
    expect(up.length).toBeGreaterThan(1000);
    expect(down.length).toBeGreaterThan(100);
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_COMPRAS_MIGRATION_ROLE:%'");
    expect(up).toContain("pg_catalog.to_regclass('public.inventory_locations') IS NULL");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_COMPRAS_DEPENDENCY_MISSING:%'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F5_COMPRAS_MIGRATION_ROLE:%'");
    expect(up.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('cria as 9 tabelas com escopo (tenant_id, company_id) e nomes qualificados; nada destrutivo em tabela existente', () => {
    for (const table of TABLES) {
      const body = tableBody(table);
      expect(body, table).toContain('tenant_id text NOT NULL');
      expect(body, table).toContain('company_id text NOT NULL');
      expect(body, table).toContain(`CONSTRAINT ${table}_scope_check CHECK`);
    }
    const executable = code(up);
    expect(executable).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX|FUNCTION|TRIGGER|POLICY)\b/iu);
    expect(executable).not.toMatch(/\bDELETE\s+FROM\b/iu);
    expect(executable).not.toMatch(/^\s*TRUNCATE\b/imu);
    // O laço de RLS usa `public.%I` com a lista das 9 tabelas novas (conferida no teste de RLS abaixo).
    expect(executable).not.toMatch(/\bALTER\s+TABLE\s+(ONLY\s+)?public\.(?!purchase_|%I)/iu);
    expect(executable).not.toMatch(/\bSECURITY\s+DEFINER\b/iu);
    expect(up.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('dinheiro em bigint de centavos com CHECK; quantidade numeric(15,3) > 0; fator numeric(10,4) > 0; totais conferidos pelo banco', () => {
    const lines = tableBody('purchase_order_lines');
    expect(lines).toContain('qty numeric(15,3) NOT NULL');
    expect(lines).toContain('received_qty numeric(15,3) DEFAULT 0 NOT NULL');
    expect(lines).toContain('conversion_factor numeric(10,4) NOT NULL');
    expect(lines).toContain('CHECK (qty > (0)::numeric)');
    expect(lines).toContain('CHECK (received_qty >= (0)::numeric)');
    expect(lines).toContain('CHECK (conversion_factor > (0)::numeric)');
    expect(lines).toContain('CONSTRAINT purchase_order_lines_total_check CHECK (line_total_cents = (');
    const orders = tableBody('purchase_orders');
    for (const column of ['goods_cents', 'freight_cents', 'insurance_cents', 'other_cents', 'discount_cents', 'total_cents']) {
      expect(orders, column).toMatch(new RegExp(`\\b${column} bigint\\b`, 'u'));
    }
    expect(orders).toContain('CHECK (total_cents = goods_cents + freight_cents + insurance_cents + other_cents - discount_cents)');
    expect(orders).toContain('version integer DEFAULT 1 NOT NULL');
    expect(orders).toContain('legacy_source text');
    expect(tableBody('purchase_quotation_proposals')).toContain('unit_price_cents bigint NOT NULL');
    expect(tableBody('purchase_approval_rules')).toContain('min_total_cents bigint NOT NULL');
    expect(code(up)).not.toMatch(/\b(real|double precision|float\d?)\b/iu);
    expect(code(up)).not.toMatch(/numeric\(14,2\)/u);
  });

  it('FK compostas para pessoas, catálogo, unidades, depósitos (F5-B1) e as tabelas da compra', () => {
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, supplier_party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations(tenant_id, company_id, id)');
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, order_id) REFERENCES public.purchase_orders(tenant_id, company_id, id)');
    expect(up).toContain('REFERENCES public.purchase_quotation_suppliers(tenant_id, company_id, quotation_id, supplier_party_id)');
    expect(up).toContain('REFERENCES public.purchase_quotation_items(tenant_id, company_id, quotation_id, product_id)');
    expect(code(up)).not.toMatch(/REFERENCES public\.\w+\(id\)/u);
  });

  it('idempotência e numeração por índice único; um pedido por fornecedor por cotação', () => {
    // FIX-F5-O1: a chave é de quem envia (empresa, autor, chave): a chave de outra pessoa não revela o registro dela.
    expect(up).toContain('CREATE UNIQUE INDEX purchase_orders_idempotency_key ON public.purchase_orders USING btree (tenant_id, company_id, created_by, idempotency_key) WHERE (idempotency_key IS NOT NULL);');
    expect(up).toContain('CREATE UNIQUE INDEX purchase_orders_quotation_supplier_key ON public.purchase_orders USING btree (tenant_id, company_id, quotation_id, supplier_party_id) WHERE (quotation_id IS NOT NULL);');
    expect(up).toContain('CONSTRAINT purchase_orders_number_key UNIQUE (tenant_id, company_id, number)');
    expect(up).toContain('CONSTRAINT purchase_quotations_idempotency_key UNIQUE (tenant_id, company_id, created_by, idempotency_key)');
    expect(up).toContain("CONSTRAINT purchase_sequences_kind_check CHECK (kind = ANY (ARRAY['pedido_compra'::text]))");
    expect(up).toContain('EXECUTE FUNCTION dz23_private.document_sequences_guard()');
  });

  it('RLS ENABLE + FORCE com políticas por dz23.tenant_id/dz23.company_id, REVOKE de PUBLIC e GRANT mínimo, para as 9 tabelas', () => {
    const loop = up.slice(up.indexOf('DO $f5c1_rls$'), up.indexOf('$f5c1_rls$;'));
    for (const table of TABLES) expect(loop, table).toContain(`'${table}'`);
    expect(loop).toContain("'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY'");
    expect(loop).toContain("'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY'");
    expect(loop).toContain("current_setting(''dz23.tenant_id''::text, true)");
    expect(loop).toContain("current_setting(''dz23.company_id''::text, true)");
    expect(loop).toContain("'REVOKE ALL ON TABLE public.%I FROM PUBLIC'");
    expect(loop).toContain("'GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app'");
    expect(up).toContain('GRANT DELETE ON TABLE public.purchase_quotation_proposals TO dz23_app;');
    expect(up).toContain('GRANT DELETE ON TABLE public.purchase_order_lines TO dz23_app;');
    expect(up).toContain('GRANT UPDATE (received_qty, updated_by) ON TABLE public.purchase_order_lines TO dz23_app;');
    expect(up).not.toMatch(/GRANT (ALL|UPDATE|DELETE) ON TABLE public\.purchase_order_events/u);
  });

  it('FIX-F5-O1: políticas de ESCRITA (não só SELECT) por empresa, com a lista exata de tabelas por comando, e o bloco final confere as mesmas', () => {
    const loop = up.slice(up.indexOf('DO $f5c1_rls$'), up.indexOf('$f5c1_rls$;'));
    const scope = "v_scope constant text := '(tenant_id = pg_catalog.current_setting(''dz23.tenant_id''::text, true)) AND (company_id = pg_catalog.current_setting(''dz23.company_id''::text, true))';";
    expect(loop).toContain(scope);
    // INSERT com WITH CHECK do escopo em TODAS as 9 tabelas (dentro do laço, sem IF).
    expect(loop).toContain("EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR INSERT TO dz23_app WITH CHECK (%s)', v_table || '_app_insert', v_table, v_scope);");
    // UPDATE com USING e WITH CHECK do escopo, só nas 6 tabelas que a API altera.
    const updateTables = "IF v_table IN ('purchase_sequences', 'purchase_approval_rules', 'purchase_quotations', 'purchase_quotation_suppliers', 'purchase_orders', 'purchase_order_lines') THEN";
    expect(loop).toContain(`${updateTables}\n      EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR UPDATE TO dz23_app USING (%s) WITH CHECK (%s)', v_table || '_app_update', v_table, v_scope, v_scope);`);
    // DELETE com USING do escopo, só nas propostas e nas linhas do pedido em rascunho.
    const deleteTables = "IF v_table IN ('purchase_quotation_proposals', 'purchase_order_lines') THEN";
    expect(loop).toContain(`${deleteTables}\n      EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR DELETE TO dz23_app USING (%s)', v_table || '_app_delete', v_table, v_scope);`);
    // Nenhuma política de escrita sem escopo (USING true só para o migrador) e nenhuma FOR ALL para o app.
    expect(code(loop).match(/USING \(true\)/gu)).toHaveLength(1);
    expect(loop).toContain("'CREATE POLICY %I ON public.%I TO dz23_migrator USING (true) WITH CHECK (true)'");
    expect(code(loop)).not.toMatch(/FOR ALL TO dz23_app/u);
    expect(code(up).match(/CREATE POLICY/gu)).toHaveLength(5);
    // O bloco final exige exatamente as mesmas políticas (e nenhuma a mais) por tabela.
    const check = up.slice(up.indexOf('DO $f5c1_check$'));
    expect(check).toContain(`${updateTables}\n      v_policies := v_policies || (v_table || '_app_update');`);
    expect(check).toContain(`${deleteTables}\n      v_policies := v_policies || (v_table || '_app_delete');`);
    expect(check).toContain("AND NOT (p.polname = ANY (v_policies))) THEN");
  });

  it('FIX-F5-O1: número do pedido = PC- + sequência com 6 dígitos ou mais; chave 16–128; origem legada só pelo migrador; aprovação nos dois sentidos', () => {
    const orders = tableBody('purchase_orders');
    expect(orders).toContain("CONSTRAINT purchase_orders_number_check CHECK (sequence_number > 0 AND number = ('PC-'::text || CASE WHEN pg_catalog.length((sequence_number)::text) >= 6 THEN (sequence_number)::text ELSE pg_catalog.lpad((sequence_number)::text, 6, '0'::text) END))");
    expect(orders).toContain('AND (idempotency_key IS NULL OR pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128)');
    expect(orders).not.toContain('BETWEEN 16 AND 200');
    expect(orders).toContain("CONSTRAINT purchase_orders_approved_check CHECK (((approved_at IS NULL) = (approved_by IS NULL))");
    expect(orders).toContain("AND ((status <> ALL (ARRAY['aprovado'::text, 'parcialmente_recebido'::text, 'recebido'::text])) OR approved_at IS NOT NULL)");
    expect(orders).toContain("AND ((status <> ALL (ARRAY['rascunho'::text, 'aguardando_aprovacao'::text])) OR approved_at IS NULL))");
    const guard = up.slice(up.indexOf('CREATE FUNCTION dz23_private.purchase_order_guard()'), up.indexOf('ALTER FUNCTION dz23_private.purchase_order_guard()'));
    expect(guard).toContain("IF NEW.legacy_source IS NOT NULL AND CURRENT_USER <> 'dz23_migrator' THEN");
    expect(guard).toContain("RAISE EXCEPTION 'PURCHASE_ORDER_LEGACY_SOURCE_FORBIDDEN'");
  });

  it('FIX-F5-O1: o down recusa fora de transação explícita ANTES de mudar qualquer coisa', () => {
    // FIX-F5-O2 (item 9): guarda sem relógio (marcador da transação antes, condição no primeiro DO).
    expect(down).toContain(F5_DOWN_GUARD);
    expect(down).not.toContain('transaction_timestamp');
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F5_COMPRAS_DOWN_NOT_IN_TRANSACTION'");
    const guardAt = down.indexOf("RAISE EXCEPTION 'DZ23_F5_COMPRAS_DOWN_NOT_IN_TRANSACTION'");
    expect(guardAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(down.indexOf("RAISE EXCEPTION 'DZ23_F5_COMPRAS_DOWN_HAS_ROWS:%'"));
    expect(guardAt).toBeLessThan(down.indexOf('DROP TABLE'));
    // A recusa está no PRIMEIRO bloco DO do arquivo (antes dele só SET LOCAL, o search_path e o marcador da transação).
    const firstDo = down.indexOf('DO $');
    expect(firstDo).toBeGreaterThan(-1);
    expect(guardAt).toBeGreaterThan(firstDo);
    expect(guardAt).toBeLessThan(down.indexOf('$;', firstDo));
    expect(code(down.slice(0, firstDo)).trim().split('\n').filter((line) => line.trim() !== ''))
      .toEqual(["SET LOCAL lock_timeout = '5s';", 'SET LOCAL client_min_messages = warning;', "SELECT pg_catalog.set_config('search_path', '', true);", F5_DOWN_MARKER]);
  });

  it('histórico só inserção (fin_reject_mutation para UPDATE/DELETE e TRUNCATE) e gatilhos de guarda com dono e search_path fixos', () => {
    expect(up).toContain('CREATE TRIGGER trg_purchase_order_events_append_only BEFORE UPDATE OR DELETE ON public.purchase_order_events FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();');
    expect(up).toContain('CREATE TRIGGER trg_purchase_order_events_no_truncate BEFORE TRUNCATE ON public.purchase_order_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();');
    for (const fn of ['purchase_order_guard', 'purchase_order_line_guard', 'purchase_quotation_guard', 'purchase_approval_rule_guard']) {
      expect(up, fn).toContain(`CREATE FUNCTION dz23_private.${fn}() RETURNS trigger`);
      expect(up, fn).toContain(`ALTER FUNCTION dz23_private.${fn}() OWNER TO dz23_migrator;`);
      expect(up, fn).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn}() FROM PUBLIC;`);
    }
    expect(up.match(/SET search_path TO 'pg_catalog'/gu)).toHaveLength(4);
    // A transição permitida do pedido é a mesma lista do serviço (order-state.ts).
    expect(up).toContain("('rascunho', 'aguardando_aprovacao'), ('rascunho', 'cancelado'),");
    expect(up).toContain("('parcialmente_recebido', 'recebido'))) THEN");
  });

  it('o bloco final confere RLS, políticas, privilégios, gatilhos, funções e o dono de toda SECURITY DEFINER', () => {
    const check = up.slice(up.indexOf('DO $f5c1_check$'));
    for (const marker of ['DZ23_F5_COMPRAS_RLS_MISSING', 'DZ23_F5_COMPRAS_POLICY_MISSING', 'DZ23_F5_COMPRAS_PRIVILEGE', 'DZ23_F5_COMPRAS_TRIGGER_MISSING',
      'DZ23_F5_COMPRAS_FUNCTION_UNSAFE', 'DZ23_F5_COMPRAS_FUNCTION_PUBLIC', 'DZ23_F5_COMPRAS_SECURITY_DEFINER_OWNER']) {
      expect(check, marker).toContain(marker);
    }
  });

  it('o down desfaz tudo o que o up criou (tabelas na ordem das dependências e as 4 funções) e não toca nas funções reaproveitadas', () => {
    const drops = [...code(down).matchAll(/DROP TABLE public\.(\w+);/gu)].map((match) => match[1]);
    expect(drops).toEqual(['purchase_order_events', 'purchase_order_lines', 'purchase_orders', 'purchase_quotation_proposals', 'purchase_quotation_suppliers',
      'purchase_quotation_items', 'purchase_quotations', 'purchase_approval_rules', 'purchase_sequences']);
    for (const fn of ['purchase_order_guard', 'purchase_order_line_guard', 'purchase_quotation_guard', 'purchase_approval_rule_guard']) {
      expect(down, fn).toContain(`DROP FUNCTION dz23_private.${fn}();`);
    }
    // Down que apaga tabela recusa quando há dado (F3-DOWNS): a recusa vem antes do primeiro DROP.
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F5_COMPRAS_DOWN_HAS_ROWS:%'");
    expect(down.indexOf('DZ23_F5_COMPRAS_DOWN_HAS_ROWS')).toBeLessThan(down.indexOf('DROP TABLE'));
    expect(code(down)).not.toContain('document_sequences_guard');
    expect(code(down)).not.toContain('fin_reject_mutation');
  });
});
