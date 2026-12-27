import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { SalesOrigin } from '../../../../shared/src/sales.js';

/* Apoio de SQL dos leitores do relatório de vendas por canal (somas, linhas e devoluções): só leitura, valores sempre como parâmetro. */

/** Origem das vendas do PDV espelhadas em Vendas (`pos/pos-sales.bridge.ts`). */
export const POS_MIRROR_ORIGIN: SalesOrigin = 'pdv';

/**
 * A venda `alias` é de Vendas, não o espelho de uma venda do caixa. A que nasceu de um orçamento do caixa guardou a origem dele (PEND-278), mas
 * nunca passou pelo caixa: tem documento de origem e não tem a marca do espelho. Sem isto ela não estaria em canal nenhum.
 */
export const notPosMirror = (alias: string): SQL => {
  const t = sql.raw(alias);
  return sql`(${t}.origin <> ${POS_MIRROR_ORIGIN} OR (${t}.source_document_id IS NOT NULL AND COALESCE(${t}.internal_notes, '') NOT LIKE '%"pdvSaleId"%'))`;
};

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** bigint do Postgres (texto) → inteiro seguro; nunca `Number` de `numeric` de dinheiro. */
export function safeInt(value: unknown, label: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`REPORT_SALES_INTEGER_OUT_OF_RANGE:${label}`);
}

export const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;

/**
 * R27-B6: faturamento é a receita da DRE, o preço SEM CBS, IBS, IPI e ICMS-ST cobrados do cliente (dentro ou por fora do preço). O valor sai da
 * composição vigente da venda, nunca de conta refeita aqui; venda sem composição (2026, guia única, MEI) não separa nada e fica como sempre foi.
 */
const currentCompositions = (scope: { tenantId: string; companyId: string }, column: SQL): SQL => sql`SELECT c.id, ${column} AS sale_id, c.cbs_cents + c.ibs_cents + c.other_on_top_cents AS cents
    FROM public.fiscal_price_compositions AS c
   WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND ${column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.fiscal_price_compositions AS newer
     WHERE newer.tenant_id = ${scope.tenantId} AND newer.company_id = ${scope.companyId} AND newer.supersedes_id = c.id)`;
const COMPOSITION_SALE = { vendas: sql.raw('c.sales_document_id'), pdv: sql.raw('c.pos_sale_id') } as const;

/** Junção `tax` (id da composição e imposto cobrado, em centavos) da venda ou da venda do caixa em `sale`; sem composição, nulo. */
export const collectedTaxJoin = (scope: { tenantId: string; companyId: string }, channel: keyof typeof COMPOSITION_SALE, sale: SQL): SQL =>
  sql`LEFT JOIN (${currentCompositions(scope, COMPOSITION_SALE[channel])}) AS tax ON tax.sale_id = ${sale}`;

/** Imposto cobrado em cada item das vendas do caixa: a composição guarda a linha do espelho; o caixa guarda a variação, quando há, como produto. */
export const posItemTaxes = (scope: { tenantId: string; companyId: string }): SQL => sql`SELECT DISTINCT k.sale_id, COALESCE(m.variant_id, m.item_id)::text AS product_id,
      (pg_catalog.sum(cl.payable_cents - cl.net_cents) OVER (PARTITION BY k.sale_id, COALESCE(m.variant_id, m.item_id)))::bigint AS cents
    FROM (${currentCompositions(scope, COMPOSITION_SALE.pdv)}) AS k
    JOIN public.fiscal_price_composition_lines AS cl ON cl.tenant_id = ${scope.tenantId} AND cl.company_id = ${scope.companyId} AND cl.composition_id = k.id
    JOIN public.sales_document_items AS m ON m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.id::text = cl.item_id`;

/** Junção `cl` com a linha `i` da venda na composição; o valor do item é o dela, sem imposto, frete nem outros custos. */
export const saleItemTaxJoin = (scope: { tenantId: string; companyId: string }): SQL => sql`LEFT JOIN public.fiscal_price_composition_lines AS cl
      ON cl.tenant_id = ${scope.tenantId} AND cl.company_id = ${scope.companyId} AND cl.composition_id = tax.id AND cl.item_id = i.id::text`;
export const SALE_ITEM_NET = sql`COALESCE((cl.product_cents - cl.discount_cents) / 100.0, i.line_total - i.allocated_discount)`;

/** Unidade de quem vê: sem unidade sempre; com unidade, só as da lista (lista vazia = só sem unidade, nunca "sem filtro"). */
export function unitFilter(column: SQL, scope: { businessUnitIds: readonly string[] }): SQL {
  const units = [...new Set(scope.businessUnitIds)].filter((id) => UUID.test(id)).map((id) => id.toLowerCase());
  if (units.length === 0) return sql`${column} IS NULL`;
  const array = sql`ARRAY[${sql.join(units.map((id) => sql`${id}`), sql`, `)}]::uuid[]`;
  return sql`(${column} IS NULL OR ${column} = ANY (${array}))`;
}
