import { createHash, randomInt, randomUUID } from 'node:crypto';

import type { Client } from 'pg';

/*
 * Semeador guiado pelo catálogo do Postgres: grava uma linha mínima e válida em qualquer tabela, lendo colunas, chaves e CHECKs do
 * próprio banco. Serve aos testes que percorrem TODAS as rotas: tabela nova não pede semeador novo. Só dado sintético.
 */
export interface SeedScope {
  tenantId: string;
  companyId: string;
  /** Pessoa dona do que for gravado. */
  userId: string;
  membershipId: string;
  businessUnitId?: string;
}
export type SeedRow = Record<string, unknown>;

interface Column { name: string; type: string; array: boolean; required: boolean }
interface ForeignKey { name: string; columns: string[]; table: string; references: string[] }
interface Table { columns: Map<string, Column>; checks: Map<string, string>; foreignKeys: ForeignKey[] }

/** Papéis de pessoa em cada tabela: quem fez, quem é dono, quem atende. */
const PERSON = /(?:^|_)(?:actor_id|user_id|owner_id|owner_user_id|created_by|updated_by|requested_by|opened_by|assigned_to|assignee_id|approver_id|evaluator_id)$|^(?:operator|granted_by|uploaded_by)$|_by$/u;
const MEMBER = /member_id$|membership_id$/u;

/** Um texto sorteado que cabe num CHECK de formato simples: letras soltas, classes e repetições (`^dp_[0-9a-f]{24}$`). */
export function sample(pattern: string): string {
  const pieces = pattern.replace(/^\^|\$$/gu, '').replace(/\(([^|()]*)\|[^()]*\)/gu, '$1').matchAll(/(?:\[([^\]]+)\]|\\d|\\?([^\\()|?*+{}[\]]))(?:\{(\d+)(?:,(\d*))?\}|([+*?]))?/gu);
  return [...pieces].map((piece) => {
    const letters = piece[2] ?? (piece[1] ?? '0-9').replace(/(.)-(.)/gu, (_, from: string, to: string) =>
      Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_item, index) => String.fromCharCode(from.charCodeAt(0) + index)).join(''));
    const least = Number(piece[3] ?? (piece[5] === '*' || piece[5] === '?' ? 0 : 1));
    // Repetição variável ganha folga para o sorteio não repetir valor em coluna única.
    const size = piece[4] === undefined ? least : Math.max(least, Math.min(12, Number(piece[4] || 12)));
    return Array.from({ length: size }, () => letters[randomInt(letters.length)]).join('');
  }).join('');
}

