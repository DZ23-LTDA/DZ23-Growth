import { sql } from 'drizzle-orm';

import { numericToQtyMilli } from '../../../../shared/src/quantity.js';
import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { POS_PAYMENT_METHODS } from '../sales-v2/sale-v2.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../../database/index.js';
import type { PosPaymentMethod } from '../pos.types.js';
import type {
  PosReportItemRow, PosReportPaymentRow, PosReportSaleRow, PosSalesReportReadQuery, PosSalesReportReadResult, PosSalesReportReader, PosSalesReportScope,
} from './pos-sales-report.service.js';

/**
 * F5-R1: leitura do relatório de vendas do caixa no Postgres (tabelas da D1/D3: `pos_sales`, `pos_sale_items`, `pos_sale_payments`,
 * `pos_cash_registers` = turno e `pos_terminals`). Uma transação da empresa e das unidades da sessão (`withTenantScope`, dz23_app com
 * RLS); só SELECT, nenhuma trava, nenhuma escrita. Dinheiro SEMPRE pelas colunas `*_cents` (bigint); quantidade em milésimos inteiros.
 * O recorte de unidade é explícito (além do RLS): sem unidade sempre; com unidade só as da lista; lista vazia = só as sem unidade.
 * O período são dias da empresa: filtra pelo dia gravado na venda (`pos_sales.business_date`, FIX-F6-RISCO), que não muda com o fuso.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const METHODS: ReadonlySet<string> = new Set(POS_PAYMENT_METHODS);

function unitFilter(column: SQL, scope: PosSalesReportScope): SQL {
  const units = [...new Set(scope.businessUnitIds)].filter((id) => UUID.test(id)).map((id) => id.toLowerCase());
  if (units.length === 0) return sql`${column} IS NULL`;
  const array = sql`ARRAY[${sql.join(units.map((id) => sql`${id}`), sql`, `)}]::uuid[]`;
  return sql`(${column} IS NULL OR ${column} = ANY (${array}))`;
}

/** bigint do Postgres (texto) → inteiro seguro; nunca `Number` de `numeric` de dinheiro. */
function safeInt(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`POS_REPORT_INTEGER_OUT_OF_RANGE:${String(value)}`);
}

const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function method(value: unknown): PosPaymentMethod {
  if (typeof value === 'string' && METHODS.has(value)) return value as PosPaymentMethod;
  throw new Error(`POS_REPORT_PAYMENT_METHOD_UNKNOWN:${String(value)}`);
}

export class PostgresPosSalesReportReader implements PosSalesReportReader {
  constructor(private readonly database: DatabaseService) {}

