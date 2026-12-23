import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  PAYMENT_METHODS,
  SALES_DISCOUNT_TYPES,
  SALES_DOCUMENT_KINDS,
  SALES_EDITABLE_STATUSES,
  SALES_LIMITS,
  SALES_ORIGINS,
  SALES_STATUSES,
  SALES_TRANSITIONS,
} from '../shared/src/sales.js';

/*
 * F2-C2: migração 20261202000700_f2_documentos_de_venda.sql (orçamento, pedido e venda). Teste
 * estático; o efeito no banco real (empresa B não lê nem grava linha da A como dz23_app, conversão
 * ativa única, gatilhos de transição, trava e conferência dos totais) fica em
 * sales-documents.integration.test.ts, banco descartável dz23_f2_c2.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202000700_f2_documentos_de_venda.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

const TABLES = ['sales_documents', 'sales_document_items', 'sales_document_installments', 'sales_document_events', 'sales_settings'] as const;
const ID_TABLES = ['sales_documents', 'sales_document_items', 'sales_document_installments', 'sales_document_events'] as const;
const SCOPE = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";
const POLICIES: Record<(typeof TABLES)[number], string[]> = {
  sales_documents: ['select', 'insert', 'update'],
  sales_document_items: ['select', 'insert', 'update', 'delete'],
  sales_document_installments: ['select', 'insert', 'update', 'delete'],
  sales_document_events: ['select', 'insert'],
  sales_settings: ['select', 'insert', 'update'],
};

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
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

/**
 * Cabeçalho de cada `CREATE FUNCTION` (da linha do CREATE até a linha indentada `AS $...`), linha a
 * linha e sem expressão regular com repetição aninhada (CodeQL js/redos). Linha não indentada antes
 * do `AS` encerra a busca daquele cabeçalho sem casar, como a expressão anterior.
 */
function functionHeaders(source: string): string[] {
  const lines = source.split('\n');
  const headers: string[] = [];
  lines.forEach((line, start) => {
    if (!line.startsWith('CREATE FUNCTION ')) return;
    for (let index = start + 1; index < lines.length; index += 1) {
      const current = lines[index]!;
      if (/^\s/u.test(current) && current.trimStart().startsWith('AS $')) {
        headers.push(lines.slice(start, index + 1).join('\n'));
        return;
      }
      if (current !== '' && !/^\s/u.test(current)) return;
    }
  });
  return headers;
}