/** O que nenhum CHECK conta em forma legível: valores por tabela, só quando o catálogo não basta. */
type Make = (table: string, given?: SeedRow) => Promise<unknown>;
const product = async (_scope: SeedScope, make: Make): Promise<SeedRow> => { const item = await make('catalog_items'); return { item_id: item, variant_id: null, product_id: item }; };
const tracked = async (_scope: SeedScope, make: Make): Promise<SeedRow> => {
  const item = await make('catalog_items', { tracks_lots: true });
  await make('inventory_item_stock', { item_id: item, variant_id: null, product_id: item });
  return { product_id: item };
};
const biblioteca = { report_key: 'vendas_do_caixa', definition_id: null, definition_version: null };
const VALUES: Readonly<Record<string, (scope: SeedScope, make: Make, given: SeedRow) => SeedRow | Promise<SeedRow>>> = {
  commission_payouts: async (_scope, make) => {
    const id = randomUUID();
    const document = await make('fin_documents', { origin: 'comissao', origin_ref: id, direction: 'pagar' });
    const installment = await make('fin_installments', { document_id: document });
    return { id, fin_installment_id: installment, payable_record_id: installment };
  },
  card_reconciliation_matches: async (_scope, make) => ({ sale_id: await make('pos_sales') }),
  fin_bank_transactions: async (_scope, make) => ({ dedupe_key: `fitid:${randomUUID()}`, import_id: await make('fin_statement_imports') }),
  fin_refund_notices: async (_scope, make) => ({ id: randomUUID(), charge_id: await make('fin_charges'), provider: 'stripe', provider_charge_id: `SINTETICO-${randomUUID()}`, event_id: randomUUID(), payload_sha256: '0'.repeat(64) }),
  fiscal_document_files: async (_scope, make, given) => ({
    retention_class: 'nota_fiscal', retention_policy_version: 1, kind: 'xml_recebido', content_type: 'application/xml', source: 'open_notas_br', document_id: null, event_id: null, number_void_id: null,
    received_id: given.received_id ?? await make('fiscal_received_documents'),
  }),
  fiscal_received_documents: async (_scope, make) => ({ provider_id: 'open_notas_br', establishment_id: await make('company_establishments') }),
  purchase_returns: () => ({ status: 'confirmada', confirmed_at: '2027-02-15T12:00:00.000Z', finance_outcome: 'sem_financeiro', abated_cents: 0, supplier_credit_cents: 0, credit_document_id: null }),
  inventory_stock_movements: async (scope, make) => ({
    product_id: await make('catalog_items'), location_id: await make('inventory_locations'), lot_id: null, movement_type: 'entry', quantity: 1, previous_stock: 0, resulting_stock: 1, value_cents: 0, previous_value_cents: 0,
    resulting_value_cents: 0, effect_key: `manual:${randomUUID()}`, fingerprint: 'a'.repeat(64), origin_kind: 'manual', origin_id: randomUUID(),
    ...(scope.businessUnitId ? { previous_unit_stock: 0, resulting_unit_stock: 1 } : {}),
  }),
  fiscal_manifests: () => ({ start_uf: 'SP', end_uf: 'SP', loading_cities: ['3550308'] }),
  fiscal_tax_calculations: () => ({ result: { items: [] }, rules: [], total_cents: 0 }),
  inventory_bills_of_materials: product,
  inventory_bom_items: product,
  inventory_item_stock: product,
  inventory_lots: tracked,
  production_orders: async (scope, make) => { const values = await product(scope, make); return { ...values, bom_id: await make('inventory_bills_of_materials', values) }; },
  production_order_items: product,
  professional_working_hours: () => ({ start_minute: 480, end_minute: 1020 }),
  professional_time_off: () => ({ starts_at: '2027-02-15T12:00:00.000Z', ends_at: '2027-02-16T12:00:00.000Z' }),
  purchase_orders: () => { const number = randomInt(1_000, 900_000); return { sequence_number: number, number: `PC-${String(number).padStart(6, '0')}`, payment_terms: [{ days: 30, percentPpm: 1_000_000 }], idempotency_key: `compra-${randomUUID()}`, request_fingerprint: sample('^[0-9a-f]{64}$') }; },
  transport_services: () => ({
    kind: 'pessoas_valores', os_service: 'transporte_pessoas', taker: 'outro', service_description: 'Transporte sintético', cfop: '5357',
    start_uf: 'SP', start_city_ibge: '3550308', end_uf: 'SP', end_city_ibge: '3550308',
  }),
  appointments: () => { const start = Date.UTC(2027, 1, 1) + randomInt(1, 900_000) * 3_600_000; return { starts_at: new Date(start).toISOString(), ends_at: new Date(start + 1_800_000).toISOString() }; },
  parties: () => ({ roles: ['customer', 'supplier', 'carrier'] }),
  agent_tool_operations: async (_scope, make) => ({ tool_name: 'tasks.create', agent_id: await make('workspace_records', { resource: 'agents', data: { name: 'Agente sintético' } }) }),
  card_acquirer_lines: () => ({ gross_cents: 100, mdr_fee_cents: 0, advance_fee_cents: 0, net_cents: 100, kind: 'venda', expected_date: '2027-02-15', paid_date: null }),
  catalog_item_variants: () => ({ attributes: { cor: `azul ${randomUUID().slice(0, 8)}` } }),
  company_establishments: () => ({ time_zone: 'America/Sao_Paulo', cnpj: withDigits(sample('^[0-9]{12}$'), [[5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2], [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]]) }),
  fin_recurrences: async (_scope, make) => ({ next_date: '2027-02-15', template: { allocations: [{ categoryId: await make('fin_categories'), costCenterId: null, amountCents: 100 }] } }),
  fin_late_facts: () => ({ direction: 'receber', posted_on: '2027-02-15' }),
  fin_settlements: async (_scope, make) => ({ bank_account_id: await make('fin_bank_accounts') }),
  fin_statement_imports: () => ({ total_lines: 1, new_lines: 1, duplicate_lines: 0 }),
  fin_transfers: async (_scope, make) => ({ from_account_id: await make('fin_bank_accounts'), to_account_id: await make('fin_bank_accounts') }),
  fiscal_auto_issue_pendings: () => ({ kind: 'nao_emitida', message: 'Nota não emitida automaticamente: motivo sintético.' }),
  fiscal_documents: async (_scope, make) => ({ environment: 'simulacao', authority: 'simulador', document_cents: 100, withheld_cents: 0, expected_net_cents: 100, model_version: 2, origin_kind: 'venda', origin_id: await make('sales_documents', { kind: 'venda', status: 'confirmada' }), calculation_id: await make('fiscal_tax_calculations') }),
  fiscal_return_requests: async (_scope, make) => ({ kind: 'devolucao', source: 'emitida', original_document_id: await make('fiscal_documents'), original_received_id: null, lines: [{ itemId: '1', quantity: '1' }], complement: null }),
  fiscal_sale_note_marks: async (_scope, make) => ({ sales_document_id: await make('sales_documents', { kind: 'venda', status: 'confirmada' }), pos_sale_id: null, reason: 'Motivo sintético do teste' }),
  inventory_transfers: async (_scope, make) => ({ from_location_id: await make('inventory_locations'), to_location_id: await make('inventory_locations') }),
  privacy_legal_holds: async (_scope, make) => ({ party_id: await make('parties'), source: null, source_id: null }),
  privacy_subject_requests: () => ({ opened_at: '2027-01-02T12:00:00.000Z', due_at: '2027-01-17T12:00:00.000Z' }),
  report_exports: () => ({ source_kind: 'biblioteca', ...biblioteca }),
  report_saved_views: () => ({ target_kind: 'biblioteca', report_key: biblioteca.report_key, definition_id: null }),
  report_schedules: () => ({ source_kind: 'biblioteca', ...biblioteca }),
  service_order_checklist_templates: () => ({ items: [{ key: 'item', label: 'Item sintético' }] }),
  service_orders: () => { const number = randomInt(1_000, 900_000); return { sequence_number: number, number: `OS-${String(number).padStart(6, '0')}` }; },
  transport_drivers: () => ({ cpf: withDigits(sample('^[0-9]{9}$'), [[10, 9, 8, 7, 6, 5, 4, 3, 2], [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]]) }),
};