  businessTimeZone(scope: PosSalesReportScope): Promise<string> {
    return this.database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, (tx) => readCompanyTimeZone(tx, scope));
  }

  async read(scope: PosSalesReportScope, query: PosSalesReportReadQuery): Promise<PosSalesReportReadResult> {
    // Id fora do formato nunca existe: 404 sem ir ao banco.
    if (query.shiftId !== null && !UUID.test(query.shiftId)) return { kind: 'shift_not_found' };
    if (query.terminalId !== null && !UUID.test(query.terminalId)) return { kind: 'terminal_not_found' };
    const { tenantId, companyId } = scope;
    return this.database.withTenantScope({ tenantId, companyId, businessUnitIds: [...scope.businessUnitIds] }, async (tx) => {
      if (query.shiftId !== null) {
        const owner = query.visibleOwnerId !== null ? sql` AND r.created_by = ${query.visibleOwnerId}` : sql``;
        const shift = await tx.execute(sql`
          SELECT 1 AS found FROM public.pos_cash_registers AS r
           WHERE r.tenant_id = ${tenantId} AND r.company_id = ${companyId} AND r.id = ${query.shiftId.toLowerCase()}::uuid AND r.deleted_at IS NULL
             AND ${unitFilter(sql`r.business_unit_id`, scope)}${owner}`);
        if (shift.rows.length === 0) return { kind: 'shift_not_found' };
      }
      if (query.terminalId !== null) {
        const terminal = await tx.execute(sql`
          SELECT 1 AS found FROM public.pos_terminals AS t
           WHERE t.tenant_id = ${tenantId} AND t.company_id = ${companyId} AND t.id = ${query.terminalId.toLowerCase()}::uuid
             AND ${unitFilter(sql`t.business_unit_id`, scope)}`);
        if (terminal.rows.length === 0) return { kind: 'terminal_not_found' };
      }

      const conditions: SQL[] = [
        sql`s.tenant_id = ${tenantId}`, sql`s.company_id = ${companyId}`, sql`s.deleted_at IS NULL`,
        unitFilter(sql`s.business_unit_id`, scope),
        // FIX-F6-RISCO: o dia gravado na venda, não o instante no fuso de agora (dia fechado não muda com a troca de fuso).
        sql`s.business_date BETWEEN ${query.from}::date AND ${query.to}::date`,
      ];
      if (query.ownerId !== null) conditions.push(sql`r.created_by = ${query.ownerId}`);
      if (query.shiftId !== null) conditions.push(sql`s.register_id = ${query.shiftId.toLowerCase()}::uuid`);
      if (query.terminalId !== null) conditions.push(sql`s.terminal_id = ${query.terminalId.toLowerCase()}::uuid`);
      const where = sql.join(conditions, sql` AND `);
      const from = sql`FROM public.pos_sales AS s
        LEFT JOIN public.pos_cash_registers AS r ON r.id = s.register_id AND r.tenant_id = s.tenant_id AND r.company_id = s.company_id`;

      const counted = await tx.execute(sql`SELECT pg_catalog.count(*)::text AS n ${from} WHERE ${where}`);
      const count = safeInt(((counted.rows[0] ?? {}) as Record<string, unknown>).n ?? 0);
      if (count > query.maxSales) return { kind: 'too_large', count };
      if (count === 0) return { kind: 'ok', sales: [], items: [], payments: [] };

      const sales = await tx.execute(sql`
        SELECT s.id::text AS id, s.created_at, s.business_date::text AS business_date, s.status, r.created_by AS owner_id, r.operator, s.vendor, s.client_id,
               s.terminal_id::text AS terminal_id, t.name AS terminal_name, s.register_id::text AS shift_id,
               s.total_cents::text AS total_cents, s.discount_cents::text AS discount_cents, s.change_cents::text AS change_cents
          ${from}
          LEFT JOIN public.pos_terminals AS t ON t.id = s.terminal_id AND t.tenant_id = s.tenant_id AND t.company_id = s.company_id
         WHERE ${where}
         ORDER BY s.created_at, s.id`);
      const selected = sql`SELECT s.id ${from} WHERE ${where}`;
      const items = await tx.execute(sql`
        SELECT i.sale_id::text AS sale_id, i.product_id, i.name, i.quantity::text AS quantity, i.unit_price_cents::text AS unit_price_cents,
               i.discount_cents::text AS discount_cents
          FROM public.pos_sale_items AS i
         WHERE i.tenant_id = ${tenantId} AND i.company_id = ${companyId} AND i.sale_id IN (${selected})
         ORDER BY i.sale_id, i.created_at, i.id`);
      const payments = await tx.execute(sql`
        SELECT p.sale_id::text AS sale_id, p.method, p.amount_cents::text AS amount_cents
          FROM public.pos_sale_payments AS p
         WHERE p.tenant_id = ${tenantId} AND p.company_id = ${companyId} AND p.sale_id IN (${selected})
         ORDER BY p.sale_id, p.created_at, p.id`);

      return {
        kind: 'ok',
        sales: (sales.rows as Array<Record<string, unknown>>).map((row): PosReportSaleRow => ({
          id: String(row.id), createdAt: iso(row.created_at), businessDate: String(row.business_date), status: row.status === 'cancelada' ? 'cancelada' : 'concluida',
          ownerId: textOrNull(row.owner_id), operator: textOrNull(row.operator), vendor: textOrNull(row.vendor), clientId: textOrNull(row.client_id),
          terminalId: textOrNull(row.terminal_id), terminalName: textOrNull(row.terminal_name), shiftId: String(row.shift_id),
          totalCents: safeInt(row.total_cents), discountCents: safeInt(row.discount_cents), changeCents: safeInt(row.change_cents),
        })),
        items: (items.rows as Array<Record<string, unknown>>).map((row): PosReportItemRow => ({
          saleId: String(row.sale_id), productId: String(row.product_id), name: String(row.name), qtyMilli: numericToQtyMilli(String(row.quantity)),
          unitPriceCents: safeInt(row.unit_price_cents), discountCents: safeInt(row.discount_cents),
        })),
        payments: (payments.rows as Array<Record<string, unknown>>).map((row): PosReportPaymentRow => ({
          saleId: String(row.sale_id), method: method(row.method), amountCents: safeInt(row.amount_cents),
        })),
      };
    });
  }
}
