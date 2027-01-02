import { posMirrorSaleId } from '../../api/src/pos/pos-mirror-id.js';
import { adminCompanyScope } from './f5-estoque-integracao.js';

import type { Client } from 'pg';
import type { EstoqueScope } from './f5-estoque-integracao.js';

/*
 * FIX-REV-A: vendas SINTETICAS de Vendas e do caixa, sempre iguais (semente fixa), para provar que as somas feitas no banco dão o mesmo que o
 * cálculo venda a venda. Grava direto nas tabelas, com os gatilhos de usuário desligados só na transação da carga (chaves e CHECKs valem).
 * Só para banco descartável de teste.
 */

/** Gerador de números fixo (mulberry32): a mesma semente dá sempre a mesma sequência. */
export function sementeFixa(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  const hex = (size: number): string => Array.from({ length: size }, () => int(0, 15).toString(16)).join('');
  return {
    int, chance: (part: number): boolean => next() < part,
    pick: <T>(values: readonly T[]): T => values[int(0, values.length - 1)]!,
    uuid: (): string => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`,
  };
}

export interface LinhaCaixa { id: string; product_id: string; name: string; quantity: string; unit_price_cents: number; discount_cents: number; created_at: string }
export interface VendaCaixa {
  id: string; register_id: string; terminal_id: string; business_unit_id: string | null; client_id: string | null; status: 'concluida' | 'cancelada';
  discount_cents: number; total_cents: number; created_at: string; business_date: string; deleted_at?: string | null; lines: LinhaCaixa[];
}
export interface LinhaVenda { id: string; item_id: string; description: string; /** Padrão 1. */ quantity?: number; line_cents: number; allocated_cents: number }
export interface VendaVendas {
  id: string; number: number; kind?: 'venda' | 'pedido'; status?: string; party_id: string; salesperson_id: string | null; issue_date: string; origin: string; owner_id: string;
  freight_cents?: number; other_cents?: number; deleted_at?: string | null; internal_notes?: string | null; lines: LinhaVenda[];
}

const reais = (cents: number): string => `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
const TABLES = ['pos_sales', 'pos_sale_items', 'pos_sale_payments', 'sales_documents', 'sales_document_items'] as const;
const CHUNK = 4_000;

async function inserir(admin: Client, sql: string, scope: EstoqueScope, rows: readonly unknown[]): Promise<void> {
  for (let first = 0; first < rows.length; first += CHUNK) await admin.query(sql, [scope.tenantId, scope.companyId, JSON.stringify(rows.slice(first, first + CHUNK))]);
}

/** Grava as vendas numa transação só e atualiza a estatística das tabelas. */
export async function gravarVendas(admin: Client, scope: EstoqueScope, data: { caixa?: readonly VendaCaixa[]; vendas?: readonly VendaVendas[] }, units: readonly string[] = []): Promise<void> {
  const caixa = data.caixa ?? [];
  const vendas = data.vendas ?? [];
  await admin.query('BEGIN');
  try {
    await adminCompanyScope(admin, scope, true);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, true)", [units.join(',')]);
    for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
    await inserir(admin, `INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, client_id, status, discount, subtotal, total, discount_cents, subtotal_cents,
        total_cents, change_cents, created_at, business_date, deleted_at, created_by)
      SELECT r.id, $1, $2, r.business_unit_id, r.register_id, r.terminal_id, r.client_id, r.status, r.discount_cents / 100.0, (r.total_cents + r.discount_cents) / 100.0, r.total_cents / 100.0,
             r.discount_cents, r.total_cents + r.discount_cents, r.total_cents, 0, r.created_at, r.business_date, r.deleted_at, 'teste:fix-rev-a'
        FROM jsonb_to_recordset($3::jsonb) AS r(id uuid, business_unit_id uuid, register_id uuid, terminal_id uuid, client_id text, status text, discount_cents bigint, total_cents bigint,
             created_at timestamptz, business_date date, deleted_at timestamptz)`, scope, caixa.map(({ lines: _lines, ...sale }) => sale));
    await inserir(admin, `INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents, created_at)
      SELECT r.id, $1, $2, r.sale_id, r.product_id, r.name, r.quantity, r.unit_price_cents / 100.0, r.unit_price_cents, 0, r.discount_cents, r.created_at
        FROM jsonb_to_recordset($3::jsonb) AS r(id uuid, sale_id uuid, product_id text, name text, quantity numeric, unit_price_cents bigint, discount_cents bigint, created_at timestamptz)`,
    scope, caixa.flatMap((sale) => sale.lines.map((line) => ({ ...line, sale_id: sale.id }))));
    await inserir(admin, `INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents)
      SELECT gen_random_uuid(), $1, $2, r.id, 'dinheiro', r.total_cents / 100.0, r.total_cents FROM jsonb_to_recordset($3::jsonb) AS r(id uuid, total_cents bigint)`,
    scope, caixa.filter((sale) => sale.total_cents > 0).map((sale) => ({ id: sale.id, total_cents: sale.total_cents })));
    await inserir(admin, `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, salesperson_id, issue_date, items_total, discount, freight, other_costs, total, origin,
        owner_id, internal_notes, deleted_at, created_by, updated_by)
      SELECT r.id, $1, $2, r.kind, r.number, r.status, r.party_id, r.salesperson_id, r.issue_date, r.items::numeric, r.discount::numeric, r.freight::numeric, r.other::numeric,
             r.items::numeric - r.discount::numeric + r.freight::numeric + r.other::numeric, r.origin, r.owner_id, r.internal_notes, r.deleted_at, 'teste:fix-rev-a', 'teste:fix-rev-a'
        FROM jsonb_to_recordset($3::jsonb) AS r(id uuid, kind text, number bigint, status text, party_id uuid, salesperson_id uuid, issue_date date, items text, discount text, freight text, other text,
             origin text, owner_id text, internal_notes text, deleted_at timestamptz)`, scope, vendas.map(({ lines, freight_cents, other_cents, ...doc }) => ({
      kind: 'venda', status: 'confirmada', ...doc, items: reais(lines.reduce((sum, line) => sum + line.line_cents, 0)), discount: reais(lines.reduce((sum, line) => sum + line.allocated_cents, 0)),
      freight: reais(freight_cents ?? 0), other: reais(other_cents ?? 0),
    })));
    await inserir(admin, `INSERT INTO public.sales_document_items (id, tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total, allocated_discount, created_by)
      SELECT r.id, $1, $2, r.document_id, r.position, r.item_id, r.description, r.quantity, r.line::numeric / r.quantity, r.line::numeric, r.allocated::numeric, 'teste:fix-rev-a'
        FROM jsonb_to_recordset($3::jsonb) AS r(id uuid, document_id uuid, "position" int, item_id uuid, description text, quantity numeric, line text, allocated text)`,
    scope, vendas.flatMap((doc) => doc.lines.map((line, index) => ({ id: line.id, document_id: doc.id, position: index + 1, item_id: line.item_id, description: line.description, quantity: line.quantity ?? 1,
      line: reais(line.line_cents), allocated: reais(line.allocated_cents) }))));
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
    for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  for (const table of TABLES) await admin.query(`ANALYZE public.${table}`);
}

/** Uma saída de estoque de uma venda, na ordem em que aconteceu. `sale_id` só na venda do caixa. */
export interface BaixaEmMassa { id: string; product_id: string; origin_kind: 'venda' | 'pdv_venda'; origin_id: string; created_at: string; cost_cents: number }

/** Baixa uma unidade por linha, com a corrente de saldo de cada produto (abertura e saídas). Devolve o custo total. */
export async function gravarBaixas(admin: Client, scope: EstoqueScope, location: string, baixas: readonly BaixaEmMassa[]): Promise<number> {
  const left = new Map<string, { units: number; cents: number }>();
  for (const { product_id, cost_cents } of baixas) {
    const now = left.get(product_id) ?? { units: 0, cents: 0 };
    left.set(product_id, { units: now.units + 1, cents: now.cents + cost_cents });
  }
  const opening = [...left].map(([product, { units, cents }]) => ({ id: product, product_id: product, sale_id: null as string | null, movement_type: 'opening_balance', quantity: units, previous_stock: 0, value_cents: cents, previous_value: 0,
    origin_kind: 'saldo_inicial', origin_id: product, created_at: '2026-11-01T12:00:00Z' }));
  const rows = [...opening, ...baixas.map((baixa) => {
    const now = left.get(baixa.product_id)!;
    const row = { id: baixa.id, product_id: baixa.product_id, sale_id: baixa.origin_kind === 'pdv_venda' ? baixa.origin_id : null, movement_type: baixa.origin_kind === 'venda' ? 'sale_output' : 'pos_sale', quantity: -1,
      previous_stock: now.units, value_cents: -baixa.cost_cents, previous_value: now.cents, origin_kind: baixa.origin_kind, origin_id: baixa.origin_id, created_at: baixa.created_at };
    left.set(baixa.product_id, { units: now.units - 1, cents: now.cents - baixa.cost_cents });
    return row;
  })];
  await admin.query('BEGIN');
  try {
    await adminCompanyScope(admin, scope, true);
    await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER USER');
    await admin.query("INSERT INTO public.inventory_locations (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'MASSA', 'Depósito SINTETICO', 'teste:fix-rev-a')", [location, scope.tenantId, scope.companyId]);
    await inserir(admin, `INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, sale_id, location_id, movement_type, quantity, previous_stock, resulting_stock, value_cents,
        previous_value_cents, resulting_value_cents, origin_kind, origin_id, effect_key, fingerprint, created_at, created_by)
      SELECT r.id, $1, $2, r.product_id, r.sale_id, '${location}'::uuid, r.movement_type, r.quantity, r.previous_stock, r.previous_stock + r.quantity, r.value_cents, r.previous_value, r.previous_value + r.value_cents,
             r.origin_kind, r.origin_id, 'massa:' || r.id, pg_catalog.repeat('0', 64), r.created_at, 'teste:fix-rev-a'
        FROM jsonb_to_recordset($3::jsonb) AS r(id uuid, product_id uuid, sale_id uuid, movement_type text, quantity numeric, previous_stock numeric, value_cents bigint, previous_value bigint,
             origin_kind text, origin_id text, created_at timestamptz)`, scope, rows);
    await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER USER');
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  await admin.query('ANALYZE public.inventory_stock_movements');
  return baixas.reduce((sum, baixa) => sum + baixa.cost_cents, 0);
}

/** Tira as saídas antes das vendas e libera o espaço: senão, apagar cada venda do caixa percorre todas elas. */
export async function apagarBaixas(admin: Client, scope: EstoqueScope): Promise<void> {
  await admin.query('BEGIN');
  await adminCompanyScope(admin, scope, true);
  await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER USER');
  await admin.query('DELETE FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
  await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER USER');
  await admin.query('COMMIT');
  await admin.query('VACUUM (ANALYZE) public.inventory_stock_movements');
}

/** Terminal e turno do caixa, abertos por `owner`. */
export async function abrirTurno(admin: Client, scope: EstoqueScope, ids: { terminal: string; register: string }, input: { unit?: string | null; owner?: string | null; operator?: string; openedAt?: string } = {}): Promise<void> {
  const unit = input.unit ?? null;
  await adminCompanyScope(admin, scope);
  await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unit ?? '']);
  await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, $4, 'Caixa SINTETICO', $5, 'teste', 'teste')`,
    [ids.terminal, scope.tenantId, scope.companyId, unit, `RA-${ids.terminal.slice(0, 8).toUpperCase()}`]);
  await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, 'fechado', 0, 0, $7, $8)`, [ids.register, scope.tenantId, scope.companyId, unit, ids.terminal, input.operator ?? 'Bruno SINTETICO', input.openedAt ?? '2026-01-01T12:00:00Z',
    input.owner === undefined ? 'u-bruno' : input.owner]);
}

