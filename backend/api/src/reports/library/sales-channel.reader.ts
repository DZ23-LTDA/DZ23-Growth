import { sql } from 'drizzle-orm';

import { numericToQtyMilli } from '../../../../shared/src/quantity.js';
import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { versionOf } from '../../database/row-version.js';
import { posMirrorSaleId } from '../../pos/pos-mirror-id.js';
import { POS_PAYMENT_METHODS } from '../../pos/sales-v2/sale-v2.types.js';
import { postgresSalesAggregates } from './sales-channel.aggregates.js';
import { POS_MIRROR_ORIGIN, collectedTaxJoin, notPosMirror, rowsOf, safeInt, unitFilter, UUID } from './sales-channel.sql.js';
import { postgresSalesReturns } from './sales-returns.reader.js';

import type { SQL } from 'drizzle-orm';
import type { SalesDocument, SalesDocumentKind, SalesDocumentStatus, SalesOrigin } from '../../../../shared/src/sales.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { PosPaymentMethod } from '../../pos/pos.types.js';
import type {
  PosReportItemRow, PosReportPaymentRow, PosReportSaleRow, PosSalesReportReadQuery, PosSalesReportReadResult, PosSalesReportReader, PosSalesReportScope,
} from '../../pos/reports/index.js';
import type { SalesReportReaders } from '../../sales-reports/index.js';
import type { SalesChannelAggregates } from './sales-channel.aggregates.js';
import type { SalesReturnsFacts, SalesReturnsQuery } from './sales-returns.reader.js';
import type { SalesDocumentSummary, SalesListQuery, SalesListResult, SalesScope } from '../../sales/sales.types.js';

/*
 * F6-C5 (REQ-F6-003, REQ-F6-031): leitores do relatório de vendas consolidadas por canal. SÓ LÊEM, e só no `tx` recebido
 * (a transação READ ONLY REPEATABLE READ do motor: uma conexão por execução; `f5-sem-segunda-conexao.test.ts` varre
 * `reports/`). Não alteram `sales-reports/*` nem `pos/reports/*`: implementam as PORTAS que esses serviços já recebem
 * (`SalesReportReaders` da F2-C8 e `PosSalesReportReader` da F5-R1), para o relatório da biblioteca CHAMAR os serviços
 * existentes com as mesmas regras de soma, no mesmo retrato.
 *
 * - Vendas (F2): `sales_documents` + `sales_document_items`; dinheiro das colunas `numeric(14,2)` lido como centavos
 *   inteiros no próprio banco (`(x * 100)::bigint`, exato em 2 casas), nunca `Number` de reais.
 *   `mode` recorta a origem: `sem_pdv` = `salesBaseExcludingMirrors` (a base do canal Vendas: sem as vendas do PDV
 *   espelhadas em Vendas, origem `pdv`, `pos/pos-sales.bridge.ts`); `so_pdv` = só os espelhos; `todas` = o relatório da F2.
 * - Caixa (F5-R1): as MESMAS consultas do `PostgresPosSalesReportReader` (`pos/reports/pos-sales-report.repository.ts`),
 *   reescritas sobre o `tx` (aquele leitor abre a própria transação); o teste de integração prova que as duas leituras
 *   dão o mesmo relatório no Postgres.
 */

export type SalesOriginMode = 'todas' | 'sem_pdv' | 'so_pdv';