/** O que nasce junto: o banco confere a soma no fim da transação (documento sem parcela não fecha). */
const WHOLE: Readonly<Record<string, readonly [string, string]>> = {
  fin_allocations: ['fin_documents', 'document_id'], fin_installments: ['fin_documents', 'document_id'],
  fiscal_content_declaration_items: ['fiscal_content_declarations', 'declaration_id'], sales_document_items: ['sales_documents', 'document_id'],
  fiscal_return_holds: ['fiscal_return_requests', 'request_id'],
};
const PARTS: Readonly<Record<string, (whole: SeedRow, make: Make) => Promise<ReadonlyArray<readonly [string, SeedRow]>>>> = {
  fin_documents: async (whole, make) => [
    ['fin_allocations', { category_id: await make('fin_categories', whole.direction === 'pagar' ? { kind: 'despesa', dre_group: 'despesas_operacionais' } : { kind: 'receita', dre_group: 'receita_bruta' }) }],
    ['fin_installments', { number: 1 }],
  ],
  fiscal_content_declarations: async () => [['fiscal_content_declaration_items', { item_number: 1 }]],
  sales_documents: async () => [['sales_document_items', { position: 1 }]],
  // Devolução à espera da nota: é a que as rotas de ver, emitir e desistir abrem.
  fiscal_return_requests: async () => [['fiscal_return_holds', { event: 'guardada', same_key: randomUUID().replaceAll('-', '').repeat(2), sequence: 0, amount_cents: 100, environment: 'simulacao', task_id: randomUUID() }]],
};

/** Completa um CPF ou CNPJ sorteado com os dígitos verificadores. */
function withDigits(base: string, weights: number[][]): string {
  return weights.reduce((digits, weight) => {
    const rest = weight.reduce((sum, factor, index) => sum + factor * Number(digits[index]), 0) % 11;
    return `${digits}${rest < 2 ? 0 : 11 - rest}`;
  }, base);
}

const NUMBERED = /(?<!installment_)number|sequence|offset|position/u;
const KNOWN = (row: SeedRow, column: string) => (MEMBER.test(column) || /^(?:user_id|business_unit_id)$/u.test(column)) && row[column] !== undefined;

