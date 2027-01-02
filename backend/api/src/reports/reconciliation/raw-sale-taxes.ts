import { sql } from 'drizzle-orm';

import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { financialEffectEnvironments } from '../../fiscal/issuance/financial-effects.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { RawTotalsQuery } from './raw-totals.reader.js';

/*
 * Conferência do imposto que sai da receita (ICMS, DIFAL, FCP, PIS e Cofins da venda): a mesma regra dos relatórios por outro caminho. Aqui a leitura
 * parte da NOTA e procura a venda dela; o relatório parte da venda e procura a nota. Nada é importado do leitor do relatório.
 */
export const RULE_SINCE = '2027-01-01';
const KINDS = ['icms', 'icms_difal', 'fcp', 'pis', 'cofins'] as const;

type Row = Record<string, unknown>;
const big = (value: unknown): bigint => BigInt(String(value ?? 0));
const mine = (alias: string, query: RawTotalsQuery): SQL => sql`${sql.raw(alias)}.tenant_id = ${query.tenantId} AND ${sql.raw(alias)}.company_id = ${query.companyId}`;
const noteOf = (alias: string, query: RawTotalsQuery): SQL => sql`${sql.raw(alias)}.tenant_key = ${query.tenantId} AND ${sql.raw(alias)}.company_key = ${query.companyId}`;

/** O pedaço do período em que a regra vale; `null`: nenhum. */
export const ruledPeriod = (query: RawTotalsQuery): RawTotalsQuery | null => (query.to < RULE_SINCE ? null : { ...query, from: query.from < RULE_SINCE ? RULE_SINCE : query.from });

/** Para quem só quer o total: nenhum item sem custo a separar. */
export const NOTHING_LACKING = sql`lacking AS (SELECT NULL::text AS sale, NULL::text AS product WHERE FALSE)`;

/** Uma linha por tributo da empresa em cada item do cálculo `k`: `item` (id), `cents`, `extra` (frete, seguro e outras do item). */
const taxLines = sql`(SELECT i.item ->> 'itemId' AS item, (t.line ->> 'amountCents')::numeric AS cents,
      (SELECT COALESCE(SUM(a.value::numeric), 0) FROM pg_catalog.jsonb_each_text(COALESCE(i.item -> 'allocated', '{}'::jsonb)) AS a WHERE a.key IN ('freightCents', 'insuranceCents', 'otherCents')) AS extra
    FROM pg_catalog.jsonb_array_elements(k.result -> 'items') AS i(item) CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(COALESCE(i.item -> 'taxes', '[]'::jsonb)) AS t(line)
   WHERE t.line ->> 'taxKind' = ANY (${sql.param([...KINDS])}::text[]) AND COALESCE(t.line ->> 'informative', 'false') <> 'true')`;
/** O valor da linha `v` da venda sem o imposto cobrado do cliente, em centavos. */
const lineValue = (query: RawTotalsQuery): SQL => sql`COALESCE((SELECT (l.product_cents - l.discount_cents)::numeric FROM public.fiscal_price_composition_lines AS l JOIN public.fiscal_price_compositions AS c ON c.id = l.composition_id AND ${mine('c', query)}
    WHERE ${mine('l', query)} AND c.sales_document_id = v.document_id AND l.item_id = v.id::text ORDER BY c.version DESC LIMIT 1), (v.line_total - v.allocated_discount) * 100)`;
const inGoods = (tax: string, value: SQL): SQL => sql`CASE WHEN ${sql.raw(tax)}.extra = 0 THEN ${sql.raw(tax)}.cents ELSE ${sql.raw(tax)}.cents * ${value} / NULLIF(${value} + ${sql.raw(tax)}.extra, 0) END`;

/**
 * Imposto das vendas do período, e a parte que é de mercadoria com custo lançado e a da sem custo. `sales` e `till`: a condição das vendas (`s`) e das vendas do caixa
 * (`p`) que contam no faturamento; `lacking`: as tabelas `sold`…`lacking` (venda, produto) da margem da mercadoria.
 */
