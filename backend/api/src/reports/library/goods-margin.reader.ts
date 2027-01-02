import { sql } from 'drizzle-orm';

import { assertSafeCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { cmvBySaleDay, customerReturns, isCustomerReturn } from './cmv.reader.js';
import { APART_SUFFIX, postgresSalesAggregates } from './sales-channel.aggregates.js';
import { SALE_ITEM_NET, UUID, collectedTaxJoin, notPosMirror, rowsOf, safeInt, saleItemTaxJoin, unitFilter } from './sales-channel.sql.js';
import { ledgerLines, resolved } from './sales-returns.reader.js';
import { goodsSoldTaxes, returnedSaleTaxes } from './sales-taxes.reader.js';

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
 * Desde 2027 a venda sai sem o ICMS, o PIS e a Cofins dela (`sales-taxes.reader.ts`): o custo já não tem o imposto que voltou como crédito.
 * Custo: o da mesma mercadoria, sempre no dia da venda, em qualquer canal, e o da devolvida no dia em que o financeiro lançou a nota de devolução (`cmvBySaleDay`).
 * Item vendido sem custo lançado (nenhuma saída de estoque com valor) fica fora da venda e aparece em `missing`: sem isso a margem dele seria
 * de 100 %. A devolução dele também fica fora. `uncostedCents` = o que ficou de fora (vendido menos devolvido), que a margem gerencial também tira (PEND-330), junto com o imposto dele (`uncostedTaxCents`).
 * Do kit, valem os componentes da época da venda, para o mês passado não mudar com o cadastro: em Vendas, os que saíram pela linha e os que a pessoa
 * escolheu não mexer (sem nenhum, falta o custo do próprio kit); no caixa, a composição gravada na venda, ou a de hoje na venda anterior a ela, e aí o kit
 * vai em `approximateKits`. Sem o custo de um deles, o kit inteiro fica fora: a venda em `uncostedCents` e o custo dos componentes que têm custo em
 * `leftOutCostCents`, que as duas margens também tiram.
 */
export interface GoodsMarginQuery { scope: SalesScope; period: { from: BusinessDate; to: BusinessDate }; start: Date; end: Date; businessUnitIds: readonly string[] }
export interface GoodsMarginFacts { revenueCents: number; costCents: number; uncostedCents: number; uncostedTaxCents: number; leftOutCostCents: number; missing: readonly string[]; approximateKits: readonly string[] }

const ANY_UUID = sql.raw("'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'");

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

/**
 * A mercadoria que voltou: o que a devolução tirou do faturamento, sem tributo e sem a parte de frete e despesas da nota. O que voltou de item
 * sem custo lançado não sai da conta, porque a venda dele também não entrou.
 */
async function returnedGoods(tx: DatabaseTransaction, facts: GoodsMarginQuery): Promise<{ goods: number; uncosted: number; taxes: { costed: number; uncosted: number }; approximateKits: readonly string[] }> {
  const { scope, period, businessUnitIds } = facts;
  const query: SalesReturnsQuery = { scope, period, grouping: 'canal', sales: { ownerId: null }, pos: { ownerId: null, businessUnitIds, complete: true } };
  const rows = rowsOf(await tx.execute(sql`
    SELECT n.id::text AS note, pg_catalog.min(s.id::text) AS sale, pg_catalog.min(k.sale_id::text) AS till, COALESCE(pg_catalog.sum(line.cents) FILTER (WHERE line.tax IS NULL), 0)::text AS cents, (n.document_cents - ${NOTE_IPI_ST})::text AS note_cents, ${NOTE_EXTRAS}::text AS extras
      FROM ${resolved(ledgerLines(query.scope, query.period), query)} GROUP BY n.id`));
  const { shares: apart, approximateKits } = await returnedWithoutCost(tx, facts, rows);
  /** Do valor `cents` da nota, o que é de item sem custo lançado. */
  const lacks = (note: string, cents: number): number => {
    const share = apart.get(note);
    return share ? Number(divideRoundHalfEven(BigInt(cents) * share.without, share.whole)) : 0;
  };
  const taxes = (await returnedSaleTaxes(tx, scope, period)).reduce((sum, back) => {
    const uncosted = lacks(back.note, back.goodsCents);
    return { costed: assertSafeCents(sum.costed + back.goodsCents - uncosted), uncosted: assertSafeCents(sum.uncosted + uncosted) };
  }, { costed: 0, uncosted: 0 });
  const totals = rows.reduce<{ goods: number; uncosted: number }>((sum, row) => {
    const cents = safeInt(row.cents, 'returned');
    const note = safeInt(row.note_cents, 'return_note');
    // Nota desfeita em parte (crédito já usado): o frete sai na mesma proporção.
    const extras = note === 0 ? 0 : Number(divideRoundHalfEven(BigInt(cents) * BigInt(safeInt(row.extras, 'return_extras')), BigInt(note)));
    const goods = cents - extras;
    const uncosted = lacks(String(row.note), goods);
    return { goods: assertSafeCents(sum.goods + goods - uncosted), uncosted: assertSafeCents(sum.uncosted + uncosted) };
  }, { goods: 0, uncosted: 0 });
  return { ...totals, taxes, approximateKits };
}

/**
 * De cada devolução, quanto do valor é de item sem custo lançado (`without` de `whole`). Pesam os itens que voltaram, na quantidade devolvida; a nota
 * que não diz de quais itens da venda é pesa por todos os itens de mercadoria dela.
 */
async function returnedWithoutCost(tx: DatabaseTransaction, facts: GoodsMarginQuery, notes: ReadonlyArray<Record<string, unknown>>): Promise<{ shares: ReadonlyMap<string, { without: bigint; whole: bigint }>; approximateKits: readonly string[] }> {
  const { scope } = facts;
  const sold = notes.filter((row) => typeof row.sale === 'string');
  if (sold.length === 0) return { shares: new Map(), approximateKits: [] };
  const ids = (pick: (row: Record<string, unknown>) => unknown): SQL => sql`${sql.param(sold.map((row) => pick(row) ?? null))}::uuid[]`;
  const lacking = lackingCost(facts, { sales: sql`s.id = ANY (${ids((row) => row.sale)})`, till: sql`s.id = ANY (${ids((row) => row.till)})` });
  const rows = rowsOf(await tx.execute(sql`
    WITH ${lacking}, back AS (
      SELECT r.note, i.id AS line_id, COALESCE(r.till, s.id) AS sale_id, COALESCE(i.variant_id, i.item_id)::text AS item, ${SALE_ITEM_NET} * 100 AS cents, i.quantity,
             (SELECT pg_catalog.sum((asked.line ->> 'quantity')::numeric) FROM public.fiscal_documents AS n
                JOIN public.fiscal_return_requests AS q ON q.tenant_id = n.tenant_id AND q.company_id = n.company_id AND q.id::text = n.origin_id
               CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(q.lines) AS asked(line)
               WHERE n.id = r.note AND n.tenant_key = ${scope.tenantId} AND n.company_key = ${scope.companyId} AND asked.line ->> 'itemId' = i.id::text) AS returned
        FROM ROWS FROM (pg_catalog.unnest(${ids((row) => row.note)}), pg_catalog.unnest(${ids((row) => row.sale)}), pg_catalog.unnest(${ids((row) => row.till)})) AS r(note, sale, till)
        JOIN public.sales_documents AS s ON s.id = r.sale AND s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId}
        JOIN public.sales_document_items AS i ON i.document_id = s.id AND i.tenant_id = s.tenant_id AND i.company_id = s.company_id
        ${collectedTaxJoin(scope, 'vendas', sql`s.id`)} ${saleItemTaxJoin(scope)}
       WHERE NOT EXISTS (SELECT 1 FROM public.catalog_items AS t WHERE t.tenant_id = i.tenant_id AND t.company_id = i.company_id AND t.id = i.item_id AND t.type = 'servico')
    ), weighed AS (
      SELECT b.note, CASE WHEN pg_catalog.bool_or(b.returned IS NOT NULL) OVER (PARTITION BY b.note) THEN b.cents * COALESCE(b.returned, 0) / NULLIF(b.quantity, 0) ELSE b.cents END AS weight,
             EXISTS (SELECT 1 FROM lacking AS l WHERE l.sale_id = b.sale_id AND l.item = b.item) AS lacks
        FROM back AS b
    )
    SELECT note::text AS note, COALESCE(pg_catalog.round(pg_catalog.sum(weight) FILTER (WHERE lacks)), 0)::bigint::text AS without, COALESCE(pg_catalog.round(pg_catalog.sum(weight)), 0)::bigint::text AS whole,
           ${APPROXIMATE} AS approximate FROM weighed GROUP BY 1`));
  return { approximateKits: names(rows[0]?.approximate), shares: new Map(rows.map((row) => [String(row.note), { without: BigInt(String(row.without)), whole: BigInt(String(row.whole)) }] as const).filter(([, share]) => share.whole > 0n)) };
}

/** Os kits do caixa em `sold` sem a composição gravada: vale a de hoje. */
const APPROXIMATE = sql`(SELECT pg_catalog.json_agg(DISTINCT k.name) FROM sold AS l JOIN registered AS k ON k.product = l.product AND k.type = 'kit' WHERE l.channel = 'pdv' AND l.kit IS NULL)`;
const names = (value: unknown): readonly string[] => (Array.isArray(value) ? value.map(String) : []);

const OUTFLOWS = sql`m.location_id IS NOT NULL AND m.reverses_movement_id IS NULL AND m.value_cents < 0 AND m.movement_type IN ('sale_output', 'pos_sale', 'service_order_consume')`;

/**
 * As vendas do período (ou as de `only`), dos dois canais, com o que cada item precisa ter de custo e não tem (`lacking`: canal, venda, item da
 * linha, produto que falta). O custo é o da saída da própria venda ou da ordem de serviço dela, em qualquer data; a saída do período que não é de
 * venda nem de ordem registrada também serve. A de outra venda não serve: o custo é daquela.
 */
function lackingCost({ scope, period, start, end, businessUnitIds }: GoodsMarginQuery, only?: { sales: SQL; till: SQL }): SQL {
  const sales = only?.sales ?? sql`${notPosMirror('s')} AND s.issue_date BETWEEN ${period.from}::date AND ${period.to}::date`;
  const till = only?.till ?? sql`s.business_date BETWEEN ${period.from}::date AND ${period.to}::date`;
  const own = (alias: string): SQL => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;
  return sql`
    sold AS MATERIALIZED (
      SELECT 'vendas' AS channel, s.id AS sale_id, s.service_order_id, i.id AS line_id, COALESCE(i.variant_id, i.item_id)::text AS product, i.description AS name, NULL::jsonb AS kit
        FROM public.sales_documents AS s JOIN public.sales_document_items AS i ON ${own('i')} AND i.document_id = s.id
       WHERE ${own('s')} AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL AND ${sales}
      UNION ALL
      SELECT 'pdv', s.id, NULL, i.id, pg_catalog.lower(i.product_id), i.name, i.kit_components
        FROM public.pos_sales AS s JOIN public.pos_sale_items AS i ON ${own('i')} AND i.sale_id = s.id
       WHERE ${own('s')} AND s.status = 'concluida' AND s.deleted_at IS NULL AND ${till} AND ${unitFilter(sql`s.business_unit_id`, { businessUnitIds })}
    ),
    registered AS MATERIALIZED (
      SELECT t.id::text AS product, t.type, t.name FROM public.catalog_items AS t WHERE ${own('t')}
      UNION ALL SELECT v.id::text, t.type, t.name FROM public.catalog_item_variants AS v JOIN public.catalog_items AS t ON ${own('t')} AND t.id = v.item_id WHERE ${own('v')}
    ),
    kits AS MATERIALIZED (
      SELECT l.channel, l.sale_id, l.line_id, l.product, l.kit, COALESCE(r.name, l.name) AS name FROM sold AS l LEFT JOIN registered AS r ON r.product = l.product WHERE r.type = 'kit' OR l.kit IS NOT NULL
    ),
    parts AS MATERIALIZED (
      SELECT k.line_id, m.product_id::text AS product FROM kits AS k JOIN public.inventory_stock_movements AS m ON ${own('m')} AND m.origin_kind = 'venda' AND m.origin_id = k.sale_id::text
         AND m.movement_type = 'sale_output' AND m.reverses_movement_id IS NULL AND m.location_id IS NOT NULL AND pg_catalog.split_part(m.origin_line_id, ':', 1) = k.line_id::text WHERE k.channel = 'vendas'
      UNION SELECT k.line_id, pg_catalog.split_part(kept.line, ':', 2) FROM kits AS k JOIN public.sales_document_events AS e ON ${own('e')} AND e.document_id = k.sale_id
       CROSS JOIN LATERAL pg_catalog.unnest(e.kept_lines) AS kept(line) WHERE k.channel = 'vendas' AND pg_catalog.split_part(kept.line, ':', 1) = k.line_id::text
      UNION SELECT k.line_id, pg_catalog.lower(part.item ->> 'productId') FROM kits AS k CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(k.kit) AS part(item)
      UNION SELECT k.line_id, p.product FROM kits AS k JOIN public.catalog_kit_components AS c ON ${own('c')} AND c.kit_item_id::text = k.product
        JOIN registered AS p ON p.product = COALESCE(c.component_variant_id, c.component_item_id)::text AND p.type = 'produto' WHERE k.channel = 'pdv' AND k.kit IS NULL
    ),
    needed AS MATERIALIZED (
      SELECT l.channel, l.sale_id, l.line_id, l.product AS item, l.product, COALESCE(r.name, l.name) AS name, NULL::text AS kit FROM sold AS l LEFT JOIN registered AS r ON r.product = l.product
       WHERE l.kit IS NULL AND (r.type IS NULL OR r.type NOT IN ('servico', 'kit'))
      UNION ALL SELECT k.channel, k.sale_id, k.line_id, k.product, p.product, COALESCE(r.name, 'Produto removido'), k.name FROM kits AS k JOIN parts AS p ON p.line_id = k.line_id LEFT JOIN registered AS r ON r.product = p.product
      -- Nada saiu por este kit e ninguém decidiu: falta o custo dele. Kit só de serviços não leva custo.
      UNION ALL SELECT k.channel, k.sale_id, k.line_id, k.product, k.product, k.name, NULL FROM kits AS k WHERE k.channel = 'vendas' AND NOT EXISTS (SELECT 1 FROM parts AS p WHERE p.line_id = k.line_id)
         AND EXISTS (SELECT 1 FROM public.catalog_kit_components AS c JOIN registered AS p ON p.product = COALESCE(c.component_variant_id, c.component_item_id)::text AND p.type = 'produto' WHERE ${own('c')} AND c.kit_item_id::text = k.product)
    ),
    claims AS MATERIALIZED (SELECT DISTINCT l.sale_id, k.origin FROM sold AS l CROSS JOIN LATERAL (VALUES (l.sale_id::text), (l.service_order_id::text)) AS k(origin) WHERE k.origin IS NOT NULL),
    own_cost AS MATERIALIZED (
      SELECT DISTINCT k.sale_id, m.product_id::text AS product FROM claims AS k JOIN public.inventory_stock_movements AS m
          ON ${own('m')} AND m.origin_kind IN ('venda', 'pdv_venda', 'ordem_servico') AND m.origin_id = k.origin AND ${OUTFLOWS}
      UNION SELECT l.sale_id, m.product_id::text FROM sold AS l JOIN public.inventory_stock_movements AS m ON ${own('m')} AND m.sale_id = l.sale_id AND ${OUTFLOWS} WHERE l.channel = 'pdv'
    ),
    loose_cost AS MATERIALIZED (
      SELECT DISTINCT m.product_id::text AS product
        FROM (SELECT m.product_id, m.origin_kind, m.sale_id, CASE WHEN m.origin_kind IN ('venda', 'pdv_venda', 'ordem_servico') AND m.origin_id ~* ${ANY_UUID} THEN m.origin_id::uuid END AS origin
                FROM public.inventory_stock_movements AS m WHERE ${own('m')} AND ${OUTFLOWS} AND m.created_at >= ${start} AND m.created_at < ${end} OFFSET 0) AS m
        LEFT JOIN public.sales_documents AS s ON ${own('s')} AND m.origin_kind = 'venda' AND s.id = m.origin AND s.kind = 'venda'
        LEFT JOIN public.pos_sales AS p ON ${own('p')} AND p.id = COALESCE(m.sale_id, CASE WHEN m.origin_kind = 'pdv_venda' THEN m.origin END)
        LEFT JOIN public.service_orders AS o ON ${own('o')} AND m.origin_kind = 'ordem_servico' AND o.id = m.origin
       WHERE s.id IS NULL AND p.id IS NULL AND o.id IS NULL
    ),
    lacking AS MATERIALIZED (
      SELECT n.* FROM needed AS n LEFT JOIN own_cost AS c ON c.sale_id = n.sale_id AND c.product = n.product LEFT JOIN loose_cost AS f ON f.product = n.product
       WHERE c.product IS NULL AND f.product IS NULL
    )`;
}

/**
 * O custo que saiu (ou voltou) junto do que ficou fora da venda: o dos componentes com custo de um kit em que falta o custo de outro. Em Vendas, cada
 * saída diz a linha dela. No caixa, a saída é uma por produto da venda: cabe ao kit a parte da quantidade que ele pediu. Só entram as linhas de kit: o
 * produto avulso sem custo não tem custo a tirar.
 */
async function costLeftOut(tx: DatabaseTransaction, facts: GoodsMarginQuery): Promise<number> {
  const own = (alias: string): SQL => sql`${sql.raw(alias)}.tenant_id = ${facts.scope.tenantId} AND ${sql.raw(alias)}.company_id = ${facts.scope.companyId}`;
  const rows = rowsOf(await tx.execute(sql`
    WITH ${lackingCost(facts)}, apart AS MATERIALIZED (SELECT DISTINCT l.channel, l.sale_id, l.line_id FROM lacking AS l WHERE l.kit IS NOT NULL),
    need AS (
      SELECT i.sale_id, i.id AS line_id, n.product, i.quantity * n.factor AS quantity
        FROM public.pos_sale_items AS i LEFT JOIN registered AS r ON r.product = pg_catalog.lower(i.product_id)
       CROSS JOIN LATERAL (SELECT pg_catalog.lower(i.product_id) AS product, 1::numeric AS factor WHERE r.type IS DISTINCT FROM 'kit' AND i.kit_components IS NULL
         UNION ALL SELECT pg_catalog.lower(part.item ->> 'productId'), (part.item ->> 'factor4')::numeric / 10000 FROM pg_catalog.jsonb_array_elements(i.kit_components) AS part(item)
         UNION ALL SELECT COALESCE(c.component_variant_id, c.component_item_id)::text, c.quantity FROM public.catalog_kit_components AS c WHERE ${own('c')} AND i.kit_components IS NULL AND r.type = 'kit' AND c.kit_item_id::text = r.product) AS n
       WHERE ${own('i')} AND i.sale_id IN (SELECT a.sale_id FROM apart AS a WHERE a.channel = 'pdv')
    )
    SELECT m.cost::text AS cents, 1::text AS part, 1::text AS whole
      FROM apart AS a JOIN public.inventory_stock_movements AS o ON ${own('o')} AND o.origin_kind = 'venda' AND o.origin_id = a.sale_id::text AND o.location_id IS NOT NULL AND o.movement_type = 'sale_output'
       AND pg_catalog.split_part(o.origin_line_id, ':', 1) = a.line_id::text
     CROSS JOIN LATERAL (SELECT -(o.value_cents + COALESCE(pg_catalog.sum(m.value_cents), 0)) AS cost FROM public.inventory_stock_movements AS m
         WHERE ${own('m')} AND m.origin_kind = 'venda' AND m.origin_id = o.origin_id AND m.movement_type = 'sale_reversal' AND o.id IN (m.reverses_movement_id, m.returned_movement_id) AND NOT ${isCustomerReturn}) AS m
     WHERE a.channel = 'vendas'
    UNION ALL
    SELECT m.cost::text, (k.part * 10000000)::bigint::text, (k.whole * 10000000)::bigint::text
      FROM (SELECT n.sale_id, n.product, pg_catalog.sum(n.quantity) FILTER (WHERE a.line_id IS NOT NULL) AS part, pg_catalog.sum(n.quantity) AS whole
              FROM need AS n LEFT JOIN apart AS a ON a.channel = 'pdv' AND a.sale_id = n.sale_id AND a.line_id = n.line_id GROUP BY 1, 2) AS k
     CROSS JOIN LATERAL (SELECT -pg_catalog.sum(m.value_cents) AS cost FROM public.inventory_stock_movements AS m
         WHERE ${own('m')} AND m.sale_id = k.sale_id AND m.product_id::text = k.product AND m.location_id IS NOT NULL AND m.movement_type IN ('pos_sale', 'pos_reversal')) AS m
     WHERE k.part > 0 AND m.cost IS NOT NULL`));
  return rows.reduce((sum, row) => assertSafeCents(sum + Number(divideRoundHalfEven(BigInt(String(row.cents)) * BigInt(String(row.part)), BigInt(String(row.whole))))), 0);
}

/** O custo que voltou (menos o que o cancelamento desfez), nas notas de devolução lançadas no período, do que ficou fora da venda: também não entra na conta. */
async function returnedCostLeftOut(tx: DatabaseTransaction, facts: GoodsMarginQuery): Promise<number> {
  const back = customerReturns({ ...facts.scope, ...facts.period, start: facts.start, end: facts.end });
  const lacking = lackingCost(facts, { sales: sql`s.id IN (SELECT b.sale_id FROM ${back} AS b)`, till: sql`FALSE` });
  const [row] = rowsOf(await tx.execute(sql`WITH ${lacking}
    SELECT COALESCE(pg_catalog.sum(b.value_cents), 0)::text AS cents FROM ${back} AS b JOIN public.inventory_stock_movements AS o ON o.id = b.returned_movement_id AND o.tenant_id = ${facts.scope.tenantId} AND o.company_id = ${facts.scope.companyId}
     WHERE EXISTS (SELECT 1 FROM lacking AS l WHERE l.sale_id = b.sale_id AND l.line_id::text = pg_catalog.split_part(o.origin_line_id, ':', 1))`));
  return safeInt(row?.cents ?? '0', 'returned_cost');
}

export async function postgresGoodsMargin(tx: DatabaseTransaction, facts: GoodsMarginQuery): Promise<GoodsMarginFacts> {
  const { scope, period, start, end, businessUnitIds } = facts;
  const read = postgresSalesAggregates(tx);
  const query = { scope, period, grouping: 'item' as const, ownerId: null };
  const lacking = lackingCost(facts);
  const named = rowsOf(await tx.execute(sql`WITH ${lacking} SELECT x.* FROM (
      SELECT l.product, pg_catalog.min(l.name) || COALESCE(' (no kit ' || pg_catalog.string_agg(DISTINCT l.kit, ', ') || ')', '') AS name, FALSE AS approximate FROM lacking AS l GROUP BY 1
      UNION ALL SELECT NULL, k.name, TRUE FROM pg_catalog.json_array_elements_text(${APPROXIMATE}) AS k(name)) AS x ORDER BY x.name, x.product`));
  const products = named.filter((row) => row.approximate === false);
  const approximate = named.filter((row) => row.approximate === true).map((row) => String(row.name));
  const apart = products.length === 0 ? undefined : sql`WITH ${lacking} SELECT DISTINCT l.sale_id, l.item AS product_id FROM lacking AS l WHERE l.channel = 'pdv'`;
  const till = (await read.pos({ ...query, businessUnitIds, ...(apart ? { apart } : {}) })).groups;
  const items = [...(await read.sales(query)).groups, ...till.filter((item) => !item.key.endsWith(APART_SUFFIX))];
  const service = await services(tx, scope, items.map((item) => item.key));
  let sold = items.filter((item) => !service.has(item.key.toLowerCase())).reduce((sum, item) => assertSafeCents(sum + item.cents), 0);
  let uncosted = till.filter((item) => item.key.endsWith(APART_SUFFIX)).reduce((sum, item) => assertSafeCents(sum + item.cents), 0);
  if (apart) {
    const [row] = rowsOf(await tx.execute(sql`WITH ${lacking}
      SELECT COALESCE(pg_catalog.sum(${SALE_ITEM_NET}) * 100, 0)::bigint::text AS cents
        FROM public.sales_documents AS s JOIN public.sales_document_items AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.document_id = s.id
        ${collectedTaxJoin(scope, 'vendas', sql`s.id`)} ${saleItemTaxJoin(scope)}
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND i.id IN (SELECT l.line_id FROM lacking AS l WHERE l.channel = 'vendas')`));
    const cents = safeInt(row?.cents ?? '0', 'without_cost');
    sold = assertSafeCents(sold - cents);
    uncosted = assertSafeCents(uncosted + cents);
  }
  const returned = await returnedGoods(tx, facts);
  const taxes = await goodsSoldTaxes(tx, scope, period, lacking);
  const leftOutCostCents = assertSafeCents((apart ? await costLeftOut(tx, facts) : 0) - await returnedCostLeftOut(tx, facts));
  return { revenueCents: assertSafeCents(sold - returned.goods - (taxes.costed - returned.taxes.costed)), costCents: assertSafeCents(await cmvBySaleDay(tx, { ...scope, ...period, start, end }) - leftOutCostCents),
    uncostedCents: assertSafeCents(uncosted - returned.uncosted), uncostedTaxCents: assertSafeCents(taxes.uncosted - returned.taxes.uncosted), leftOutCostCents, missing: products.map((row) => String(row.name)),
    approximateKits: [...new Set([...approximate, ...returned.approximateKits])].sort((left, right) => left.localeCompare(right, 'pt-BR')) };
}