function tuples(functionName: string): string[][] {
  const body = block(sql, `CREATE FUNCTION dz23_private.${functionName}(`, '\n$$;');
  return [...body.matchAll(/\(('[^)]*')\)/gu)].map((match) => match[1]!.split(',').map((value) => value.trim().replace(/'/gu, '')));
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_VENDAS_MIGRATION_ROLE:%'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_VENDAS_DEPENDENCY_MISSING:cadastros'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|DELETE FROM|ALTER TABLE public\.(?!sales_)/u);
  });

  it('colunas padrão; documento com deleted_at, legacy_source, search_text e is_demo; sales_settings com PK da empresa', () => {
    for (const nameOf of TABLES) {
      const body = table(nameOf);
      expect(body, nameOf).toMatch(/\n\s+tenant_id text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+company_id text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+created_at timestamp with time zone DEFAULT pg_catalog\.now\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+updated_at timestamp with time zone DEFAULT pg_catalog\.now\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+created_by text( NOT NULL)?,/u);
      expect(body, nameOf).toMatch(/\n\s+updated_by text,/u);
      expect(body, nameOf).toContain(`CONSTRAINT ${nameOf}_scope_check CHECK`);
      expect(body, nameOf).not.toMatch(/\b(real|double precision|float\d?|money)\b/u);
    }
    for (const nameOf of ID_TABLES) {
      expect(table(nameOf), nameOf).toMatch(/\n\s+id uuid DEFAULT pg_catalog\.gen_random_uuid\(\) NOT NULL,/u);
      expect(table(nameOf), nameOf).toContain(`CONSTRAINT ${nameOf}_pkey PRIMARY KEY (id)`);
    }
    const documents = table('sales_documents');
    for (const column of ['deleted_at timestamp with time zone,', 'legacy_source text,', 'search_text text,', 'is_demo boolean DEFAULT false NOT NULL,', 'owner_id text NOT NULL,']) {
      expect(documents).toContain(`\n    ${column}`);
    }
    expect(table('sales_settings')).toContain('CONSTRAINT sales_settings_pkey PRIMARY KEY (tenant_id, company_id)');
  });

  it('dinheiro em numeric(14,2) e quantidade em numeric(14,4); total = itens − desconto + frete + outros no banco', () => {
    const documents = table('sales_documents');
    for (const column of ['items_total', 'total']) expect(documents).toContain(`\n    ${column} numeric(14,2) NOT NULL,`);
    for (const column of ['discount', 'freight', 'other_costs']) expect(documents).toContain(`\n    ${column} numeric(14,2) DEFAULT 0 NOT NULL,`);
    expect(documents).toContain('CONSTRAINT sales_documents_total_check CHECK ((total = (((items_total - discount) + freight) + other_costs)))');
    expect(documents).toContain('(discount <= items_total)');
    const items = table('sales_document_items');
    expect(items).toContain('\n    quantity numeric(14,4) NOT NULL,');
    for (const column of ['unit_price numeric(14,2) NOT NULL', 'discount numeric(14,2) DEFAULT 0 NOT NULL', 'cost numeric(14,2)', 'line_total numeric(14,2) NOT NULL', 'allocated_discount numeric(14,2) DEFAULT 0 NOT NULL']) {
      expect(items).toContain(`\n    ${column},`);
    }
    expect(items).toContain('(quantity > (0)::numeric)');
    expect(items).toContain('(allocated_discount <= line_total)');
    expect(table('sales_document_installments')).toContain('\n    amount numeric(14,2) NOT NULL,');
  });

  it('domínios iguais aos do TypeScript (tipo, estado por tipo, origem, desconto, forma de pagamento) e limites iguais', () => {
    const documents = table('sales_documents');
    expect(listIn(documents, 'sales_documents_kind_check', 'kind')).toEqual([...SALES_DOCUMENT_KINDS]);
    // F5-E4: 'ordem_servico' entrou depois, pela migração 20261213001050 (conferida em f5-venda-origem-os-migration.test.ts).
    expect(listIn(documents, 'sales_documents_origin_check', 'origin')).toEqual(SALES_ORIGINS.filter((origin) => origin !== 'ordem_servico' && origin !== 'marketplace')); // F7-B4: 'marketplace' entrou em 20270101000500
    expect(listIn(documents, 'sales_documents_discount_type_check', 'discount_type')).toEqual([...SALES_DISCOUNT_TYPES]);
    // F3-E6: 'pix_automatico' entrou depois, pela migração 20261203001300 (conferida em f3-pix-automatico-migration.test.ts).
    expect(listIn(table('sales_document_installments'), 'sales_document_installments_method_check', 'method')).toEqual(PAYMENT_METHODS.filter((method) => method !== 'pix_automatico'));
    const status = documents.match(/CONSTRAINT sales_documents_status_check CHECK \((.*)\),\n/u)![1]!;
    const perKind = Object.fromEntries([...status.matchAll(/\(kind = '(\w+)'::text\) AND \(status IN \(([^)]*)\)\)/gu)]
      .map((match) => [match[1], match[2]!.split(',').map((value) => value.trim().replace(/'/gu, ''))]));
    expect(perKind).toEqual(Object.fromEntries(Object.entries(SALES_STATUSES).map(([kind, statuses]) => [kind, [...statuses]])));
    expect(table('sales_document_installments')).toContain(`(number <= ${SALES_LIMITS.maxInstallments})`);
    expect(table('sales_document_items')).toContain(`("position" <= ${SALES_LIMITS.maxItems})`);
    expect(documents).toContain(`(pg_catalog.char_length(notes) <= ${SALES_LIMITS.maxNotesLength})`);
    expect(table('sales_settings')).toContain(`(pg_catalog.char_length(quote_footer) <= ${SALES_LIMITS.maxQuoteFooterLength})`);
    expect(table('sales_settings')).toContain(`(default_validity_days <= ${SALES_LIMITS.maxValidityDays})`);
    expect(table('sales_settings')).toContain(`(default_interval_days <= ${SALES_LIMITS.maxIntervalDays})`);
  });

  it('transições e estados editáveis do banco são os mesmos de backend/shared/src/sales.ts', () => {
    const expected = Object.entries(SALES_TRANSITIONS).flatMap(([kind, pairs]) => pairs.map(([from, to]) => [kind, from, to]));
    expect(tuples('sales_transition_allowed')).toEqual(expected);
    const editable = Object.entries(SALES_EDITABLE_STATUSES).flatMap(([kind, statuses]) => statuses.map((status) => [kind, status]));
    expect(tuples('sales_document_editable')).toEqual(editable);
  });

  it('número único por empresa e tipo; uma conversão ativa por origem e tipo (cancelado libera)', () => {
    expect(table('sales_documents')).toContain('CONSTRAINT sales_documents_number_key UNIQUE (tenant_id, company_id, kind, number)');
    expect(sql).toContain("CREATE UNIQUE INDEX uq_sales_documents_source ON public.sales_documents USING btree (tenant_id, company_id, source_document_id, kind) WHERE ((source_document_id IS NOT NULL) AND (status <> ALL (ARRAY['cancelada'::text, 'cancelado'::text])));");
    expect(sql).toContain('CREATE INDEX idx_sales_documents_search_text ON public.sales_documents USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);');
    for (const index of sql.match(/^CREATE (UNIQUE )?INDEX .*$/gmu) ?? []) expect(index).toMatch(/USING (btree|gin) \((tenant_id, company_id|search_text)/u);
  });

  it('FKs compostas (tenant_id, company_id, id): pessoa, vendedor, tabela de preço, origem, item, variação e documento nunca de outra empresa', () => {
    const documents = table('sales_documents');
    expect(documents).toContain('CONSTRAINT sales_documents_scope_id_key UNIQUE (tenant_id, company_id, id)');
    expect(documents).toContain('FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(documents).toContain('FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id)');
    expect(documents).toContain('FOREIGN KEY (tenant_id, company_id, price_list_id) REFERENCES public.price_lists(tenant_id, company_id, id)');
    expect(documents).toContain('FOREIGN KEY (tenant_id, company_id, source_document_id) REFERENCES public.sales_documents(tenant_id, company_id, id)');
    const items = table('sales_document_items');
    expect(items).toContain('FOREIGN KEY (tenant_id, company_id, item_id) REFERENCES public.catalog_items(tenant_id, company_id, id)');
    expect(items).toContain('FOREIGN KEY (tenant_id, company_id, variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, id)');
    for (const child of ['sales_document_items', 'sales_document_installments', 'sales_document_events']) {
      expect(table(child)).toContain(`CONSTRAINT ${child}_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.sales_documents(tenant_id, company_id, id)`);
    }
    expect(sql).not.toMatch(/ON DELETE CASCADE/u);
  });

  it('colunas que pessoas e catálogo conferem antes de apagar: sales_documents.party_id e sales_document_items.item_id (uuid)', () => {
    expect(table('sales_documents')).toContain('\n    party_id uuid NOT NULL,');
    expect(table('sales_document_items')).toContain('\n    item_id uuid NOT NULL,');
  });

  it('RLS ligado e forçado; políticas _app_* pela empresa da transação e _migrator; DELETE só em linhas e parcelas; evento só inserção', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`ALTER TABLE public.${nameOf} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${nameOf} FORCE ROW LEVEL SECURITY;`);
      for (const action of ['select', 'insert', 'update', 'delete']) {
        const policy = `CREATE POLICY ${nameOf}_app_${action} ON public.${nameOf}`;
        if (!POLICIES[nameOf].includes(action)) {
          expect(sql, policy).not.toContain(policy);
          continue;
        }
        const body = block(sql, policy, ';');
        expect(body).toContain(`FOR ${action.toUpperCase()} TO dz23_app`);
        if (action !== 'insert') expect(body).toContain(`USING (${SCOPE})`);
        if (action === 'insert' || action === 'update') expect(body).toContain(`WITH CHECK (${SCOPE})`);
      }
      expect(sql).toContain(`CREATE POLICY ${nameOf}_migrator ON public.${nameOf} TO dz23_migrator`);
    }
    const total = Object.values(POLICIES).reduce((sum, actions) => sum + actions.length + 1, 0);
    expect(sql.match(/CREATE POLICY /gu)).toHaveLength(total);
  });

  it('privilégio mínimo: REVOKE geral; app sem TRUNCATE; UPDATE só das colunas editáveis (nunca chave, número, origem, valores da linha ou evento)', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM PUBLIC;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.sales_documents TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT, DELETE ON TABLE public.sales_document_items TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT, DELETE ON TABLE public.sales_document_installments TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.sales_document_events TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.sales_settings TO dz23_app;');
    const updates = sql.match(/^GRANT UPDATE \(([^)]*)\) ON TABLE public\.(\w+) TO dz23_app;$/gmu) ?? [];
    expect(updates).toHaveLength(4);
    expect(updates.join('\n')).not.toContain('public.sales_document_events');
    const forbidden = ['id', 'tenant_id', 'company_id', 'created_at', 'created_by', 'kind', 'number', 'origin', 'source_document_id', 'is_demo',
      'document_id', 'item_id', 'variant_id', 'quantity', 'unit_price', 'line_total', 'allocated_discount', 'amount', 'cost'];
    for (const grant of updates) {
      const columns = grant.slice(grant.indexOf('(') + 1, grant.indexOf(') ON')).split(',').map((column) => column.trim());
      expect(columns).toContain('updated_at');
      expect(columns).toContain('updated_by');
      for (const fixed of forbidden) expect(columns, grant).not.toContain(fixed);
      if (grant.includes('public.sales_document_items')) expect(columns, grant).not.toContain('discount');
    }
    expect(sql).not.toMatch(/GRANT [^;]*(TRUNCATE|REFERENCES|TRIGGER)[^;]*public\.sales_/u);
    expect(sql.match(/^GRANT /gmu)).toHaveLength(9);
  });

  it('gatilhos: guarda do cabeçalho e das linhas, texto de busca e conferência adiada; funções fora do PUBLIC', () => {
    expect(sql).toContain('CREATE TRIGGER trg_sales_documents_guard BEFORE UPDATE ON public.sales_documents');
    expect(sql).toContain('CREATE TRIGGER trg_sales_documents_search_text BEFORE INSERT OR UPDATE ON public.sales_documents');
    expect(sql).toContain('CREATE TRIGGER trg_sales_document_items_guard BEFORE INSERT OR UPDATE OR DELETE ON public.sales_document_items');
    expect(sql).toContain('CREATE TRIGGER trg_sales_document_installments_guard BEFORE INSERT OR UPDATE OR DELETE ON public.sales_document_installments');
    for (const nameOf of ['sales_documents', 'sales_document_items', 'sales_document_installments']) {
      expect(sql).toMatch(new RegExp(`CREATE CONSTRAINT TRIGGER trg_${nameOf}_reconcile AFTER INSERT OR UPDATE[^;]* ON public\\.${nameOf} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW`, 'u'));
    }
    const guard = block(sql, 'CREATE FUNCTION dz23_private.sales_document_guard()', '$guard$;');
    expect(guard).toContain("RAISE EXCEPTION 'SALES_TRANSITION_INVALID'");
    expect(guard).toContain("RAISE EXCEPTION 'SALE_LOCKED'");
    expect(guard).toContain("ARRAY['status', 'notes', 'internal_notes', 'salesperson_id', 'updated_at', 'updated_by', 'search_text']");
    const reconcile = block(sql, 'CREATE FUNCTION dz23_private.sales_document_reconcile()', '$check$;');
    expect(reconcile).toContain("RAISE EXCEPTION 'SALES_TOTALS_MISMATCH'");
    for (const fn of ['sales_transition_allowed(text, text, text)', 'sales_document_editable(text, text)', 'set_sales_document_search_text()',
      'sales_document_guard()', 'sales_document_child_guard()', 'sales_document_reconcile()']) {
      expect(sql).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn} FROM PUBLIC;`);
      expect(sql).toContain(`'dz23_private.${fn}'`);
    }
    const headers = functionHeaders(sql);
    expect(headers).toHaveLength(6);
    for (const header of headers) {
      expect(header).toContain("SET search_path TO 'pg_catalog'");
    }
  });

  it('conferência final falha fechada (RLS forçado, políticas exatas, privilégios, gatilhos, funções)', () => {
    const check = block(sql, 'DO $f2_vendas_check$', '$f2_vendas_check$;');
    expect(check).toContain('relforcerowsecurity');
    for (const code of ['RLS_MISSING:%', 'POLICY_MISSING:%', 'PRIVILEGE:%:%', 'APP_ACCESS_MISSING:%', 'FUNCTION_PUBLIC:%']) {
      expect(check).toContain(`RAISE EXCEPTION 'DZ23_F2_VENDAS_${code}'`);
    }
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_VENDAS_TRIGGER_MISSING'");
    expect(check).toContain("'TRUNCATE,REFERENCES,TRIGGER'");
    for (const nameOf of TABLES) expect(check).toContain(`'${nameOf}'`);
  });

  it('down/: só desfaz sem documentos e apaga na ordem dos filhos para o pai, depois as funções', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_SALES_NOT_EMPTY'");
    const order = [
      'DROP TABLE public.sales_document_events;',
      'DROP TABLE public.sales_document_installments;',
      'DROP TABLE public.sales_document_items;',
      'DROP TABLE public.sales_documents;',
      'DROP TABLE public.sales_settings;',
      'DROP FUNCTION dz23_private.sales_document_reconcile();',
      'DROP FUNCTION dz23_private.sales_transition_allowed(text, text, text);',
    ];
    let last = down.indexOf('DZ23_SALES_NOT_EMPTY');
    for (const statement of order) {
      const at = down.indexOf(statement);
      expect(at, statement).toBeGreaterThan(last);
      last = at;
    }
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