export class SchemaSeeder {
  private readonly tables = new Map<string, Table>();
  private readonly parents = new Map<string, SeedRow>();

  constructor(private readonly client: Client) {}

  async load(): Promise<void> {
    const columns = await this.client.query<{ t: string; name: string; type: string; array: boolean; required: boolean }>(`
      SELECT c.relname AS t, a.attname AS name, format_type(CASE WHEN ty.typcategory = 'A' THEN ty.typelem ELSE a.atttypid END, NULL) AS type,
             ty.typcategory = 'A' AS array, a.attnotnull AND NOT a.atthasdef AND a.attidentity = '' AS required
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_type ty ON ty.oid = a.atttypid
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''`);
    for (const row of columns.rows) this.table(row.t, true).columns.set(row.name, row);
    const constraints = await this.client.query<{ t: string; name: string; kind: string; def: string; cols: string[] | null; ref: string | null; refcols: string[] | null }>(`
      SELECT c.relname AS t, k.conname AS name, k.contype::text AS kind, pg_get_constraintdef(k.oid) AS def, f.relname AS ref,
             (SELECT array_agg(a.attname::text ORDER BY x.n) FROM unnest(k.conkey) WITH ORDINALITY x(num, n) JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = x.num) AS cols,
             (SELECT array_agg(a.attname::text ORDER BY x.n) FROM unnest(k.confkey) WITH ORDINALITY x(num, n) JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = x.num) AS refcols
        FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid LEFT JOIN pg_class f ON f.oid = k.confrelid
       WHERE c.relnamespace = 'public'::regnamespace AND k.contype IN ('c', 'f')`);
    for (const row of constraints.rows) {
      const table = this.table(row.t, true);
      if (row.kind === 'c') table.checks.set(row.name, row.def);
      else table.foreignKeys.push({ name: row.name, columns: row.cols!, table: row.ref!, references: row.refcols! });
    }
  }

  tableNames(): string[] { return [...this.tables.keys()].sort(); }

  hasColumn(name: string, column: string): boolean { return this.table(name).columns.has(column); }

  /** Uma linha nova, dona de `scope.userId`, com os pais que ela exigir. */
  async row(name: string, scope: SeedScope, given: SeedRow = {}, part = false): Promise<SeedRow> {
    const make: Make = async (other, more) => (await this.row(other, scope, more)).id;
    const table = this.table(name);
    const whole = WHOLE[name];
    if (whole && !part) {
      const id = given[whole[1]] ?? (await this.row(whole[0], scope)).id;
      return (await this.client.query<SeedRow>(`SELECT * FROM public."${name}" WHERE ${whole[1]} = $1`, [id])).rows[0]!;
    }
    const row: SeedRow = {};
    for (const column of table.columns.values()) {
      const person = this.scopeValue(column, scope);
      if (person !== undefined) row[column.name] = person;
      // Coluna antiga em reais ao lado da de centavos: quem preenche é o banco.
      else if (column.required && !table.columns.has(`${column.name}_cents`)) row[column.name] = this.value(table, column);
    }
    const fixed = { ...await VALUES[name]?.(scope, make, given), ...given };
    for (const key of table.foreignKeys) {
      // Empresa e tenant estão em toda chave composta: só as outras colunas dizem se o pai é mesmo exigido.
      const own = key.columns.filter((column) => !/^(?:tenant_id|company_id)$/u.test(column));
      // Coluna que pode ficar vazia desliga a chave inteira (o lançamento que aponta para outro lançamento).
      if (own.length > 0 && own.every((column) => table.columns.get(column)?.required) && own.some((column) => fixed[column] === undefined && !KNOWN(row, column))) Object.assign(row, await this.parent(name, key, scope, row));
    }
    Object.assign(row, fixed);
    const saved = await this.insert(name, table, row, scope);
    for (const [piece, values] of await PARTS[name]?.(saved, make) ?? []) await this.row(piece, scope, { [WHOLE[piece]![1]]: saved.id, ...values }, true);
    return saved;
  }