export async function soldTaxes(tx: DatabaseTransaction, query: RawTotalsQuery, count: { sales: (query: RawTotalsQuery) => SQL; till: (query: RawTotalsQuery) => SQL; lacking: SQL }): Promise<{ all: bigint; goods: bigint; uncosted: bigint }> {
  const ruled = ruledPeriod(query);
  if (!ruled) return { all: 0n, goods: 0n, uncosted: 0n };
  const lacks = sql`EXISTS (SELECT 1 FROM lacking AS l WHERE l.sale = f.sale AND l.product = COALESCE(v.variant_id, v.item_id)::text)`;
  const rows = (await tx.execute(sql`
    WITH ${count.lacking},
    counted AS MATERIALIZED (SELECT s.id::text AS id FROM public.sales_documents AS s WHERE ${count.sales(ruled)} UNION ALL SELECT p.id::text FROM public.pos_sales AS p WHERE ${count.till(ruled)}),
    valid AS MATERIALIZED (
      SELECT f.type, f.calculation_id, COALESCE(o.pos_sale_id::text, o.sales_document_id::text, lower(f.origin_id)) AS sale
        FROM public.fiscal_documents AS f LEFT JOIN public.fiscal_document_origins AS o ON o.fiscal_document_id = f.id AND ${mine('o', query)}
       WHERE ${noteOf('f', query)} AND f.canonical_status IN ('autorizada', 'cancelamento_pendente') AND f.purpose = 'normal' AND f.environment = ANY (${sql.param(financialEffectEnvironments())}::text[])
         AND (o.id IS NOT NULL OR f.origin_kind IN ('venda', 'pdv')))
    SELECT COALESCE(SUM(x.cents), 0)::bigint::text AS all_cents,
           COALESCE(pg_catalog.round(SUM(${inGoods('x', lineValue(query))}) FILTER (WHERE f.type IN ('nfe', 'nfce') AND v.id IS NOT NULL AND NOT ${lacks})), 0)::bigint::text AS goods_cents,
           COALESCE(pg_catalog.round(SUM(${inGoods('x', lineValue(query))}) FILTER (WHERE f.type IN ('nfe', 'nfce') AND v.id IS NOT NULL AND ${lacks})), 0)::bigint::text AS uncosted_cents
      FROM valid AS f JOIN public.fiscal_tax_calculations AS k ON k.id = f.calculation_id AND ${mine('k', query)} CROSS JOIN LATERAL ${taxLines} AS x
      LEFT JOIN public.sales_document_items AS v ON ${mine('v', query)} AND v.id::text = x.item
     WHERE f.sale IN (SELECT c.id FROM counted AS c)`)).rows as Row[];
  return { all: big(rows[0]?.all_cents), goods: big(rows[0]?.goods_cents), uncosted: big(rows[0]?.uncosted_cents) };
}

/**
 * O imposto que as devoluções desfizeram, nota a nota. `net`: quanto de cada nota de devolução foi lançado no período, sem imposto cobrado do cliente.
 * Item a item pela quantidade do pedido; pedido que não cita os itens da venda, pela proporção do valor da nota original.
 */
export async function undoneTaxes(tx: DatabaseTransaction, query: RawTotalsQuery, notes: ReadonlyArray<{ note: string; net: bigint }>): Promise<ReadonlyMap<string, { all: bigint; goods: bigint }>> {
  const undone = new Map<string, { all: bigint; goods: bigint }>();
  for (const { note, net } of notes) {
    const ipiSt = (alias: string): SQL => sql`(SELECT COALESCE(SUM((t.line ->> 'amountCents')::bigint), 0) FROM public.fiscal_tax_calculations AS c CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(c.result -> 'items') AS i(item)
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(COALESCE(i.item -> 'taxes', '[]'::jsonb)) AS t(line)
       WHERE c.id = ${sql.raw(alias)}.calculation_id AND ${mine('c', query)} AND t.line ->> 'taxKind' IN ('ipi', 'icms_st') AND COALESCE(t.line ->> 'informative', 'false') <> 'true')`;
    const rows = (await tx.execute(sql`
      SELECT (n.document_cents - ${ipiSt('n')})::text AS note_cents, (o.document_cents - ${ipiSt('o')})::text AS original_cents, (x.cents * 1000000)::bigint::text AS cents,
             pg_catalog.round(CASE WHEN o.type IN ('nfe', 'nfce') AND v.id IS NOT NULL THEN ${inGoods('x', lineValue(query))} ELSE 0 END * 1000000)::bigint::text AS goods, (v.quantity * 10000)::bigint::text AS sold,
             (SELECT (SUM((a.line ->> 'quantity')::numeric) * 10000)::bigint::text FROM public.fiscal_return_requests AS q CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(q.lines) AS a(line)
               WHERE ${mine('q', query)} AND q.id::text = n.origin_id AND a.line ->> 'itemId' = v.id::text) AS returned
        FROM public.fiscal_documents AS n JOIN public.fiscal_documents AS o ON o.id = n.referenced_document_id AND ${noteOf('o', query)}
        JOIN public.fiscal_tax_calculations AS k ON k.id = o.calculation_id AND ${mine('k', query)} CROSS JOIN LATERAL ${taxLines} AS x
        LEFT JOIN public.sales_document_items AS v ON ${mine('v', query)} AND v.id::text = x.item
       WHERE n.id = ${note}::uuid AND ${noteOf('n', query)}`)).rows as Row[];
    const cited = rows.some((row) => row.returned !== null);
    const share = (row: Row, cents: bigint): bigint => {
      if (!cited) return cents;
      const [sold, returned] = [big(row.sold), big(row.returned)];
      return sold === 0n ? 0n : cents * (returned > sold ? sold : returned) / sold;
    };
    const whole = rows.length === 0 ? 0n : big(cited ? rows[0]!.note_cents : rows[0]!.original_cents);
    const total = (key: 'cents' | 'goods'): bigint => (whole === 0n ? 0n : divideRoundHalfEven(rows.reduce((sum, row) => sum + share(row, big(row[key])), 0n) * net, whole * 1_000_000n));
    undone.set(note, { all: total('cents'), goods: total('goods') });
  }
  return undone;
}

