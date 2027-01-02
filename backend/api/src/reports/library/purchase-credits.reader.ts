import { sql } from 'drizzle-orm';

import { CATEGORY_GROUP, CATEGORY_GROUP_JOIN } from '../../finance/dre/category-group.sql.js';
import { rowsOf, safeInt } from './sales-channel.sql.js';
import { netRevenuePeriod } from './sales-taxes.reader.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { SalesScope } from '../../sales/sales.types.js';

/*
 * O crédito de ICMS, PIS e Cofins das compras, por mês. A conta do fornecedor entra na DRE pelo valor cobrado, com o imposto dentro; o estoque (e a
 * margem) fica sem o que a empresa recupera. A diferença é o crédito, que abate o imposto das vendas na guia: sem ele, a DRE contaria o mesmo imposto
 * na compra e na venda.
 *
 * - Segue o lançamento da conta da compra no razão, no mês dele: compra sem conta não tem despesa nem crédito, e a parcela cancelada leva a parte dela.
 * - Linha feita à mão: os créditos gravados nela. Nota lida do XML: o valor da nota menos o custo dos itens. CBS e IBS ficam fora.
 * - A devolução de compra desfaz o crédito do que voltou, no dia em que entrou no financeiro.
 */
export async function postgresPurchaseCredits(tx: DatabaseTransaction, scope: SalesScope, whole: { from: string; to: string }): Promise<ReadonlyArray<{ month: string; cents: number }>> {
  const period = netRevenuePeriod(whole);
  if (!period) return [];
  const own = (alias: string): SQL => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;
  const rows = rowsOf(await tx.execute(sql`
    WITH posted AS MATERIALIZED (
      SELECT e.document_id, e.competence AS month, -pg_catalog.sum(e.amount_cents) AS cents
        FROM public.fin_ledger_entries AS e JOIN public.fin_categories AS c ON ${own('c')} AND c.id = e.category_id ${CATEGORY_GROUP_JOIN}
       WHERE ${own('e')} AND e.basis = 'competencia' AND e.source_kind = ANY (ARRAY['documento', 'cancelamento', 'estorno_documento', 'estorno_cancelamento']::text[]) AND e.entry_date BETWEEN ${period.from}::date AND ${period.to}::date
         AND ${CATEGORY_GROUP} <> ALL (ARRAY['investimentos', 'retiradas', 'tributos_cobrados']::text[])
         AND e.document_id IN (SELECT r.payable_document_id FROM public.purchase_receipts AS r WHERE ${own('r')} AND r.status = 'confirmado')
       GROUP BY 1, 2
    ),
    given_back AS MATERIALIZED (
      SELECT d.id, d.receipt_id, pg_catalog.left(f.day::text, 7) AS month, d.abated_cents + d.supplier_credit_cents AS charged, d.value_cents AS cost
        FROM public.purchase_returns AS d
       CROSS JOIN LATERAL (SELECT COALESCE((SELECT t.competence_date FROM public.fin_documents AS t WHERE ${own('t')} AND t.id = d.credit_document_id),
           (SELECT pg_catalog.min(s.paid_on) FROM public.fin_settlements AS s WHERE ${own('s')} AND s.source = 'devolucao' AND s.source_ref = d.id::text)) AS day) AS f
       WHERE ${own('d')} AND d.status = 'confirmada' AND f.day BETWEEN ${period.from}::date AND ${period.to}::date
    ),
    bought AS MATERIALIZED (
      SELECT r.id, r.payable_document_id, l.cost, l.manual_credit, l.reform_credit,
             COALESCE(l.charged, CASE WHEN l.from_xml THEN n.total_cents END, l.cost + l.manual_credit) AS charged, l.from_xml
        FROM public.purchase_receipts AS r
        LEFT JOIN public.fiscal_received_documents AS n ON n.tenant_key = r.tenant_id AND n.company_key = r.company_id AND n.id = r.received_fiscal_document_id
       CROSS JOIN LATERAL (
         SELECT COALESCE(pg_catalog.sum(i.cost_cents), 0) AS cost, COALESCE(pg_catalog.sum(i.credit_icms_cents + i.credit_pis_cents + i.credit_cofins_cents), 0) AS manual_credit,
                COALESCE(pg_catalog.sum(t.cbs_credit_cents + t.ibs_credit_cents), 0) AS reform_credit, COALESCE(pg_catalog.bool_or(i.xml_item_number IS NOT NULL), FALSE) AS from_xml,
                CASE WHEN pg_catalog.count(*) = pg_catalog.count(t.id) THEN pg_catalog.sum(t.payable_cents) END AS charged
           FROM public.purchase_receipt_lines AS i LEFT JOIN public.purchase_receipt_line_reform_taxes AS t ON ${own('t')} AND t.receipt_line_id = i.id
          WHERE ${own('i')} AND i.receipt_id = r.id) AS l
       WHERE ${own('r')} AND r.status = 'confirmado'
         AND (r.payable_document_id IN (SELECT p.document_id FROM posted AS p) OR r.id IN (SELECT g.receipt_id FROM given_back AS g))
    ),
    credit AS MATERIALIZED (
      SELECT b.*, CASE WHEN b.from_xml THEN GREATEST(b.charged - b.cost - b.reform_credit, 0) ELSE b.manual_credit END AS cents FROM bought AS b
    )
    SELECT x.month, pg_catalog.sum(x.cents)::bigint::text AS cents FROM (
      SELECT p.month, pg_catalog.round(c.cents * p.cents / NULLIF(d.total_cents, 0)) AS cents
        FROM posted AS p JOIN credit AS c ON c.payable_document_id = p.document_id AND c.cents > 0 JOIN public.fin_documents AS d ON ${own('d')} AND d.id = p.document_id
      UNION ALL
      SELECT g.month, -LEAST(COALESCE(pg_catalog.round(GREATEST(g.charged - g.cost, 0) * c.cents / NULLIF(c.charged - c.cost, 0)), 0), c.cents)
        FROM given_back AS g JOIN credit AS c ON c.id = g.receipt_id AND c.cents > 0 AND c.payable_document_id IS NOT NULL
    ) AS x GROUP BY 1 HAVING pg_catalog.sum(x.cents) <> 0 ORDER BY 1`));
  return rows.map((row) => ({ month: String(row.month), cents: safeInt(row.cents, 'purchase_credits') }));
}
