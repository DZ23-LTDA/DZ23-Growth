import { sql, type SQL } from 'drizzle-orm';

import { assertSafeCents } from '../../../../shared/src/money.js';
import { numericToQtyMilli } from '../../../../shared/src/quantity.js';

import type { DatabaseTransaction } from '../../database/connection/client.js';

/*
 * F6-C1 (REQ-F6-004, REQ-F6-034): leitor do relatório de compras. SÓ LÊ, no `tx` recebido (a transação READ ONLY
 * REPEATABLE READ do motor, com o escopo da empresa já ligado): nenhuma escrita, nenhuma segunda conexão
 * (`f6-relatorios-so-leem.test.ts`, `f5-sem-segunda-conexao.test.ts`). Não usa nem altera `purchases/*`.
 *
 * Fontes: `purchase_orders`/`purchase_order_lines` (emissão = aprovação; em aberto), `purchase_receipts`/
 * `purchase_receipt_lines` (entradas pela confirmação), `purchase_returns`/`purchase_return_lines` (devoluções pela
 * confirmação) e `inventory_stock_movements` (conferência: tipos purchase_receipt e purchase_return).
 *
 * Regras de escopo, sempre em AND (nunca ampliam):
 * - inquilino e empresa da sessão em toda tabela (além do RLS);
 * - unidade: `null` = dono (todas); lista (mesmo vazia) = `business_unit_id IS NULL OR business_unit_id = ANY(lista)` —
 *   lista vazia = só registros sem unidade, NUNCA "sem filtro" (mesma regra das listas de compras, `order.repository.ts`);
 * - "só os seus" de compras: `created_by` = quem vê (pedido e recebimento pelo autor; devolução pelo autor do
 *   recebimento de origem, o alcance que a F5-C5 usa);
 * - período: instantes [início, fim) já convertidos do dia de negócio no fuso da empresa (`zonedInstant`);
 * - todo valor vai como parâmetro do drizzle (`$n`); só identificadores fixos entram no texto.
 * Dinheiro chega como texto (`::text`) e vira inteiro seguro; quantidade `numeric(15,3)` vira milésimos.
 */

export type PurchasesGroupBy = 'fornecedor' | 'produto' | 'mes' | 'total';

export interface PurchasesReaderQuery {
  tenantId: string;
  companyId: string;
  /** Fuso da empresa (nome IANA): usado só para a chave do mês. */
  timeZone: string;
  /** Início do período (inclusivo). */
  start: Date;
  /** Fim do período (exclusivo): meia-noite do dia seguinte ao último dia, no fuso da empresa. */
  end: Date;
  groupBy: PurchasesGroupBy;
  supplierIds: string[];
  productIds: string[];
  locationIds: string[];
  /** `null` só para o dono (todas as unidades); senão SEMPRE lista (vazia = só registros sem unidade). */
  businessUnitIds: string[] | null;
  /** "Só os seus" de compras: o autor; `null` = todos. */
  ownerId: string | null;
}

export interface PurchasesOrderFact { key: string; ordersIssued: number; orderValueCents: number }
export interface PurchasesAmountFact { key: string; cents: number }
export interface PurchasesOpenLineFact { key: string; lineTotalCents: number; qtyMilli: number; receivedQtyMilli: number }

export interface PurchasesReader {
  /** Pedidos emitidos (aprovados) no período, não cancelados até o fim dele: contagem distinta e Σ valor das linhas. */
  orders(tx: DatabaseTransaction, query: PurchasesReaderQuery): Promise<PurchasesOrderFact[]>;
  /** Σ custo de entrada dos itens dos recebimentos confirmados no período. */
  entries(tx: DatabaseTransaction, query: PurchasesReaderQuery): Promise<PurchasesAmountFact[]>;
  /** Σ valor das linhas das devoluções de compra confirmadas no período. */
  returns(tx: DatabaseTransaction, query: PurchasesReaderQuery): Promise<PurchasesAmountFact[]>;
  /** Linhas de pedido emitidas até o fim do período e não canceladas até ele, com a quantidade entregue até ele. */
  openLines(tx: DatabaseTransaction, query: PurchasesReaderQuery): Promise<PurchasesOpenLineFact[]>;
  /** Conferência: Σ valor (com sinal) dos movimentos purchase_receipt e purchase_return do razão no período. */
  ledgerNet(tx: DatabaseTransaction, query: PurchasesReaderQuery): Promise<number>;
  /** Nome do fornecedor ou do produto de cada chave (só `fornecedor` e `produto`). */
  labels(tx: DatabaseTransaction, query: PurchasesReaderQuery, keys: readonly string[]): Promise<Map<string, string>>;
}