  /** Grava, e a cada recusa do banco completa o que ela pede. */
  private async insert(name: string, table: Table, row: SeedRow, scope: SeedScope): Promise<SeedRow> {
    for (let attempt = 0; ; attempt += 1) {
      await this.client.query('SAVEPOINT semente');
      try {
        const names = Object.keys(row);
        const values = names.map((column) => {
          const meta = table.columns.get(column);
          if (!meta) throw new Error(`coluna ${name}.${column} não existe`);
          // Vazio é vazio também em coluna JSON: o texto `null` não passa por `IS NULL`.
          return /^jsonb?$/u.test(meta.type) && !meta.array && row[column] !== null ? JSON.stringify(row[column]) : row[column];
        });
        const saved = await this.client.query<SeedRow>(
          `INSERT INTO public."${name}" (${names.map((column) => `"${column}"`).join(', ')}) VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING *`, values);
        await this.client.query('RELEASE SAVEPOINT semente');
        return saved.rows[0]!;
      } catch (error) {
        await this.client.query('ROLLBACK TO SAVEPOINT semente');
        const failure = error as { code?: string; constraint?: string; column?: string; message: string };
        const kept = failure.code === '23505' ? await this.existing(name, failure.constraint, row) : undefined;
        if (kept) return kept;
        if (attempt >= 12 || !await this.repair(name, row, failure, scope)) throw new Error(`semente de ${name}: ${failure.message}${failure.constraint ? ` [${table.checks.get(failure.constraint) ?? ''}]` : ''}`, { cause: error });
      }
    }
  }

  /** A transação voltou: os pais guardados podem ter voltado com ela. */
  forget(): void { this.parents.clear(); }

  /** Um só por pessoa ou por par (vendedor, conta ligada): serve o que já existe. Número repetido não: esse se troca por outro. */
  private async existing(name: string, index: string | undefined, row: SeedRow): Promise<SeedRow | undefined> {
    const columns = (await this.client.query<{ name: string }>(`SELECT a.attname::text AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
      WHERE c.relname = $1 AND c.relnamespace = 'public'::regnamespace`, [index])).rows.map((column) => column.name).filter((column) => row[column] !== undefined && row[column] !== null);
    if (!columns.some((column) => !/^(?:tenant_id|company_id)$/u.test(column)) || columns.some((column) => NUMBERED.test(column))) return undefined;
    return (await this.client.query<SeedRow>(`SELECT * FROM public."${name}" WHERE ${columns.map((column, position) => `"${column}"::text = $${position + 1}::text`).join(' AND ')} LIMIT 1`, columns.map((column) => row[column]))).rows[0];
  }