/** Pessoas (clientes) com ids dados. */
export async function gravarClientes(admin: Client, scope: EstoqueScope, ids: readonly string[]): Promise<void> {
  await adminCompanyScope(admin, scope);
  for (const [index, id] of ids.entries()) {
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer']::text[], $4, 'dono', 'teste', 'teste')`, [id, scope.tenantId, scope.companyId, `Cliente ${String.fromCharCode(65 + index)} SINTETICO`]);
  }
}

/** O espelho em Vendas de uma venda do caixa, com o id e a marca que a ponte do caixa grava. */
export function espelhoDe(scope: EstoqueScope, sale: VendaCaixa, input: { id: string; number: number; party: string; item: string; issueDate?: string; status?: string }): VendaVendas {
  return {
    id: posMirrorSaleId(scope, sale.id), number: input.number, party_id: input.party, salesperson_id: null, issue_date: input.issueDate ?? sale.business_date, origin: 'pdv', owner_id: 'sistema:pdv',
    status: input.status ?? (sale.status === 'cancelada' ? 'cancelada' : 'confirmada'), internal_notes: JSON.stringify({ pdvSaleId: sale.id }),
    lines: [{ id: input.id, item_id: input.item, description: 'Venda do caixa SINTETICO', line_cents: sale.total_cents, allocated_cents: 0 }],
  };
}

/** Pessoas e vendedores ficam de fora da limpeza comum do estoque: saem aqui, depois das vendas. */
export async function apagarClientes(admin: Client, scope: EstoqueScope): Promise<void> {
  await adminCompanyScope(admin, scope);
  for (const table of ['salespeople', 'parties']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [scope.tenantId, scope.companyId]);
}