/**
 * O crédito de ICMS, PIS e Cofins das compras do período, compra a compra: parte do recebimento e procura a conta dele (o relatório parte do razão).
 * O que foi cobrado menos o que entrou no estoque; a devolução ao fornecedor tira a parte do que voltou. CBS e IBS por fora a recuperar somam à parte (`reform`).
 */
export async function boughtCredits(tx: DatabaseTransaction, query: RawTotalsQuery): Promise<{ credits: bigint; reform: bigint }> {
  const rows = (await tx.execute(sql`
    SELECT r.total_cost_cents::text AS cost, d.total_cents::text AS account, n.total_cents::text AS note, x.*,
           (SELECT COALESCE(SUM(-e.amount_cents), 0)::text FROM public.fin_ledger_entries AS e JOIN public.fin_categories AS c ON c.id = e.category_id AND ${mine('c', query)}
               LEFT JOIN public.fin_category_closed_groups AS v ON ${mine('v', query)} AND v.category_id = e.category_id AND e.competence > v.after_month AND e.competence <= v.through_month
             WHERE ${mine('e', query)} AND e.document_id = d.id AND e.basis = 'competencia' AND e.settlement_id IS NULL AND e.source_kind IN ('documento', 'cancelamento', 'estorno_documento', 'estorno_cancelamento')
               AND e.entry_date >= ${query.from}::date AND e.entry_date <= ${query.to}::date AND COALESCE(v.dre_group, c.dre_group) NOT IN ('investimentos', 'retiradas', 'tributos_cobrados')) AS posted,
           (SELECT COALESCE(pg_catalog.json_agg(pg_catalog.json_build_array((b.abated_cents + b.supplier_credit_cents)::text, b.value_cents::text)), '[]'::json) FROM public.purchase_returns AS b
             WHERE ${mine('b', query)} AND b.receipt_id = r.id AND b.status = 'confirmada' AND EXISTS (
               SELECT 1 FROM public.fin_settlements AS s WHERE ${mine('s', query)} AND b.credit_document_id IS NULL AND s.source = 'devolucao' AND s.source_ref = b.id::text AND s.paid_on >= ${query.from}::date AND s.paid_on <= ${query.to}::date
               UNION ALL SELECT 1 FROM public.fin_documents AS t WHERE ${mine('t', query)} AND t.id = b.credit_document_id AND t.competence_date >= ${query.from}::date AND t.competence_date <= ${query.to}::date)) AS returned
      FROM public.purchase_receipts AS r JOIN public.fin_documents AS d ON d.id = r.payable_document_id AND ${mine('d', query)}
      LEFT JOIN public.fiscal_received_documents AS n ON n.id = r.received_fiscal_document_id AND ${noteOf('n', query)}
     CROSS JOIN LATERAL (SELECT COUNT(*)::text AS lines, COUNT(l.xml_item_number)::text AS from_note, COALESCE(SUM(l.credit_icms_cents + l.credit_pis_cents + l.credit_cofins_cents), 0)::text AS typed,
           COUNT(w.id)::text AS priced, COALESCE(SUM(w.payable_cents), 0)::text AS payable, COALESCE(SUM(CASE w.credit_status WHEN 'a_confirmar' THEN w.cbs_cents + w.ibs_cents END), 0)::text AS reform
         FROM public.purchase_receipt_lines AS l LEFT JOIN public.purchase_receipt_line_reform_taxes AS w ON w.receipt_line_id = l.id AND ${mine('w', query)} WHERE ${mine('l', query)} AND l.receipt_id = r.id) AS x
     WHERE ${mine('r', query)} AND r.status = 'confirmado'`)).rows as Row[];
  const all = { credits: 0n, reform: 0n };
  for (const row of rows) {
    const [cost, typed] = [big(row.cost), big(row.typed)];
    const fromNote = big(row.from_note) > 0n;
    const charged = big(row.priced) === big(row.lines) ? big(row.payable) : fromNote && row.note !== null ? big(row.note) : cost + typed;
    const inPeriod = (credit: bigint): bigint => {
      if (credit <= 0n) return 0n;
      const undone = (row.returned as Array<[string, string]>).reduce((total, [value, back]) => {
        const part = big(value) > big(back) && charged > cost ? divideRoundHalfEven((big(value) - big(back)) * credit, charged - cost) : 0n;
        return total + (part > credit ? credit : part);
      }, 0n);
      return divideRoundHalfEven(credit * big(row.posted), big(row.account)) - undone;
    };
    all.credits += inPeriod(fromNote ? charged - cost - big(row.reform) : typed);
    all.reform += inPeriod(big(row.reform));
  }
  return all;
}