type Row = Record<string, unknown>;

async function rowsOf(tx: DatabaseTransaction, query: SQL): Promise<Row[]> {
  const result = await tx.execute(query);
  return result.rows as Row[];
}

function centsOf(value: unknown): number {
  const text = typeof value === 'number' ? String(value) : String(value ?? '');
  if (!/^-?\d+$/u.test(text)) throw new Error('REPORT_PURCHASES_DB_CENTS_INVALID');
  return assertSafeCents(Number(text));
}

function countOf(value: unknown): number {
  const text = String(value ?? '');
  if (!/^\d+$/u.test(text)) throw new Error('REPORT_PURCHASES_DB_COUNT_INVALID');
  const count = Number(text);
  if (!Number.isSafeInteger(count)) throw new Error('REPORT_PURCHASES_DB_COUNT_INVALID');
  return count;
}

function textArray(values: readonly string[]): SQL {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

/** Filtro opcional por lista de ids (vazia = sem filtro: é escolha de quem vê, não escopo de acesso). */
function inList(column: SQL, values: readonly string[]): SQL {
  return values.length === 0 ? sql`` : sql` AND ${column}::text = ANY(${textArray(values)})`;
}

/** Escopo de unidade: `null` só para o dono; lista (mesmo vazia) mantém o filtro (registros sem unidade sempre visíveis). */
function unitScope(column: SQL, unitIds: string[] | null): SQL {
  return unitIds === null ? sql`` : sql` AND (${column} IS NULL OR ${column}::text = ANY(${textArray(unitIds)}))`;
}

function ownerScope(column: SQL, ownerId: string | null): SQL {
  return ownerId === null ? sql`` : sql` AND ${column} = ${ownerId}`;
}

/** Chave do grupo: id do fornecedor ou do produto, mês do evento no fuso da empresa, ou '' (total). */
function groupKey(query: PurchasesReaderQuery, columns: { supplier: SQL; product: SQL; at: SQL }): SQL {
  switch (query.groupBy) {
    case 'fornecedor': return sql`${columns.supplier}::text`;
    case 'produto': return sql`${columns.product}::text`;
    case 'mes': return sql`pg_catalog.to_char(${columns.at} AT TIME ZONE ${query.timeZone}, 'YYYY-MM')`;
    case 'total': return sql`''::text`;
  }
}

/** Pedido que vale no fim do período: aprovado (ou além) e não cancelado até o fim. */
function issuedOrderAt(query: PurchasesReaderQuery): SQL {
  return sql`o.status IN ('aprovado', 'parcialmente_recebido', 'recebido', 'cancelado') AND o.approved_at IS NOT NULL
    AND NOT (o.status = 'cancelado' AND o.cancelled_at < ${query.end})`;
}

function orderFilters(query: PurchasesReaderQuery): SQL {
  return sql`o.tenant_id = ${query.tenantId} AND o.company_id = ${query.companyId}
    AND l.tenant_id = o.tenant_id AND l.company_id = o.company_id
    ${inList(sql`o.supplier_party_id`, query.supplierIds)}${inList(sql`o.location_id`, query.locationIds)}${inList(sql`l.product_id`, query.productIds)}
    ${unitScope(sql`o.business_unit_id`, query.businessUnitIds)}${ownerScope(sql`o.created_by`, query.ownerId)}`;
}

export const postgresPurchasesReader: PurchasesReader = {
  async orders(tx, query) {
    const key = groupKey(query, { supplier: sql`o.supplier_party_id`, product: sql`l.product_id`, at: sql`o.approved_at` });
    const rows = await rowsOf(tx, sql`
      SELECT ${key} AS group_key, pg_catalog.count(DISTINCT o.id)::text AS orders_issued, COALESCE(pg_catalog.sum(l.line_total_cents), 0)::text AS order_value_cents
        FROM public.purchase_orders AS o
        JOIN public.purchase_order_lines AS l ON l.order_id = o.id
       WHERE ${orderFilters(query)}
         AND ${issuedOrderAt(query)}
         AND o.approved_at >= ${query.start} AND o.approved_at < ${query.end}
       GROUP BY 1
       ORDER BY 1`);
    return rows.map((row) => ({ key: String(row.group_key), ordersIssued: countOf(row.orders_issued), orderValueCents: centsOf(row.order_value_cents) }));
  },

  async entries(tx, query) {
    const key = groupKey(query, { supplier: sql`r.supplier_party_id`, product: sql`rl.product_id`, at: sql`r.confirmed_at` });
    const rows = await rowsOf(tx, sql`
      SELECT ${key} AS group_key, COALESCE(pg_catalog.sum(rl.cost_cents), 0)::text AS cents
        FROM public.purchase_receipts AS r
        JOIN public.purchase_receipt_lines AS rl ON rl.receipt_id = r.id
       WHERE r.tenant_id = ${query.tenantId} AND r.company_id = ${query.companyId}
         AND rl.tenant_id = r.tenant_id AND rl.company_id = r.company_id
         AND r.status = 'confirmado' AND r.confirmed_at >= ${query.start} AND r.confirmed_at < ${query.end}
         ${inList(sql`r.supplier_party_id`, query.supplierIds)}${inList(sql`r.location_id`, query.locationIds)}${inList(sql`rl.product_id`, query.productIds)}
         ${unitScope(sql`r.business_unit_id`, query.businessUnitIds)}${ownerScope(sql`r.created_by`, query.ownerId)}
       GROUP BY 1
       ORDER BY 1`);
    return rows.map((row) => ({ key: String(row.group_key), cents: centsOf(row.cents) }));
  },

  async returns(tx, query) {
    const key = groupKey(query, { supplier: sql`rt.supplier_party_id`, product: sql`rtl.product_id`, at: sql`rt.confirmed_at` });
    const rows = await rowsOf(tx, sql`
      SELECT ${key} AS group_key, COALESCE(pg_catalog.sum(rtl.value_cents), 0)::text AS cents
        FROM public.purchase_returns AS rt
        JOIN public.purchase_return_lines AS rtl ON rtl.return_id = rt.id
        JOIN public.purchase_receipts AS r ON r.id = rt.receipt_id
       WHERE rt.tenant_id = ${query.tenantId} AND rt.company_id = ${query.companyId}
         AND rtl.tenant_id = rt.tenant_id AND rtl.company_id = rt.company_id
         AND r.tenant_id = rt.tenant_id AND r.company_id = rt.company_id
         AND rt.status = 'confirmada' AND rt.confirmed_at >= ${query.start} AND rt.confirmed_at < ${query.end}
         ${inList(sql`rt.supplier_party_id`, query.supplierIds)}${inList(sql`rt.location_id`, query.locationIds)}${inList(sql`rtl.product_id`, query.productIds)}
         ${unitScope(sql`rt.business_unit_id`, query.businessUnitIds)}${ownerScope(sql`r.created_by`, query.ownerId)}
       GROUP BY 1
       ORDER BY 1`);
    return rows.map((row) => ({ key: String(row.group_key), cents: centsOf(row.cents) }));
  },

  async openLines(tx, query) {
    const key = groupKey(query, { supplier: sql`o.supplier_party_id`, product: sql`l.product_id`, at: sql`o.approved_at` });
    const rows = await rowsOf(tx, sql`
      SELECT ${key} AS group_key, l.id::text AS line_id, l.line_total_cents::text AS line_total_cents, l.qty::text AS qty,
             COALESCE(delivered.qty, 0)::text AS received_qty
        FROM public.purchase_orders AS o
        JOIN public.purchase_order_lines AS l ON l.order_id = o.id
        LEFT JOIN LATERAL (
          SELECT pg_catalog.sum(rl.qty) AS qty
            FROM public.purchase_receipt_lines AS rl
            JOIN public.purchase_receipts AS r ON r.id = rl.receipt_id
           WHERE rl.tenant_id = l.tenant_id AND rl.company_id = l.company_id AND rl.order_line_id = l.id
             AND r.tenant_id = rl.tenant_id AND r.company_id = rl.company_id
             AND r.status = 'confirmado' AND r.confirmed_at < ${query.end}
        ) AS delivered ON true
       WHERE ${orderFilters(query)}
         AND ${issuedOrderAt(query)}
         AND o.approved_at < ${query.end}
       ORDER BY 1, 2`);
    return rows.map((row) => ({
      key: String(row.group_key),
      lineTotalCents: centsOf(row.line_total_cents),
      qtyMilli: numericToQtyMilli(String(row.qty)),
      receivedQtyMilli: numericToQtyMilli(String(row.received_qty)),
    }));
  },

  async ledgerNet(tx, query) {
    // Fonte independente das tabelas de compras para o valor: o razão de estoque. Fornecedor e autor vêm do documento de
    // origem do movimento (recebimento ou devolução → recebimento de origem); produto, depósito e unidade, do movimento.
    const rows = await rowsOf(tx, sql`
      SELECT COALESCE(pg_catalog.sum(m.value_cents), 0)::text AS cents
        FROM public.inventory_stock_movements AS m
        LEFT JOIN public.purchase_receipts AS r
          ON m.movement_type = 'purchase_receipt' AND r.tenant_id = m.tenant_id AND r.company_id = m.company_id AND r.id::text = m.origin_id
        LEFT JOIN public.purchase_returns AS rt
          ON m.movement_type = 'purchase_return' AND rt.tenant_id = m.tenant_id AND rt.company_id = m.company_id AND rt.id::text = m.origin_id
        LEFT JOIN public.purchase_receipts AS rr
          ON rr.tenant_id = rt.tenant_id AND rr.company_id = rt.company_id AND rr.id = rt.receipt_id
       WHERE m.tenant_id = ${query.tenantId} AND m.company_id = ${query.companyId}
         AND ((m.movement_type = 'purchase_receipt' AND m.origin_kind = 'purchase_receipt')
           OR (m.movement_type = 'purchase_return' AND m.origin_kind = 'purchase_return'))
         -- FIX-F6-W6: o dia é o do documento. A hora do movimento é a do banco, instantes depois: na meia-noite os dois cairiam em dias
         -- diferentes. A faixa de um dia mantém o índice e deixa de fora movimento longe do documento, que é diferença de verdade.
         AND m.created_at >= ${query.start}::timestamptz - interval '1 day' AND m.created_at < ${query.end}::timestamptz + interval '1 day'
         AND COALESCE(r.confirmed_at, rt.confirmed_at, m.created_at) >= ${query.start} AND COALESCE(r.confirmed_at, rt.confirmed_at, m.created_at) < ${query.end}
         ${inList(sql`COALESCE(r.supplier_party_id, rt.supplier_party_id)`, query.supplierIds)}${inList(sql`m.location_id`, query.locationIds)}
         ${inList(sql`m.product_id`, query.productIds)}
         ${unitScope(sql`m.business_unit_id`, query.businessUnitIds)}${ownerScope(sql`COALESCE(r.created_by, rr.created_by)`, query.ownerId)}`);
    return centsOf(rows[0]?.cents ?? '0');
  },

  async labels(tx, query, keys) {
    if (keys.length === 0 || (query.groupBy !== 'fornecedor' && query.groupBy !== 'produto')) return new Map();
    const table = query.groupBy === 'fornecedor' ? sql`public.parties` : sql`public.catalog_items`;
    const rows = await rowsOf(tx, sql`
      SELECT t.id::text AS id, t.name AS name
        FROM ${table} AS t
       WHERE t.tenant_id = ${query.tenantId} AND t.company_id = ${query.companyId} AND t.id::text = ANY(${textArray(keys)})
       ORDER BY 1`);
    return new Map(rows.map((row) => [String(row.id), String(row.name)]));
  },
};
