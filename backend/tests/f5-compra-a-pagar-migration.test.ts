import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FINANCE_ORIGINS, PURCHASE_FINANCE_ORIGINS } from '../shared/src/finance.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-C4: conferência estática da migração 20261213000800_f5_compra_a_pagar_e_custo.sql (e do down). O comportamento no
 * Postgres real (índice único da compra, gatilho do último custo, alertas só-inserção, RLS, corrida F4 × C4, ciclo
 * up → down → up) está em f5-compra-a-pagar.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL('20261213000800_f5_compra_a_pagar_e_custo.sql', scriptsDir));
const down = read(new URL('down/20261213000800_f5_compra_a_pagar_e_custo.sql', scriptsDir));
const list = (values: readonly string[]) => `ARRAY[${values.map((value) => `'${value}'::text`).join(', ')}]`;
const code = (source: string) => source.split('\n').map((line) => line.replace(/--.*$/u, '')).join('\n');
const FUNCTIONS = ['dz23_private.catalog_last_purchase_guard()', 'dz23_private.purchase_cost_alert_append_only()', 'dz23_private.purchase_cost_alert_guard()'] as const;

describe('F5-C4: migração da conta a pagar do recebimento e do último custo (estática)', () => {
  it('bloco padrão da F5: lock_timeout, papel dz23_migrator, search_path vazio, dependências', () => {
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_MIGRATION_ROLE:%'");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_DEPENDENCY_MISSING:%'");
    for (const object of ['fin_documents', 'fin_documents_received_payable_key', 'fiscal_received_documents', 'purchase_receipts', 'purchase_receipt_lines', 'catalog_items',
      'catalog_item_variants']) {
      expect(up, object).toContain(`pg_catalog.to_regclass('public.${object}') IS NULL`);
    }
    expect(up.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it("origem 'compra' no fim do CHECK do título = FINANCE_ORIGINS do TypeScript, na mesma ordem; referência uuid obrigatória; uma conta por recebimento", () => {
    expect(FINANCE_ORIGINS.slice(-1)).toEqual([...PURCHASE_FINANCE_ORIGINS]);
    expect(up).toContain(`ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (${list(FINANCE_ORIGINS)}))`);
    expect(up).toContain("ADD CONSTRAINT fin_documents_purchase_ref_check CHECK ((origin <> 'compra'::text)");
    expect(up).toContain("CREATE UNIQUE INDEX fin_documents_purchase_receipt_payable_key ON public.fin_documents USING btree (tenant_id, company_id, origin_ref) WHERE (origin = 'compra'::text);");
    // O CHECK fiscal da F4 não muda (o da compra é próprio).
    expect(code(up)).not.toContain('fin_documents_fiscal_ref_check CHECK');
  });

  it('nada destrutivo: só troca o CHECK de origem (expand) e acrescenta colunas, CHECKs, índice, tabela e gatilhos', () => {
    const executable = code(up);
    expect(executable).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX|FUNCTION|TRIGGER|POLICY)\b/iu);
    expect(executable).not.toMatch(/\bDELETE\s+FROM\b|\bUPDATE\s+public\./iu);
    expect([...executable.matchAll(/\bDROP\s+CONSTRAINT\s+(\w+)/giu)].map((match) => match[1])).toEqual(['fin_documents_origin_check']);
    const altered = [...executable.matchAll(/\bALTER\s+TABLE\s+(?:ONLY\s+)?public\.(\w+)/giu)].map((match) => match[1]);
    expect([...new Set(altered)].sort()).toEqual(['catalog_item_variants', 'catalog_items', 'fin_documents', 'purchase_cost_alerts']);
    expect(executable).not.toMatch(/\bSECURITY\s+DEFINER\b/iu);
    expect(executable).not.toMatch(/\bON\s+CONFLICT\b(?!\s*\()/iu);
    expect(executable).not.toMatch(/\b(real|double precision|float\d?|numeric)\b/iu);
    expect(up.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('último custo: três colunas juntas ou nenhuma, centavos ≥ 0; gatilho de guarda no item e na variação', () => {
    for (const table of ['catalog_items', 'catalog_item_variants']) {
      expect(up, table).toContain(`ALTER TABLE public.${table} ADD COLUMN last_purchase_cost_cents bigint;`);
      expect(up, table).toContain(`ALTER TABLE public.${table} ADD COLUMN last_purchase_at timestamp with time zone;`);
      expect(up, table).toContain(`ALTER TABLE public.${table} ADD COLUMN last_purchase_receipt_id uuid;`);
      expect(up, table).toContain(`ADD CONSTRAINT ${table}_last_purchase_check CHECK (((last_purchase_cost_cents IS NULL) AND (last_purchase_at IS NULL) AND (last_purchase_receipt_id IS NULL))`);
      expect(up, table).toContain(`ON public.${table}\n  FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_last_purchase_guard();`);
      // A-04 (triagem O5): o gatilho vale no INSERT também (o cabeçalho promete recusar o custo na variação; sem o INSERT só o
      // CHECK dos três juntos valia).
      expect(up, table).toMatch(new RegExp(`CREATE TRIGGER trg_${table}_last_purchase_guard BEFORE INSERT OR UPDATE OF last_purchase_cost_cents, last_purchase_at, `
        + `last_purchase_receipt_id ON public\\.${table}\\n`, 'u'));
    }
    expect(code(up)).not.toMatch(/CREATE TRIGGER trg_catalog_\w+_last_purchase_guard BEFORE UPDATE OF/u);
    const guard = up.slice(up.indexOf('CREATE FUNCTION dz23_private.catalog_last_purchase_guard()'), up.indexOf('ALTER FUNCTION dz23_private.catalog_last_purchase_guard()'));
    for (const marker of ['CATALOG_LAST_PURCHASE_VARIANT', 'CATALOG_LAST_PURCHASE_INVALID', 'CATALOG_LAST_PURCHASE_REGRESSION', 'CATALOG_LAST_PURCHASE_RECEIPT_INVALID']) {
      expect(guard, marker).toContain(marker);
    }
    expect(guard).toContain("receipt.status = 'confirmado' AND receipt.created_at = NEW.last_purchase_at AND line.product_id = NEW.id");
    expect(guard).toContain('NEW.last_purchase_at <= OLD.last_purchase_at');
    // No INSERT não há OLD: o ramo do INSERT vem antes de qualquer leitura de OLD.
    expect(guard).toContain("TG_OP = 'INSERT'");
    expect(guard.indexOf("TG_OP = 'INSERT'")).toBeLessThan(guard.indexOf('OLD.'));
  });

  it('alertas: um por recebimento e produto, FK compostas, >10 % no banco, RLS ENABLE + FORCE, GRANT mínimo, só inserção', () => {
    const body = up.slice(up.indexOf('CREATE TABLE public.purchase_cost_alerts ('), up.indexOf('\n);', up.indexOf('CREATE TABLE public.purchase_cost_alerts (')));
    expect(body).toContain('CONSTRAINT purchase_cost_alerts_receipt_product_key UNIQUE (tenant_id, company_id, receipt_id, product_id)');
    expect(body).toContain('FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items(tenant_id, company_id, id)');
    expect(body).toContain('FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES public.purchase_receipts(tenant_id, company_id, id)');
    expect(body).toContain('CHECK (previous_cost_cents > 0 AND new_cost_cents * 100 > previous_cost_cents * 110)');
    expect(body).toContain('tenant_id text NOT NULL');
    expect(code(up)).not.toMatch(/REFERENCES public\.\w+\(id\)/u);
    expect(up).toContain('ALTER TABLE public.purchase_cost_alerts ENABLE ROW LEVEL SECURITY;');
    expect(up).toContain('ALTER TABLE public.purchase_cost_alerts FORCE ROW LEVEL SECURITY;');
    expect(up).toContain("USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))");
    expect(up).toContain('REVOKE ALL ON TABLE public.purchase_cost_alerts FROM PUBLIC;');
    expect(up).toContain('GRANT SELECT, INSERT ON TABLE public.purchase_cost_alerts TO dz23_app;');
    expect(up).not.toMatch(/GRANT (ALL|UPDATE|DELETE)\b[^;]*purchase_cost_alerts/u);
    expect(up).toContain('CREATE TRIGGER trg_purchase_cost_alerts_append_only BEFORE UPDATE OR DELETE ON public.purchase_cost_alerts');
    expect(up).toContain('CREATE TRIGGER trg_purchase_cost_alerts_guard BEFORE INSERT ON public.purchase_cost_alerts');
  });

  it('funções SECURITY INVOKER com search_path=pg_catalog, dono dz23_migrator, sem PUBLIC; o bloco final confere tudo', () => {
    for (const fn of FUNCTIONS) {
      expect(up, fn).toContain(`CREATE FUNCTION ${fn} RETURNS trigger`);
      expect(up, fn).toContain(`ALTER FUNCTION ${fn} OWNER TO dz23_migrator;`);
      expect(up, fn).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`);
    }
    expect((up.match(/SET search_path TO 'pg_catalog'/gu) ?? []).length).toBe(FUNCTIONS.length);
    const check = up.slice(up.indexOf('DO $f5c4_check$'), up.indexOf('$f5c4_check$;'));
    for (const marker of ['DZ23_F5_COMPRA_A_PAGAR_CONSTRAINT_MISSING', 'DZ23_F5_COMPRA_A_PAGAR_INDEX_MISSING', 'DZ23_F5_COMPRA_A_PAGAR_COLUMN_MISSING', 'DZ23_F5_COMPRA_A_PAGAR_RLS_MISSING',
      'DZ23_F5_COMPRA_A_PAGAR_POLICY_MISSING', 'DZ23_F5_COMPRA_A_PAGAR_PRIVILEGE', 'DZ23_F5_COMPRA_A_PAGAR_TRIGGER_MISSING', 'DZ23_F5_COMPRA_A_PAGAR_FUNCTION_UNSAFE',
      'DZ23_F5_COMPRA_A_PAGAR_FUNCTION_PUBLIC', 'DZ23_F5_COMPRA_A_PAGAR_SECURITY_DEFINER_OWNER']) {
      expect(check, marker).toContain(marker);
    }
    expect(code(check)).not.toMatch(/has_(table|any_column|column)_privilege\([^)]*'[A-Z]+\s*,\s*[A-Z]+'/u);
  });

  it('down: recusa fora de transação e com dado; tudo no MESMO DO da guarda; volta o CHECK de origem da F4 (sem compra)', () => {
    expect(down).toContain(`${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_DOWN_NOT_IN_TRANSACTION'`);
    expect(down.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(down.indexOf(F5_DOWN_MARKER)).toBeLessThan(down.indexOf(F5_DOWN_GUARD));
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_MIGRATION_ROLE:%'");
    expect(down).toContain('DZ23_F5_COMPRA_A_PAGAR_DOWN_HAS_ROWS');
    expect(down).toContain("WHERE document.origin = 'compra'");
    expect(down).toContain('DROP TABLE IF EXISTS public.purchase_cost_alerts;');
    for (const fn of FUNCTIONS) expect(down, fn).toContain(`DROP FUNCTION IF EXISTS ${fn};`);
    for (const table of ['catalog_items', 'catalog_item_variants']) {
      for (const column of ['last_purchase_cost_cents', 'last_purchase_at', 'last_purchase_receipt_id']) expect(down).toContain(`ALTER TABLE public.${table} DROP COLUMN IF EXISTS ${column};`);
    }
    expect(down).toContain('DROP INDEX IF EXISTS public.fin_documents_purchase_receipt_payable_key;');
    expect(down).toContain(`ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (${list(FINANCE_ORIGINS.filter((origin) => origin !== 'compra'))}))`);
    expect(down).not.toMatch(/DROP (?:TABLE|FUNCTION|INDEX|TRIGGER) (?!IF EXISTS)/u);
    // A guarda e as mudanças no MESMO bloco DO (o END final fecha o DO depois do último ALTER).
    const block = down.slice(down.indexOf('DO $f5c4_down$'), down.indexOf('$f5c4_down$;'));
    expect(block).toContain('DROP TABLE IF EXISTS public.purchase_cost_alerts;');
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
