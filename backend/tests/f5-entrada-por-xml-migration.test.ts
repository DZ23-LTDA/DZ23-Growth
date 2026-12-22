import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-C3: conferência estática da migração 20261213000700_f5_entrada_por_xml.sql (e do down). O comportamento no Postgres
 * real (RLS, gatilhos, índices únicos, FK para a nota recebida, semeio, ciclo up → down → up) está em
 * f5-entrada-por-xml.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL('20261213000700_f5_entrada_por_xml.sql', scriptsDir));
const down = read(new URL('down/20261213000700_f5_entrada_por_xml.sql', scriptsDir));

const TABLES = ['purchase_xml_entries', 'purchase_supplier_product_links'] as const;
const FUNCTIONS = ['dz23_private.purchase_xml_append_only()', 'dz23_private.purchase_receipt_line_xml_guard()', 'dz23_private.purchase_receipt_xml_entry_required()',
  'dz23_private.purchase_xml_entry_guard()'] as const;

function tableBody(name: string): string {
  const start = up.indexOf(`CREATE TABLE public.${name} (`);
  expect(start, name).toBeGreaterThan(-1);
  return up.slice(start, up.indexOf('\n);', start));
}

const code = (source: string) => source.split('\n').map((line) => line.replace(/--.*$/u, '')).join('\n');

