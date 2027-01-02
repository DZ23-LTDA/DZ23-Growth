import { sql } from 'drizzle-orm';

import { assertSafeCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { SALE_ITEM_NET, collectedTaxJoin, notPosMirror, rowsOf, safeInt, saleItemTaxJoin } from './sales-channel.sql.js';
import { ledgerLines, resolved } from './sales-returns.reader.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { SalesScope } from '../../sales/sales.types.js';

/*
 * Os impostos da própria empresa dentro do preço da venda: ICMS (com DIFAL e FCP), PIS e Cofins. A margem e a DRE os tiram do faturamento para
 * chegar à receita líquida. Só lê, a empresa inteira, e nada é calculado de novo: o valor é o do cálculo gravado da nota autorizada da venda.
 *
 * - CBS, IBS, IPI e ICMS-ST não entram: são cobrados do cliente e já ficam fora do faturamento (R27). Linha só informativa (Simples) também não.
 * - Conta no dia da venda. A devolução devolve o imposto dos itens que voltaram, no dia em que ela foi lançada no financeiro.
 * - Venda sem nota autorizada não tem imposto calculado: nada é estimado, e o relatório diz quantas são.
 */

/** Dia da venda (ou da devolução) a partir do qual o imposto sai da receita: 2026 fica como foi publicado. */
export const NET_REVENUE_SINCE = '2027-01-01';

type Period = { from: string; to: string };
export interface SalesTaxesFacts {
  /** Imposto das vendas menos o das devoluções, por mês (AAAA-MM). */
  months: ReadonlyArray<{ month: string; cents: number }>;
  cents: number;
  salesWithoutNote: number;
}

const COMPANY_TAXES = ['icms', 'icms_difal', 'fcp', 'pis', 'cofins'];
const own = (alias: string, scope: SalesScope): SQL => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;

/** O pedaço do período em que a regra vale; `null` quando ele termina antes. */
export const netRevenuePeriod = ({ from, to }: Period): Period | null => (to < NET_REVENUE_SINCE ? null : { from: from < NET_REVENUE_SINCE ? NET_REVENUE_SINCE : from, to });

/** Imposto da empresa no item `item` de um cálculo gravado, em centavos. */
const itemTax = (item: SQL): SQL => sql`(SELECT COALESCE(pg_catalog.sum((t.line ->> 'amountCents')::bigint), 0) FROM pg_catalog.jsonb_array_elements(COALESCE(${item} -> 'taxes', '[]'::jsonb)) AS t(line)
   WHERE t.line ->> 'taxKind' = ANY (${sql.param(COMPANY_TAXES)}::text[]) AND (t.line ->> 'informative') IS DISTINCT FROM 'true')`;
const itemExtras = (item: SQL): SQL => sql`(COALESCE((${item} #>> '{allocated,freightCents}')::bigint, 0) + COALESCE((${item} #>> '{allocated,insuranceCents}')::bigint, 0) + COALESCE((${item} #>> '{allocated,otherCents}')::bigint, 0))`;
/** Do imposto do item, a parte da mercadoria: sem a do frete, do seguro e das outras despesas que entraram na mesma base. */
const goodsPart = (tax: SQL, net: SQL, extras: SQL): SQL => sql`(CASE WHEN ${extras} = 0 THEN ${tax} ELSE ${tax} * (${net}) / NULLIF((${net}) + ${extras}, 0) END)`;

/** `sale` (vendas do período, dos dois canais) e `note` (a nota autorizada de cada uma; a mista tem duas). */
const saleNotes = (scope: SalesScope, period: Period): SQL => sql`
    sale AS MATERIALIZED (
      SELECT 'vendas' AS channel, 'venda' AS origin_kind, s.id, s.issue_date AS day, s.total > 0 AS charged FROM public.sales_documents AS s
       WHERE ${own('s', scope)} AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL AND ${notPosMirror('s')} AND s.issue_date BETWEEN ${period.from}::date AND ${period.to}::date
      UNION ALL
      SELECT 'pdv', 'pdv', p.id, p.business_date, p.total_cents > 0 FROM public.pos_sales AS p
       WHERE ${own('p', scope)} AND p.status = 'concluida' AND p.deleted_at IS NULL AND p.business_date BETWEEN ${period.from}::date AND ${period.to}::date
    ),
    note AS MATERIALIZED (
      SELECT x.channel, x.sale_id, x.day, f.type, f.calculation_id
        FROM (SELECT s.channel, s.id AS sale_id, s.day, o.fiscal_document_id AS note_id FROM sale AS s JOIN public.fiscal_document_origins AS o ON ${own('o', scope)} AND o.sales_document_id = s.id AND s.channel = 'vendas'
              UNION SELECT s.channel, s.id, s.day, o.fiscal_document_id FROM sale AS s JOIN public.fiscal_document_origins AS o ON ${own('o', scope)} AND o.pos_sale_id = s.id AND s.channel = 'pdv'
              UNION SELECT s.channel, s.id, s.day, d.id FROM sale AS s JOIN public.fiscal_documents AS d ON ${own('d', scope)} AND d.model_version = 2 AND d.origin_kind = s.origin_kind AND d.origin_id = s.id::text) AS x
        JOIN public.fiscal_documents AS f ON f.id = x.note_id AND ${own('f', scope)}
       WHERE f.canonical_status IN ('autorizada', 'cancelamento_pendente') AND f.purpose = 'normal' AND f.environment <> 'homologacao'
    )`;

/** ICMS, PIS e Cofins da mercadoria vendida no período, sem o frete: a parte com custo lançado e a dos itens de `lacking` (canal, venda, item e linha sem custo). */
export async function goodsSoldTaxes(tx: DatabaseTransaction, scope: SalesScope, whole: Period, lacking: SQL): Promise<{ costed: number; uncosted: number }> {
  const period = netRevenuePeriod(whole);
  if (!period) return { costed: 0, uncosted: 0 };
  const lacks = sql`EXISTS (SELECT 1 FROM lacking AS l WHERE l.channel = n.channel AND l.sale_id = n.sale_id
       AND CASE WHEN n.channel = 'vendas' THEN l.line_id = i.id ELSE l.item = COALESCE(i.variant_id, i.item_id)::text END)`;
  const tax = goodsPart(sql`v.tax`, sql`${SALE_ITEM_NET} * 100`, sql`v.extras`);
  const [row] = rowsOf(await tx.execute(sql`WITH ${lacking}, ${saleNotes(scope, period)}
    SELECT COALESCE(pg_catalog.round(pg_catalog.sum(${tax}) FILTER (WHERE NOT ${lacks})), 0)::bigint::text AS costed, COALESCE(pg_catalog.round(pg_catalog.sum(${tax}) FILTER (WHERE ${lacks})), 0)::bigint::text AS uncosted
      FROM note AS n JOIN public.fiscal_tax_calculations AS k ON k.id = n.calculation_id AND ${own('k', scope)}
     CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(k.result -> 'items') AS j(item)
     CROSS JOIN LATERAL (SELECT ${itemTax(sql`j.item`)} AS tax, ${itemExtras(sql`j.item`)} AS extras) AS v
      JOIN public.sales_document_items AS i ON ${own('i', scope)} AND i.id::text = j.item ->> 'itemId'
      ${collectedTaxJoin(scope, 'vendas', sql`i.document_id`)} ${saleItemTaxJoin(scope)}
     WHERE n.type IN ('nfe', 'nfce')`));
  return { costed: safeInt(row?.costed ?? '0', 'goods_taxes'), uncosted: safeInt(row?.uncosted ?? '0', 'uncosted_taxes') };
}

export interface ReturnedTaxes { note: string; month: string; cents: number; goodsCents: number }

/**
 * O imposto que cada devolução do período desfez, pela nota original: item a item, na quantidade que voltou; o pedido que não cita os itens da venda
 * usa a proporção do valor. Devolução lançada só em parte no financeiro (ou desfeita) leva a mesma parte do imposto.
 */
export async function returnedSaleTaxes(tx: DatabaseTransaction, scope: SalesScope, whole: Period): Promise<ReturnedTaxes[]> {
  const period = netRevenuePeriod(whole);
  if (!period) return [];
  const units = rowsOf(await tx.execute(sql`SELECT u.id::text AS id FROM public.business_units AS u WHERE ${own('u', scope)}`)).map((row) => String(row.id));
  const every = { scope, period, grouping: 'canal' as const, sales: { ownerId: null }, pos: { ownerId: null, businessUnitIds: units, complete: true } };
  const onTop = (alias: string): SQL => sql`(SELECT COALESCE(pg_catalog.sum((t.line ->> 'amountCents')::bigint), 0) FROM public.fiscal_tax_calculations AS c
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(c.result -> 'items') AS j(item) CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(COALESCE(j.item -> 'taxes', '[]'::jsonb)) AS t(line)
     WHERE c.id = ${sql.raw(alias)}.calculation_id AND ${own('c', scope)} AND t.line ->> 'taxKind' IN ('ipi', 'icms_st') AND (t.line ->> 'informative') IS DISTINCT FROM 'true')`;
  const rows = rowsOf(await tx.execute(sql`
    WITH back AS MATERIALIZED (
      SELECT n.id AS note_id, o.id AS original_id, pg_catalog.left(line.day::text, 7) AS month, COALESCE(pg_catalog.sum(line.cents) FILTER (WHERE line.tax IS NULL), 0) AS cents
        FROM ${resolved(ledgerLines(scope, period), every)} GROUP BY 1, 2, 3
    )
    SELECT b.note_id::text AS note, b.month, b.cents::text AS cents, (n.document_cents - ${onTop('n')})::text AS note_cents, (o.document_cents - ${onTop('o')})::text AS original_cents,
           w.cites, w.whole::text AS whole, w.whole_goods::text AS whole_goods, w.cited::text AS cited, w.cited_goods::text AS cited_goods
      FROM back AS b JOIN public.fiscal_documents AS n ON n.id = b.note_id AND ${own('n', scope)} JOIN public.fiscal_documents AS o ON o.id = b.original_id AND ${own('o', scope)}
     CROSS JOIN LATERAL (
       SELECT COALESCE(pg_catalog.bool_or(v.part IS NOT NULL), FALSE) AS cites,
              COALESCE(pg_catalog.round(pg_catalog.sum(v.tax) * 1000000), 0)::bigint AS whole, COALESCE(pg_catalog.round(pg_catalog.sum(v.goods) * 1000000), 0)::bigint AS whole_goods,
              COALESCE(pg_catalog.round(pg_catalog.sum(v.tax * v.part) * 1000000), 0)::bigint AS cited, COALESCE(pg_catalog.round(pg_catalog.sum(v.goods * v.part) * 1000000), 0)::bigint AS cited_goods
         FROM (SELECT e.tax, CASE WHEN o.type IN ('nfe', 'nfce') AND i.id IS NOT NULL THEN ${goodsPart(sql`e.tax`, sql`${SALE_ITEM_NET} * 100`, sql`e.extras`)} ELSE 0 END AS goods,
                      LEAST((SELECT pg_catalog.sum((asked.line ->> 'quantity')::numeric) FROM public.fiscal_return_requests AS q CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(q.lines) AS asked(line)
                         WHERE ${own('q', scope)} AND q.id::text = n.origin_id AND asked.line ->> 'itemId' = i.id::text) / NULLIF(i.quantity, 0), 1) AS part
                 FROM public.fiscal_tax_calculations AS k CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(k.result -> 'items') AS j(item)
                CROSS JOIN LATERAL (SELECT ${itemTax(sql`j.item`)} AS tax, ${itemExtras(sql`j.item`)} AS extras) AS e
                 LEFT JOIN public.sales_document_items AS i ON ${own('i', scope)} AND i.id::text = j.item ->> 'itemId'
                 ${collectedTaxJoin(scope, 'vendas', sql`i.document_id`)} ${saleItemTaxJoin(scope)}
                WHERE k.id = o.calculation_id AND ${own('k', scope)}) AS v
     ) AS w`));
  return rows.map((row) => {
    const big = (key: string): bigint => BigInt(String(row[key]));
    const base = row.cites === true ? big('note_cents') : big('original_cents');
    const part = (key: string): number => (base === 0n ? 0 : Number(divideRoundHalfEven(big(row.cites === true ? `cited${key}` : `whole${key}`) * big('cents'), base * 1_000_000n)));
    return { note: String(row.note), month: String(row.month), cents: part(''), goodsCents: part('_goods') };
  });
}

/**
 * O imposto das vendas do período, menos o das devoluções, mês a mês: a empresa inteira, mesmo na transação de quem não escolheu unidade.
 * As vendas sem nota são contadas uma a uma, e por isso só nas unidades que a pessoa vê (`countUnits`); a venda sem unidade conta sempre.
 */
export async function postgresSalesTaxes(tx: DatabaseTransaction, scope: SalesScope, whole: Period, countUnits: 'all' | readonly string[] = 'all'): Promise<SalesTaxesFacts> {
  const period = netRevenuePeriod(whole);
  if (!period) return { months: [], cents: 0, salesWithoutNote: 0 };
  // O caixa é separado por unidade no banco: sem isto, a DRE do financeiro não veria as vendas dele. Só sai o total; as unidades de antes voltam.
  const [before] = rowsOf(await tx.execute(sql`SELECT COALESCE(pg_catalog.current_setting('dz23.business_unit_ids', true), '') AS units`));
  const useUnits = (listed: SQL) => tx.execute(sql`SELECT pg_catalog.set_config('dz23.business_unit_ids', COALESCE((SELECT pg_catalog.string_agg(u.id::text, ',') FROM public.business_units AS u WHERE ${own('u', scope)} AND ${listed}), ''), true)`);
  await useUnits(sql`TRUE`);
  const facts = await companySalesTaxes(tx, scope, period);
  if (countUnits !== 'all') await useUnits(sql`u.id::text = ANY (${sql.param(countUnits.map((id) => id.toLowerCase()))}::text[])`);
  const salesWithoutNote = await countSalesWithoutNote(tx, scope, period);
  await tx.execute(sql`SELECT pg_catalog.set_config('dz23.business_unit_ids', ${String(before?.units ?? '')}, true)`);
  return { ...facts, salesWithoutNote };
}

async function companySalesTaxes(tx: DatabaseTransaction, scope: SalesScope, period: Period): Promise<Omit<SalesTaxesFacts, 'salesWithoutNote'>> {
  const sold = rowsOf(await tx.execute(sql`WITH ${saleNotes(scope, period)}
    SELECT pg_catalog.left(n.day::text, 7) AS month, COALESCE(pg_catalog.sum(${itemTax(sql`j.item`)}), 0)::text AS cents
      FROM note AS n JOIN public.fiscal_tax_calculations AS k ON k.id = n.calculation_id AND ${own('k', scope)}
     CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(k.result -> 'items') AS j(item) GROUP BY 1`));
  const months = new Map(sold.map((row) => [String(row.month), safeInt(row.cents, 'sales_taxes')]));
  for (const back of await returnedSaleTaxes(tx, scope, period)) months.set(back.month, assertSafeCents((months.get(back.month) ?? 0) - back.cents));
  const list = [...months].map(([month, cents]) => ({ month, cents })).sort((left, right) => (left.month < right.month ? -1 : 1));
  return { months: list, cents: list.reduce((sum, item) => assertSafeCents(sum + item.cents), 0) };
}

async function countSalesWithoutNote(tx: DatabaseTransaction, scope: SalesScope, period: Period): Promise<number> {
  const [pending] = rowsOf(await tx.execute(sql`WITH ${saleNotes(scope, period)}
    SELECT pg_catalog.count(*)::text AS sales FROM sale AS s WHERE s.charged AND NOT EXISTS (SELECT 1 FROM note AS n WHERE n.channel = s.channel AND n.sale_id = s.id)`));
  return safeInt(pending?.sales ?? '0', 'sales_without_note');
}
