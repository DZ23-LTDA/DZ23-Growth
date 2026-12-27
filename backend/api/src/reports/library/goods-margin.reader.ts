import { sql } from 'drizzle-orm';

import { assertSafeCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { goodsCostBySaleDay } from './cmv.reader.js';
import { APART_SUFFIX, postgresSalesAggregates } from './sales-channel.aggregates.js';
import { POS_MIRROR_ORIGIN, SALE_ITEM_NET, UUID, collectedTaxJoin, rowsOf, safeInt, saleItemTaxJoin, unitFilter } from './sales-channel.sql.js';
import { ledgerLines, resolved } from './sales-returns.reader.js';

import type { SQL } from 'drizzle-orm';
import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { SalesScope } from '../../sales/sales.types.js';
import type { SalesReturnsQuery } from './sales-returns.reader.js';

/*
 * PEND-218: a margem só da MERCADORIA, com a venda e o custo da mesma coisa. Só lê, no `tx` do relatório, a empresa inteira.
 *
 * Venda: os itens de produto e kit dos dois canais, pela mesma soma por item do relatório de vendas (sem desconto, imposto cobrado do cliente,
 * frete nem outros custos), menos a parte de mercadoria das notas de devolução. O tipo do item é o do cadastro; o que o caixa vendeu sem
 * cadastro conta como mercadoria, como no próprio caixa.
 * Custo: o da mesma mercadoria (`goodsCostBySaleDay`). A peça vendida em ordem de serviço leva o custo dela no dia da venda.
 * Item vendido sem custo lançado (nenhuma saída de estoque com valor) fica fora da venda e aparece em `missing`: sem isso a margem dele seria
 * de 100 %. Do kit, valem os componentes que são produto, pela composição de hoje; sem um deles, o kit inteiro fica fora.
 */
export interface GoodsMarginQuery { scope: SalesScope; period: { from: BusinessDate; to: BusinessDate }; start: Date; end: Date; businessUnitIds: readonly string[] }
export interface GoodsMarginFacts { revenueCents: number; costCents: number; missing: readonly string[] }

/** Dos itens e variações pedidos, os que o cadastro diz que são serviço (id em minúsculas). */
async function services(tx: DatabaseTransaction, scope: SalesScope, keys: readonly string[]): Promise<ReadonlySet<string>> {
  const ids = sql`${sql.param([...new Set(keys.filter((key) => UUID.test(key)).map((key) => key.toLowerCase()))])}::uuid[]`;
  const item = sql`t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.type = 'servico'`;
  const rows = rowsOf(await tx.execute(sql`
    SELECT t.id::text AS id FROM public.catalog_items AS t WHERE ${item} AND t.id = ANY (${ids})
    UNION SELECT v.id::text FROM public.catalog_item_variants AS v JOIN public.catalog_items AS t ON t.id = v.item_id AND t.tenant_id = v.tenant_id AND t.company_id = v.company_id
     WHERE ${item} AND v.id = ANY (${ids})`));
  return new Set(rows.map((row) => String(row.id)));
}

/** Frete, seguro e outras despesas dentro da nota `n`, pelo cálculo gravado dela. */
const NOTE_EXTRAS = sql`(SELECT COALESCE(pg_catalog.sum(COALESCE((i.item #>> '{allocated,freightCents}')::bigint, 0) + COALESCE((i.item #>> '{allocated,insuranceCents}')::bigint, 0)
      + COALESCE((i.item #>> '{allocated,otherCents}')::bigint, 0)), 0)
    FROM public.fiscal_tax_calculations AS k CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(k.result -> 'items') AS i(item)
   WHERE k.id = n.calculation_id AND k.tenant_id = n.tenant_key AND k.company_id = n.company_key)`;
const NOTE_IPI_ST = sql`(SELECT COALESCE(pg_catalog.sum((t.line ->> 'amountCents')::bigint), 0)
    FROM public.fiscal_tax_calculations AS k CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(k.result -> 'items') AS i(item)
   CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(COALESCE(i.item -> 'taxes', '[]'::jsonb)) AS t(line)
   WHERE k.id = n.calculation_id AND k.tenant_id = n.tenant_key AND k.company_id = n.company_key AND t.line ->> 'taxKind' IN ('ipi', 'icms_st') AND (t.line ->> 'informative') IS DISTINCT FROM 'true')`;

/** A mercadoria que voltou: o que a devolução tirou do faturamento, sem tributo e sem a parte de frete e despesas da nota. */
async function returnedGoods(tx: DatabaseTransaction, query: SalesReturnsQuery): Promise<number> {
  const rows = rowsOf(await tx.execute(sql`
    SELECT COALESCE(pg_catalog.sum(line.cents) FILTER (WHERE line.tax IS NULL), 0)::text AS cents, (n.document_cents - ${NOTE_IPI_ST})::text AS note_cents, ${NOTE_EXTRAS}::text AS extras
      FROM ${resolved(ledgerLines(query.scope, query.period), query)} GROUP BY n.id`));
  return rows.reduce((sum, row) => {
    const cents = safeInt(row.cents, 'returned');
    const note = safeInt(row.note_cents, 'return_note');
    // Nota desfeita em parte (crédito já usado): o frete sai na mesma proporção.
    const extras = note === 0 ? 0 : Number(divideRoundHalfEven(BigInt(cents) * BigInt(safeInt(row.extras, 'return_extras')), BigInt(note)));
    return assertSafeCents(sum + cents - extras);
  }, 0);
}

const OUTFLOWS = sql`m.location_id IS NOT NULL AND m.value_cents < 0 AND m.movement_type IN ('sale_output', 'pos_sale', 'service_order_consume')`;

/**
 * As vendas do período, dos dois canais, com o que cada item precisa ter de custo e não tem (`lacking`: canal, venda, item da linha, produto que
 * falta). O custo é o da saída da própria venda ou da ordem de serviço dela; a saída do período que não é de venda nenhuma dele também serve.
 */
function lackingCost({ scope, period, start, end, businessUnitIds }: GoodsMarginQuery): SQL {
  const own = (alias: string): SQL => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;
  return sql`
    sold AS MATERIALIZED (
      SELECT 'vendas' AS channel, s.id AS sale_id, s.service_order_id, i.id AS line_id, COALESCE(i.variant_id, i.item_id)::text AS product, i.description AS name
        FROM public.sales_documents AS s JOIN public.sales_document_items AS i ON ${own('i')} AND i.document_id = s.id
       WHERE ${own('s')} AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL AND s.origin <> ${POS_MIRROR_ORIGIN} AND s.issue_date BETWEEN ${period.from}::date AND ${period.to}::date
      UNION ALL
      SELECT 'pdv', s.id, NULL, i.id, pg_catalog.lower(i.product_id), i.name
        FROM public.pos_sales AS s JOIN public.pos_sale_items AS i ON ${own('i')} AND i.sale_id = s.id
       WHERE ${own('s')} AND s.status = 'concluida' AND s.deleted_at IS NULL AND s.business_date BETWEEN ${period.from}::date AND ${period.to}::date AND ${unitFilter(sql`s.business_unit_id`, { businessUnitIds })}
    ),
    registered AS MATERIALIZED (
      SELECT t.id::text AS product, t.type, t.name FROM public.catalog_items AS t WHERE ${own('t')}
      UNION ALL SELECT v.id::text, t.type, t.name FROM public.catalog_item_variants AS v JOIN public.catalog_items AS t ON ${own('t')} AND t.id = v.item_id WHERE ${own('v')}
    ),
    needed AS MATERIALIZED (
      SELECT l.channel, l.sale_id, l.line_id, l.product AS item, l.product, COALESCE(r.name, l.name) AS name FROM sold AS l LEFT JOIN registered AS r ON r.product = l.product
       WHERE r.type IS NULL OR r.type NOT IN ('servico', 'kit')
      UNION ALL
      SELECT l.channel, l.sale_id, l.line_id, l.product, part.product, part.name FROM sold AS l JOIN registered AS r ON r.product = l.product AND r.type = 'kit'
        JOIN public.catalog_kit_components AS c ON ${own('c')} AND c.kit_item_id::text = l.product JOIN registered AS part ON part.product = COALESCE(c.component_variant_id, c.component_item_id)::text AND part.type = 'produto'
    ),
    claims AS MATERIALIZED (SELECT DISTINCT l.sale_id, k.origin FROM sold AS l CROSS JOIN LATERAL (VALUES (l.sale_id::text), (l.service_order_id::text)) AS k(origin) WHERE k.origin IS NOT NULL),
    own_cost AS MATERIALIZED (
      SELECT DISTINCT k.sale_id, m.product_id::text AS product FROM claims AS k JOIN public.inventory_stock_movements AS m
          ON ${own('m')} AND m.origin_kind IN ('venda', 'pdv_venda', 'ordem_servico') AND m.origin_id = k.origin AND ${OUTFLOWS}
      UNION SELECT l.sale_id, m.product_id::text FROM sold AS l JOIN public.inventory_stock_movements AS m ON ${own('m')} AND m.sale_id = l.sale_id AND ${OUTFLOWS} WHERE l.channel = 'pdv'
    ),
    loose_cost AS MATERIALIZED (
      SELECT DISTINCT m.product_id::text AS product FROM public.inventory_stock_movements AS m
        LEFT JOIN public.pos_sales AS p ON ${own('p')} AND p.id = m.sale_id
        LEFT JOIN public.service_orders AS o ON ${own('o')} AND m.movement_type = 'service_order_consume' AND o.id::text = m.origin_id
       WHERE ${own('m')} AND ${OUTFLOWS} AND m.created_at >= ${start} AND m.created_at < ${end} AND p.id IS NULL AND o.id IS NULL
         AND NOT EXISTS (SELECT 1 FROM claims AS k WHERE k.origin = m.origin_id)
    ),
    lacking AS MATERIALIZED (
      SELECT n.* FROM needed AS n LEFT JOIN own_cost AS c ON c.sale_id = n.sale_id AND c.product = n.product LEFT JOIN loose_cost AS f ON f.product = n.product
       WHERE c.product IS NULL AND f.product IS NULL
    )`;
}

export async function postgresGoodsMargin(tx: DatabaseTransaction, facts: GoodsMarginQuery): Promise<GoodsMarginFacts> {
  const { scope, period, start, end, businessUnitIds } = facts;
  const read = postgresSalesAggregates(tx);
  const query = { scope, period, grouping: 'item' as const, ownerId: null };
  const lacking = lackingCost(facts);
  const products = rowsOf(await tx.execute(sql`WITH ${lacking} SELECT l.product, pg_catalog.min(l.name) AS name FROM lacking AS l GROUP BY 1 ORDER BY 2, 1`));
  const apart = products.length === 0 ? undefined : sql`WITH ${lacking} SELECT DISTINCT l.sale_id, l.item AS product_id FROM lacking AS l WHERE l.channel = 'pdv'`;
  const items = [...(await read.sales(query)).groups, ...(await read.pos({ ...query, businessUnitIds, ...(apart ? { apart } : {}) })).groups.filter((item) => !item.key.endsWith(APART_SUFFIX))];
  const service = await services(tx, scope, items.map((item) => item.key));
  let sold = items.filter((item) => !service.has(item.key.toLowerCase())).reduce((sum, item) => assertSafeCents(sum + item.cents), 0);
  if (apart) {
    const [row] = rowsOf(await tx.execute(sql`WITH ${lacking}
      SELECT COALESCE(pg_catalog.sum(${SALE_ITEM_NET}) * 100, 0)::bigint::text AS cents
        FROM public.sales_documents AS s JOIN public.sales_document_items AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.document_id = s.id
        ${collectedTaxJoin(scope, 'vendas', sql`s.id`)} ${saleItemTaxJoin(scope)}
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND i.id IN (SELECT l.line_id FROM lacking AS l WHERE l.channel = 'vendas')`));
    sold = assertSafeCents(sold - safeInt(row?.cents ?? '0', 'without_cost'));
  }
  const returned = await returnedGoods(tx, { scope, period, grouping: 'canal', sales: { ownerId: null }, pos: { ownerId: null, businessUnitIds, complete: true } });
  return { revenueCents: assertSafeCents(sold - returned), costCents: await goodsCostBySaleDay(tx, { ...scope, ...period, start, end }), missing: products.map((row) => String(row.name)) };
}