  private async repair(name: string, row: SeedRow, failure: { code?: string; constraint?: string; column?: string }, scope: SeedScope): Promise<boolean> {
    const table = this.table(name);
    if (failure.code === '23502' && failure.column) {
      row[failure.column] = this.value(table, table.columns.get(failure.column)!);
      return true;
    }
    if (failure.code === '23505') {
      const numbers = [...table.columns.values()].filter((column) => row[column.name] !== undefined && /^(?:smallint|integer|bigint)/u.test(column.type) && NUMBERED.test(column.name));
      for (const column of numbers) row[column.name] = randomInt(2, column.type === 'bigint' ? 900_000 : 50);
      return numbers.length > 0;
    }
    if (failure.code === '23503') {
      const key = table.foreignKeys.find((item) => item.name === failure.constraint);
      if (!key) return false;
      Object.assign(row, await this.parent(name, key, scope, row));
      return true;
    }
    if (failure.code === '23514' && failure.constraint) {
      const check = table.checks.get(failure.constraint) ?? '';
      const missing = [...check.matchAll(/\(?"?(\w+)"? IS NOT NULL/gu)].map((match) => match[1]!).filter((column) => table.columns.has(column) && (row[column] === undefined || row[column] === null));
      for (const column of missing) row[column] = this.value(table, table.columns.get(column)!);
      return missing.length > 0;
    }
    return false;
  }

  private async parent(table: string, key: ForeignKey, scope: SeedScope, row: SeedRow): Promise<SeedRow> {
    const { columns } = this.table(table);
    const fixed: Record<string, SeedRow> = {
      tenants: { id: scope.tenantId },
      companies: { id: scope.companyId, tenant_id: scope.tenantId, company_id: scope.companyId },
      users: { id: scope.userId },
      company_memberships: { id: scope.membershipId, tenant_id: scope.tenantId, company_id: scope.companyId, user_id: scope.userId },
      tenant_memberships: { tenant_id: scope.tenantId, user_id: scope.userId },
      business_units: { id: scope.businessUnitId ?? null, tenant_id: scope.tenantId, company_id: scope.companyId },
    };
    let source = fixed[key.table];
    if (!source) {
      const cache = `${key.table}|${scope.companyId}|${scope.userId}|${scope.businessUnitId ?? ''}`;
      source = this.parents.get(cache) ?? await this.row(key.table, scope);
      this.parents.set(cache, source);
    }
    return Object.fromEntries(key.columns.flatMap((column, index) => {
      const value = source[key.references[index]!];
      // Coluna calculada pelo banco entra na chave, mas não no INSERT.
      return value === undefined || !columns.has(column) ? [] : [[column, value ?? row[column] ?? null]];
    }));
  }

  private scopeValue(column: Column, scope: SeedScope): unknown {
    if (column.array) return undefined;
    if (column.name === 'tenant_id') return scope.tenantId;
    if (column.name === 'company_id') return scope.companyId;
    if (column.name === 'business_unit_id') return scope.businessUnitId;
    if (MEMBER.test(column.name)) return scope.membershipId;
    if (!/^(?:text|uuid|character varying)$/u.test(column.type)) return undefined;
    // Só o dono e quem criou: quem aprovou, cancelou ou desfez pertence a um estado que a linha ainda não tem.
    if (/^(?:created_by|owner_id|owner_user_id|actor_id|user_id|assignee_actor_id|assigned_to|opened_by|operator)$/u.test(column.name)) return scope.userId;
    return column.required && PERSON.test(column.name) ? scope.userId : undefined;
  }

  private value(table: Table, column: Column): unknown {
    if (column.name === 'time_zone') return 'America/Sao_Paulo';
    const name = `(?<!\\w)\\(?"?${column.name}"?\\)?(?:::text)?`;
    for (const check of table.checks.values()) {
      if (column.array) {
        const allowed = new RegExp(`${name} <@ ARRAY\\['([^']*)'`, 'u').exec(check);
        if (allowed) return [allowed[1]];
        continue;
      }
      if (column.type === 'uuid') break;
      if (/^jsonb?$/u.test(column.type)) {
        if (new RegExp(`jsonb_typeof\\(${name}\\) = 'array'`, 'u').test(check)) return [];
        continue;
      }
      const listed = new RegExp(`${name} = ANY \\(+ARRAY\\['([^']*)'`, 'u').exec(check) ?? new RegExp(`${name} = '([^']*)'::text`, 'u').exec(check);
      if (listed) return listed[1];
      const pattern = new RegExp(`${name} ~ '(\\^[^']*\\$)'`, 'u').exec(check);
      if (pattern) return sample(pattern[1]!);
    }
    if (column.array) return [];
    if (column.type === 'uuid') return randomUUID();
    if (/^jsonb?$/u.test(column.type)) return {};
    const limit = (text: string) => Math.max(0, ...[...table.checks.values()].map((check) => Number(new RegExp(text, 'u').exec(check)?.[1] ?? 0)));
    if (/^(?:smallint|integer|bigint|numeric|real|double precision)/u.test(column.type)) return Math.max(1, limit(`${name} >= (\\d+)`));
    if (column.type === 'boolean') return false;
    if (column.type === 'date') return '2027-01-15';
    const ends = /^ends?_/u.test(column.name) || column.name.endsWith('_end');
    if (column.type.startsWith('timestamp')) return new Date(Date.now() + (ends ? 3_600_000 : 0)).toISOString();
    if (column.type.startsWith('time')) return ends ? '17:00' : '08:00';
    if (column.type === 'bytea') return Buffer.from('sintetico-com-folga');
    if (column.type === 'pg_snapshot') return '1:1:';
    if (/email/u.test(column.name)) return `s${randomUUID().slice(0, 8)}@exemplo.test`;
    if (/(?:hash|sha256|digest|hmac)$/u.test(column.name)) return createHash('sha256').update(randomUUID()).digest('hex');
    if (/currency/u.test(column.name)) return 'BRL';
    const longest = limit(`char_length\\((?:btrim\\()?${name}\\)+ <= (\\d+)`);
    return longest > 0 && longest < 22 ? randomUUID().replaceAll('-', '').slice(0, longest) : `sintetico-${randomUUID().slice(0, 12)}`;
  }

  private table(name: string, create = false): Table {
    let table = this.tables.get(name);
    if (!table) {
      if (!create) throw new Error(`tabela ${name} não existe`);
      table = { columns: new Map(), checks: new Map(), foreignKeys: [] };
      this.tables.set(name, table);
    }
    return table;
  }
}