describe('F5-C3: migração da entrada por XML (estática)', () => {
  it('bloco padrão da F5: lock_timeout, papel dz23_migrator, search_path vazio, dependências (recebimentos, compras, notas recebidas, importação F2-I2)', () => {
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_MIGRATION_ROLE:%'");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_DEPENDENCY_MISSING:%'");
    for (const table of ['purchase_receipts', 'purchase_receipt_lines', 'purchase_orders', 'parties', 'catalog_items', 'fiscal_received_documents', 'fiscal_received_product_imports']) {
      expect(up, table).toContain(`pg_catalog.to_regclass('public.${table}') IS NULL`);
    }
    expect(up.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('nada destrutivo: só troca o CHECK do produto da linha (expand) e mexe só nas tabelas do recebimento e no FORCE do semeio', () => {
    const executable = code(up);
    expect(executable).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX|FUNCTION|TRIGGER|POLICY)\b/iu);
    expect(executable).not.toMatch(/\bDELETE\s+FROM\b|\bUPDATE\s+public\./iu);
    expect([...executable.matchAll(/\bDROP\s+CONSTRAINT\s+(\w+)/giu)].map((match) => match[1])).toEqual(['purchase_receipt_lines_product_check']);
    const altered = [...executable.matchAll(/\bALTER\s+TABLE\s+(?:ONLY\s+)?public\.(\w+|%I)/giu)].map((match) => match[1]);
    expect([...new Set(altered)].sort()).toEqual(['%I', 'fiscal_received_product_imports', 'purchase_receipt_lines', 'purchase_receipts']);
    expect(executable).toContain('ALTER TABLE public.fiscal_received_product_imports NO FORCE ROW LEVEL SECURITY;');
    expect(executable.indexOf('ALTER TABLE public.fiscal_received_product_imports FORCE ROW LEVEL SECURITY;'))
      .toBeGreaterThan(executable.indexOf('ALTER TABLE public.fiscal_received_product_imports NO FORCE ROW LEVEL SECURITY;'));
    expect(executable).not.toMatch(/\bSECURITY\s+DEFINER\b/iu);
    expect(executable).not.toMatch(/\bON\s+CONFLICT\b(?!\s*\()/iu);
    expect(executable).not.toMatch(/\b(real|double precision|float\d?)\b/iu);
    expect(up.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('linha do XML: coluna xml_item_number (1 a 990) e o CHECK do produto só para a linha sem item do XML', () => {
    expect(up).toContain('ALTER TABLE public.purchase_receipt_lines ADD COLUMN xml_item_number integer;');
    expect(up).toContain('CHECK ((xml_item_number IS NULL) OR (xml_item_number BETWEEN 1 AND 990))');
    expect(up).toContain('ADD CONSTRAINT purchase_receipt_lines_product_check CHECK ((xml_item_number IS NOT NULL) OR (product_cents = (');
    expect(up).toContain("ADD CONSTRAINT purchase_receipts_xml_source_check CHECK ((source <> 'xml'::text) OR (received_fiscal_document_id IS NOT NULL))");
    expect(up).toContain('CREATE UNIQUE INDEX purchase_receipts_fiscal_document_key ON public.purchase_receipts USING btree (tenant_id, company_id, received_fiscal_document_id)');
  });

  it('uma entrada por nota: UNIQUE por chave de acesso, por nota, por recebimento e por importação; FK compostas (nota recebida pelas colunas geradas)', () => {
    const entries = tableBody('purchase_xml_entries');
    expect(entries).toContain('CONSTRAINT purchase_xml_entries_access_key_key UNIQUE (tenant_id, company_id, access_key)');
    expect(entries).toContain('CONSTRAINT purchase_xml_entries_received_document_key UNIQUE (tenant_id, company_id, received_fiscal_document_id)');
    expect(entries).toContain('CONSTRAINT purchase_xml_entries_receipt_key UNIQUE (tenant_id, company_id, receipt_id)');
    expect(entries).toContain('CONSTRAINT purchase_xml_entries_product_import_key UNIQUE (tenant_id, company_id, fiscal_product_import_id)');
    expect(entries).toContain('FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES public.purchase_receipts(tenant_id, company_id, id)');
    expect(entries).toContain('FOREIGN KEY (received_tenant_id, received_company_id, received_fiscal_document_id)');
    expect(entries).toContain('REFERENCES public.fiscal_received_documents(tenant_id, company_id, id)');
    expect(entries).toContain("CHECK (kind = ANY (ARRAY['entrada_xml'::text, 'importacao_produtos'::text, 'vinculo_recebimento'::text]))");
    expect(entries).toContain("CHECK (access_key ~ '^[0-9]{6}[0-9A-Z]{12}[0-9]{26}$'::text)");
    expect(up).toContain('CREATE UNIQUE INDEX purchase_xml_entries_idempotency_key ON public.purchase_xml_entries USING btree (tenant_id, company_id, created_by, idempotency_key)');
    const links = tableBody('purchase_supplier_product_links');
    expect(links).toContain('CONSTRAINT purchase_supplier_product_links_version_key UNIQUE (tenant_id, company_id, supplier_party_id, supplier_code, purchase_unit, version)');
    expect(links).toContain('conversion_factor numeric(10,4) NOT NULL');
    expect(links).toContain("CHECK (purchase_unit ~ '^[A-Z0-9]{1,6}$'::text)");
    for (const table of TABLES) {
      const body = tableBody(table);
      expect(body, table).toContain('tenant_id text NOT NULL');
      expect(body, table).toContain(`CONSTRAINT ${table}_scope_check CHECK`);
    }
    expect(code(up)).not.toMatch(/REFERENCES public\.\w+\(id\)/u);
  });

  it('RLS ENABLE + FORCE, políticas por empresa e GRANT mínimo (SELECT, INSERT); só inserção por gatilho', () => {
    const loop = up.slice(up.indexOf('DO $f5c3_rls$'), up.indexOf('$f5c3_rls$;'));
    for (const table of TABLES) expect(loop, table).toContain(`'${table}'`);
    expect(loop).toContain("'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY'");
    expect(loop).toContain("'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY'");
    expect(loop).toContain("current_setting(''dz23.tenant_id''::text, true)");
    expect(loop).toContain("current_setting(''dz23.company_id''::text, true)");
    expect(loop).toContain("'REVOKE ALL ON TABLE public.%I FROM PUBLIC'");
    expect(loop).toContain("'GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app'");
    expect(up).not.toMatch(/GRANT (ALL|UPDATE|DELETE)\b[^;]*purchase_(xml_entries|supplier_product_links)/u);
    expect(up).toContain('CREATE TRIGGER trg_purchase_xml_entries_append_only BEFORE UPDATE OR DELETE ON public.purchase_xml_entries');
    expect(up).toContain('CREATE TRIGGER trg_purchase_supplier_product_links_append_only BEFORE UPDATE OR DELETE ON public.purchase_supplier_product_links');
    expect(up).toContain('CREATE CONSTRAINT TRIGGER trg_purchase_receipts_xml_entry_required AFTER INSERT ON public.purchase_receipts DEFERRABLE INITIALLY DEFERRED');
  });

  it('funções SECURITY INVOKER com search_path=pg_catalog, dono dz23_migrator, sem PUBLIC; o bloco final confere tudo', () => {
    for (const fn of FUNCTIONS) {
      expect(up, fn).toContain(`CREATE FUNCTION ${fn} RETURNS trigger`);
      expect(up, fn).toContain(`ALTER FUNCTION ${fn} OWNER TO dz23_migrator;`);
      expect(up, fn).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`);
    }
    expect((up.match(/SET search_path TO 'pg_catalog'/gu) ?? []).length).toBe(FUNCTIONS.length);
    const check = up.slice(up.indexOf('DO $f5c3_check$'), up.indexOf('$f5c3_check$;'));
    for (const marker of ['DZ23_F5_ENTRADA_XML_RLS_MISSING', 'DZ23_F5_ENTRADA_XML_POLICY_MISSING', 'DZ23_F5_ENTRADA_XML_PRIVILEGE', 'DZ23_F5_ENTRADA_XML_TRIGGER_MISSING',
      'DZ23_F5_ENTRADA_XML_CONSTRAINT_MISSING', 'DZ23_F5_ENTRADA_XML_FUNCTION_UNSAFE', 'DZ23_F5_ENTRADA_XML_FUNCTION_PUBLIC', 'DZ23_F5_ENTRADA_XML_SECURITY_DEFINER_OWNER']) {
      expect(check, marker).toContain(marker);
    }
    expect(check).toContain("'public.fiscal_received_product_imports'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity");
    expect(code(check)).not.toMatch(/has_(table|any_column|column)_privilege\([^)]*'[A-Z]+\s*,\s*[A-Z]+'/u);
  });

  it('semeio: só as importações F2-I2 (provider focus_nfe) com chave válida, ON CONFLICT com alvo', () => {
    const seed = code(up).slice(code(up).indexOf('INSERT INTO public.purchase_xml_entries'), code(up).indexOf('ON CONFLICT (tenant_id, company_id, access_key) DO NOTHING;'));
    expect(seed).toContain("import_row.provider_id = 'focus_nfe'");
    expect(seed).toContain("'importacao_produtos'");
    expect(seed).toContain('ORDER BY import_row.created_at, import_row.id');
  });

  it('down: recusa fora de transação e com dado; tudo no MESMO DO da guarda; volta o CHECK do produto e apaga a coluna', () => {
    expect(down).toContain(`${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_DOWN_NOT_IN_TRANSACTION'`);
    expect(down.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(down.indexOf(F5_DOWN_MARKER)).toBeLessThan(down.indexOf(F5_DOWN_GUARD));
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_MIGRATION_ROLE:%'");
    expect(down).toContain('DZ23_F5_ENTRADA_XML_DOWN_HAS_ROWS');
    for (const table of TABLES) expect(down, table).toContain(`DROP TABLE IF EXISTS public.${table};`);
    for (const fn of FUNCTIONS) expect(down, fn).toContain(`DROP FUNCTION IF EXISTS ${fn};`);
    expect(down).toContain('ADD CONSTRAINT purchase_receipt_lines_product_check CHECK (product_cents = (');
    expect(down).toContain('ALTER TABLE public.purchase_receipt_lines DROP COLUMN IF EXISTS xml_item_number;');
    expect(down).not.toMatch(/DROP (?:TABLE|FUNCTION|INDEX|TRIGGER) (?!IF EXISTS)/u);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