export interface SalesChannelReader {
  /** Portas do relatório de vendas da F2 (`SalesReportService`), lendo no `tx`, recortadas pela origem. */
  salesReaders(tx: DatabaseTransaction, mode: SalesOriginMode): SalesReportReaders;
  /** Porta do relatório do caixa da F5-R1 (`PosSalesReportService`), lendo no `tx`. */
  posReader(tx: DatabaseTransaction): PosSalesReportReader;
  /** Unidades de negócio da empresa (o dono vê o caixa de todas). */
  companyUnitIds(tx: DatabaseTransaction, scope: SalesScope): Promise<string[]>;
  /**
   * FIX-F6-RISCO d: a venda do caixa anterior à 20261222000898 tem o dia do fuso vigente na migração, e o espelho dela em Vendas pode ter o
   * de um fuso anterior. Quanto somar à F2 (que conta o espelho) para comparar as MESMAS vendas do período: espelhos de vendas do período
   * datados fora dele, menos os de vendas de fora datados dentro. Venda gravada depois dela dá zero. Espelho sem venda no caixa não entra: segue diferença.
   */
  posMirrorShiftCents(tx: DatabaseTransaction, scope: SalesScope, period: { from: string; to: string }): Promise<number>;
  /** R27-B6: imposto cobrado em cada venda do caixa que o separou. Sem ela, nenhuma separou. */
  posTaxes?(tx: DatabaseTransaction, scope: SalesScope, saleIds: readonly string[]): Promise<ReadonlyMap<string, number>>;
  /** FIX-REV-A (A2): as somas de cada canal feitas no banco. Sem ela (testes em memória), o relatório soma pelos serviços da F2 e da F5-R1. */
  aggregates?(tx: DatabaseTransaction): SalesChannelAggregates;
  /** FIX-REV-A (M3): devoluções de venda confirmadas no período. Sem ela (testes em memória), não há devolução. */
  returns?(tx: DatabaseTransaction, query: SalesReturnsQuery): Promise<SalesReturnsFacts>;
  /** PEND-278: vendas nascidas de um orçamento do caixa que passaram a contar no canal Vendas, por mês; mês sem diferença não vem. */
  fromPosQuotes?(tx: DatabaseTransaction, scope: SalesScope, period: { from: string; to: string }, ownerId: string | null): Promise<PosQuoteMonth[]>;
}

/** Um mês (AAAA-MM), quantas vendas e quanto somam no faturamento, sem os impostos cobrados do cliente. */
export interface PosQuoteMonth { month: string; count: number; cents: number }

const ALIAS = /^[a-z][a-z0-9_]{0,30}$/u;
const METHODS: ReadonlySet<string> = new Set(POS_PAYMENT_METHODS);

export { POS_MIRROR_ORIGIN };

/**
 * A base do canal Vendas, SEM as vendas do PDV espelhadas (exportada para o construtor, B3/D1): vendas confirmadas
 * (`kind = 'venda'`, `status = 'confirmada'`), não apagadas, da empresa, que não são o espelho de uma venda do caixa. Condição SQL sobre a
 * tabela `public.sales_documents` com o apelido `alias` (padrão `s`).
 */
export function salesBaseExcludingMirrors(scope: SalesScope, alias = 's'): SQL {
  if (!ALIAS.test(alias)) throw new Error('REPORT_SALES_ALIAS_INVALID');
  const t = sql.raw(alias);
  return sql`(${t}.tenant_id = ${scope.tenantId} AND ${t}.company_id = ${scope.companyId} AND ${t}.kind = 'venda' AND ${t}.status = 'confirmada'
    AND ${t}.deleted_at IS NULL AND ${notPosMirror(alias)})`;
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();

function originCondition(mode: SalesOriginMode): SQL {
  if (mode === 'sem_pdv') return notPosMirror('s');
  if (mode === 'so_pdv') return sql`NOT ${notPosMirror('s')}`;
  return sql`TRUE`;
}

const HEADER = sql`s.id::text AS id, s.kind, s.number::text AS number, s.status, s.party_id::text AS party_id, s.salesperson_id::text AS salesperson_id,
  s.issue_date::text AS issue_date, s.discount_type, s.discount_percent_bp, (s.items_total * 100)::bigint::text AS items_cents,
  (s.discount * 100)::bigint::text AS discount_cents, (s.freight * 100)::bigint::text AS freight_cents,
  (s.other_costs * 100)::bigint::text AS other_cents, (s.total * 100)::bigint::text AS total_cents, COALESCE(tax.cents, 0)::text AS tax_cents, s.origin, s.owner_id, s.is_demo,
  s.created_at, s.updated_at, ${versionOf(sql.raw('s.updated_at'))} AS version`;

function headerOf(row: Record<string, unknown>): Omit<SalesDocument, 'items' | 'installments'> {
  // Para o relatório, tudo o que a composição separou fica fora do faturamento, esteja dentro ou por fora do preço combinado.
  const taxesOnTopCents = safeInt(row.tax_cents, 'taxes_on_top');
  const totals = {
    ...(taxesOnTopCents === 0 ? {} : { taxesOnTopCents }),
    itemsCents: safeInt(row.items_cents, 'items_total'),
    discountCents: safeInt(row.discount_cents, 'discount'),
    freightCents: safeInt(row.freight_cents, 'freight'),
    otherCostsCents: safeInt(row.other_cents, 'other_costs'),
    totalCents: safeInt(row.total_cents, 'total'),
  };
  const salespersonId = textOrNull(row.salesperson_id);
  return {
    id: String(row.id),
    kind: String(row.kind) as SalesDocumentKind,
    number: safeInt(row.number, 'number'),
    status: String(row.status) as SalesDocumentStatus,
    partyId: String(row.party_id),
    ...(salespersonId ? { salespersonId } : {}),
    issueDate: String(row.issue_date),
    discount: row.discount_type === 'percentual'
      ? { type: 'percentual', value: typeof row.discount_percent_bp === 'number' ? row.discount_percent_bp : 0 }
      : { type: 'valor', value: totals.discountCents },
    freightCents: totals.freightCents,
    otherCostsCents: totals.otherCostsCents,
    totals,
    origin: String(row.origin) as SalesOrigin,
    ownerId: String(row.owner_id),
    isDemo: row.is_demo === true,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    version: String(row.version),
  };
}

/** Os campos de `SalesListQuery` que o `SalesReportService` usa; qualquer outro é recusado (nada é ignorado em silêncio). */
const SUPPORTED_LIST_FIELDS = new Set(['kind', 'status', 'issuedFrom', 'issuedTo', 'ownerIds', 'page', 'pageSize']);

function postgresSalesReaders(tx: DatabaseTransaction, mode: SalesOriginMode): SalesReportReaders {
  const scoped = (scope: SalesScope) => sql`s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.deleted_at IS NULL`;
  return {
    sales: {
      async list(scope: SalesScope, query: SalesListQuery): Promise<SalesListResult> {
        for (const field of Object.keys(query)) {
          if (!SUPPORTED_LIST_FIELDS.has(field)) throw new Error(`REPORT_SALES_LIST_FIELD_UNSUPPORTED:${field}`);
        }
        if (query.ownerIds !== undefined && query.ownerIds.length === 0) return { items: [], total: 0 };
        const statuses = query.status === undefined ? [] : typeof query.status === 'string' ? [query.status] : [...query.status];
        const page = Math.max(1, Math.trunc(query.page ?? 1));
        const pageSize = Math.min(500, Math.max(1, Math.trunc(query.pageSize ?? 20)));
        const conditions: SQL[] = [scoped(scope), originCondition(mode)];
        if (query.kind !== undefined) conditions.push(sql`s.kind = ${query.kind}`);
        if (statuses.length > 0) conditions.push(sql`s.status = ANY(${`{${statuses.join(',')}}`}::text[])`);
        if (query.issuedFrom !== undefined) conditions.push(sql`s.issue_date >= ${query.issuedFrom}::date`);
        if (query.issuedTo !== undefined) conditions.push(sql`s.issue_date <= ${query.issuedTo}::date`);
        if (query.ownerIds !== undefined) conditions.push(sql`s.owner_id = ANY(${sql.param([...query.ownerIds])}::text[])`);
        const where = sql.join(conditions, sql` AND `);
        const counted = rowsOf(await tx.execute(sql`SELECT pg_catalog.count(*)::text AS n FROM public.sales_documents AS s WHERE ${where}`));
        const total = safeInt(counted[0]?.n ?? '0', 'count');
        const rows = rowsOf(await tx.execute(sql`
          SELECT ${HEADER},
                 (SELECT pg_catalog.count(*)::text FROM public.sales_document_items AS line
                   WHERE line.tenant_id = s.tenant_id AND line.company_id = s.company_id AND line.document_id = s.id) AS item_count
            FROM public.sales_documents AS s ${collectedTaxJoin(scope, 'vendas', sql`s.id`)}
           WHERE ${where}
           ORDER BY s.issue_date DESC, s.number DESC, s.id ASC
           LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`));
        return { total, items: rows.map((row): SalesDocumentSummary => ({ ...headerOf(row), itemCount: safeInt(row.item_count, 'item_count') })) };
      },
      async get(scope: SalesScope, id: string): Promise<SalesDocument | null> {
        if (!UUID.test(id)) return null;
        const [header] = rowsOf(await tx.execute(sql`SELECT ${HEADER} FROM public.sales_documents AS s ${collectedTaxJoin(scope, 'vendas', sql`s.id`)}
          WHERE ${scoped(scope)} AND ${originCondition(mode)} AND s.id = ${id.toLowerCase()}::uuid`));
        if (!header) return null;
        const items = rowsOf(await tx.execute(sql`
          SELECT i.id::text AS id, i.item_id::text AS item_id, i.variant_id::text AS variant_id, i.description, i.quantity::text AS quantity,
                 (i.unit_price * 100)::bigint::text AS unit_cents, (i.discount * 100)::bigint::text AS discount_cents,
                 (i.line_total * 100)::bigint::text AS line_cents, (i.allocated_discount * 100)::bigint::text AS allocated_cents
            FROM public.sales_document_items AS i
           WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.document_id = ${id.toLowerCase()}::uuid
           ORDER BY i."position", i.id`));
        return {
          ...headerOf(header),
          items: items.map((row) => {
            const discountCents = safeInt(row.discount_cents, 'item_discount');
            const variantId = textOrNull(row.variant_id);
            return {
              id: String(row.id),
              itemId: String(row.item_id),
              ...(variantId ? { variantId } : {}),
              description: String(row.description),
              quantity: String(row.quantity),
              unitPriceCents: safeInt(row.unit_cents, 'unit_price'),
              ...(discountCents > 0 ? { discountCents } : {}),
              lineTotalCents: safeInt(row.line_cents, 'line_total'),
              allocatedDiscountCents: safeInt(row.allocated_cents, 'allocated_discount'),
            };
          }),
          // As parcelas não são lidas: o relatório de vendas (F2-C8) não as usa (recebíveis vêm do financeiro, fora daqui).
          installments: [],
        };
      },
    },
    receivables: {
      // O relatório da biblioteca chama o serviço da F2 com `canSeeReceivables: false`: o financeiro nunca é lido aqui.
      async statusForSale(): Promise<never> {
        throw new Error('REPORT_SALES_RECEIVABLES_NOT_READ');
      },
    },
    parties: {
      async get(scope: SalesScope, id: string): Promise<{ name: string } | null> {
        if (!UUID.test(id)) return null;
        const [row] = rowsOf(await tx.execute(sql`SELECT p.name FROM public.parties AS p
          WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${id.toLowerCase()}::uuid`));
        return row ? { name: String(row.name) } : null;
      },
    },
    salespeople: {
      async getSalesperson(scope: SalesScope, id: string): Promise<{ name: string } | null> {
        if (!UUID.test(id)) return null;
        const [row] = rowsOf(await tx.execute(sql`SELECT sp.name FROM public.salespeople AS sp
          WHERE sp.tenant_id = ${scope.tenantId} AND sp.company_id = ${scope.companyId} AND sp.id = ${id.toLowerCase()}::uuid`));
        return row ? { name: String(row.name) } : null;
      },
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Caixa (F5-R1): as consultas do `PostgresPosSalesReportReader`, no `tx` do relatório.
 * ---------------------------------------------------------------------------------------------- */

function method(value: unknown): PosPaymentMethod {
  if (typeof value === 'string' && METHODS.has(value)) return value as PosPaymentMethod;
  throw new Error(`REPORT_SALES_POS_PAYMENT_METHOD_UNKNOWN:${String(value)}`);
}

function postgresPosReader(tx: DatabaseTransaction): PosSalesReportReader {
  return {
    businessTimeZone: (scope) => readCompanyTimeZone(tx, scope),
    async read(scope: PosSalesReportScope, query: PosSalesReportReadQuery): Promise<PosSalesReportReadResult> {
      if (query.shiftId !== null && !UUID.test(query.shiftId)) return { kind: 'shift_not_found' };
      if (query.terminalId !== null && !UUID.test(query.terminalId)) return { kind: 'terminal_not_found' };
      const { tenantId, companyId } = scope;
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

      const counted = rowsOf(await tx.execute(sql`SELECT pg_catalog.count(*)::text AS n ${from} WHERE ${where}`));
      const count = safeInt(counted[0]?.n ?? '0', 'pos_count');
      if (count > query.maxSales) return { kind: 'too_large', count };
      if (count === 0) return { kind: 'ok', sales: [], items: [], payments: [] };

      const sales = rowsOf(await tx.execute(sql`
        SELECT s.id::text AS id, s.created_at, s.business_date::text AS business_date, s.status, r.created_by AS owner_id, r.operator, s.vendor, s.client_id,
               s.terminal_id::text AS terminal_id, t.name AS terminal_name, s.register_id::text AS shift_id,
               s.total_cents::text AS total_cents, s.discount_cents::text AS discount_cents, s.change_cents::text AS change_cents
          ${from}
          LEFT JOIN public.pos_terminals AS t ON t.id = s.terminal_id AND t.tenant_id = s.tenant_id AND t.company_id = s.company_id
         WHERE ${where}
         ORDER BY s.created_at, s.id`));
      const selected = sql`SELECT s.id ${from} WHERE ${where}`;
      const items = rowsOf(await tx.execute(sql`
        SELECT i.sale_id::text AS sale_id, i.product_id, i.name, i.quantity::text AS quantity, i.unit_price_cents::text AS unit_price_cents,
               i.discount_cents::text AS discount_cents
          FROM public.pos_sale_items AS i
         WHERE i.tenant_id = ${tenantId} AND i.company_id = ${companyId} AND i.sale_id IN (${selected})
         ORDER BY i.sale_id, i.created_at, i.id`));
      const payments = rowsOf(await tx.execute(sql`
        SELECT p.sale_id::text AS sale_id, p.method, p.amount_cents::text AS amount_cents
          FROM public.pos_sale_payments AS p
         WHERE p.tenant_id = ${tenantId} AND p.company_id = ${companyId} AND p.sale_id IN (${selected})
         ORDER BY p.sale_id, p.created_at, p.id`));

      return {
        kind: 'ok',
        sales: sales.map((row): PosReportSaleRow => ({
          id: String(row.id), createdAt: iso(row.created_at), businessDate: String(row.business_date), status: row.status === 'cancelada' ? 'cancelada' : 'concluida',
          ownerId: textOrNull(row.owner_id), operator: textOrNull(row.operator), vendor: textOrNull(row.vendor), clientId: textOrNull(row.client_id),
          terminalId: textOrNull(row.terminal_id), terminalName: textOrNull(row.terminal_name), shiftId: String(row.shift_id),
          totalCents: safeInt(row.total_cents, 'pos_total'), discountCents: safeInt(row.discount_cents, 'pos_discount'),
          changeCents: safeInt(row.change_cents, 'pos_change'),
        })),
        items: items.map((row): PosReportItemRow => ({
          saleId: String(row.sale_id), productId: String(row.product_id), name: String(row.name), qtyMilli: numericToQtyMilli(String(row.quantity)),
          unitPriceCents: safeInt(row.unit_price_cents, 'pos_unit_price'), discountCents: safeInt(row.discount_cents, 'pos_item_discount'),
        })),
        payments: payments.map((row): PosReportPaymentRow => ({
          saleId: String(row.sale_id), method: method(row.method), amountCents: safeInt(row.amount_cents, 'pos_payment'),
        })),
      };
    },
  };
}

/** Postgres: os leitores sobre o `tx` do relatório (nenhuma conexão própria). */
export const postgresSalesChannelReader: SalesChannelReader = Object.freeze<SalesChannelReader>({
  salesReaders: postgresSalesReaders,
  posReader: postgresPosReader,
  aggregates: postgresSalesAggregates,
  returns: postgresSalesReturns,
  async posTaxes(tx: DatabaseTransaction, scope: SalesScope, saleIds: readonly string[]) {
    const rows = rowsOf(await tx.execute(sql`SELECT s.id::text AS id, tax.cents::text AS cents FROM public.pos_sales AS s ${collectedTaxJoin(scope, 'pdv', sql`s.id`)}
      WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.id = ANY (${sql.param([...saleIds])}::uuid[]) AND tax.cents IS NOT NULL`));
    return new Map(rows.map((row) => [String(row.id), safeInt(row.cents, 'pos_taxes')]));
  },
  async companyUnitIds(tx: DatabaseTransaction, scope: SalesScope): Promise<string[]> {
    const rows = rowsOf(await tx.execute(sql`SELECT u.id::text AS id FROM public.business_units AS u
      WHERE u.tenant_id = ${scope.tenantId} AND u.company_id::text = ${scope.companyId} ORDER BY u.id`));
    return rows.map((row) => String(row.id).toLowerCase());
  },
  async posMirrorShiftCents(tx: DatabaseTransaction, scope: SalesScope, { from, to }): Promise<number> {
    // Só as vendas perto das bordas podem ter o espelho do outro lado: dois fusos nunca se afastam mais de um dia (folga de dois).
    const near = rowsOf(await tx.execute(sql`
      SELECT d.id, (d.day BETWEEN ${from}::date AND ${to}::date) AS inside
        FROM (SELECT s.id::text AS id, s.business_date AS day FROM public.pos_sales AS s
               WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.deleted_at IS NULL AND s.status = 'concluida'
                 AND s.business_date BETWEEN ${from}::date - 2 AND ${to}::date + 2) AS d
       WHERE d.day < ${from}::date + 2 OR d.day > ${to}::date - 2`));
    const mirrors = (inside: boolean) => near.filter((row) => (row.inside === true) === inside).map((row) => posMirrorSaleId(scope, String(row.id)));
    const [row] = rowsOf(await tx.execute(sql`
      SELECT COALESCE(SUM(CASE WHEN m.inside THEN (s.total * 100)::bigint ELSE -(s.total * 100)::bigint END), 0)::text AS cents
        FROM (SELECT pg_catalog.unnest(${sql.param(mirrors(true))}::uuid[]) AS id, TRUE AS inside
              UNION ALL SELECT pg_catalog.unnest(${sql.param(mirrors(false))}::uuid[]), FALSE) AS m
        JOIN public.sales_documents AS s ON s.id = m.id AND s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId}
         AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL AND s.origin = ${POS_MIRROR_ORIGIN}
       WHERE (s.issue_date BETWEEN ${from}::date AND ${to}::date) <> m.inside`));
    return safeInt(row?.cents ?? '0', 'mirror_shift');
  },
  async fromPosQuotes(tx: DatabaseTransaction, scope: SalesScope, { from, to }, ownerId): Promise<PosQuoteMonth[]> {
    const rows = rowsOf(await tx.execute(sql`
      SELECT pg_catalog.to_char(s.issue_date, 'YYYY-MM') AS month, pg_catalog.count(*)::text AS n,
             (pg_catalog.sum(s.total) * 100 - COALESCE(pg_catalog.sum(tax.cents), 0))::bigint::text AS cents
        FROM public.sales_documents AS s ${collectedTaxJoin(scope, 'vendas', sql`s.id`)}
       WHERE ${salesBaseExcludingMirrors(scope)} AND s.origin = ${POS_MIRROR_ORIGIN} AND s.issue_date BETWEEN ${from}::date AND ${to}::date
         ${ownerId === null ? sql`` : sql`AND s.owner_id = ${ownerId}`}
       GROUP BY 1 ORDER BY 1`));
    return rows.map((row) => ({ month: String(row.month), count: safeInt(row.n, 'pos_quote_count'), cents: safeInt(row.cents, 'pos_quote_cents') })).filter((row) => row.cents !== 0);
  },
});
