import { sql } from 'drizzle-orm';

import { sumCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { CATEGORY_GROUP, CATEGORY_GROUP_JOIN } from '../../finance/dre/category-group.sql.js';
import { financeSystemCategoryId } from '../../finance/setup/system-categories.js';
import { rowsOf, safeInt } from './sales-channel.sql.js';
import { netRevenuePeriod } from './sales-taxes.reader.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { DreGroup, DreTaxFacts } from '../../finance/dre/dre.types.js';
import type { SalesScope } from '../../sales/sales.types.js';

/*
 * O crédito de ICMS, PIS e Cofins das compras, por mês. A conta do fornecedor entra na DRE pelo valor cobrado, com o imposto dentro; o estoque (e a
 * margem) fica sem o que a empresa recupera. A diferença é o crédito, que abate o imposto das vendas na guia: sem ele, a DRE contaria o mesmo imposto
 * na compra e na venda.
 *
 * - Segue o lançamento da conta da compra no razão, no mês dele: compra sem conta não tem despesa nem crédito, e a parcela cancelada leva a parte dela.
 * - Linha feita à mão: os créditos gravados nela. Nota lida do XML: o valor da nota menos o custo dos itens.
 * - A devolução de compra desfaz o crédito do que voltou, no dia em que entrou no financeiro.
 * - CBS e IBS a recuperar (`reform`) vêm à parte, na categoria da despesa: não abatem a guia do ICMS, do PIS e da Cofins. Só o cobrado por fora, de quem
 *   toma o crédito. O crédito do fornecedor do Simples fica: está dentro do preço e do custo do estoque. Sem crédito, o imposto também fica na despesa.
 */
export async function postgresPurchaseCredits(tx: DatabaseTransaction, scope: SalesScope, whole: { from: string; to: string }): Promise<Required<Pick<DreTaxFacts, 'purchaseCredits' | 'reformCredits'>>> {
  const period = netRevenuePeriod(whole);
  if (!period) return { purchaseCredits: [], reformCredits: [] };
  const own = (alias: string): SQL => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;
  const rows = rowsOf(await tx.execute(sql`
    WITH posted AS MATERIALIZED (
      SELECT e.document_id, e.competence AS month, e.category_id, ${CATEGORY_GROUP} AS dre_group, -pg_catalog.sum(e.amount_cents) AS cents
        FROM public.fin_ledger_entries AS e JOIN public.fin_categories AS c ON ${own('c')} AND c.id = e.category_id ${CATEGORY_GROUP_JOIN}
       WHERE ${own('e')} AND e.basis = 'competencia' AND e.source_kind = ANY (ARRAY['documento', 'cancelamento', 'estorno_documento', 'estorno_cancelamento']::text[]) AND e.entry_date BETWEEN ${period.from}::date AND ${period.to}::date
         AND ${CATEGORY_GROUP} <> ALL (ARRAY['investimentos', 'retiradas', 'tributos_cobrados']::text[])
         AND e.document_id IN (SELECT r.payable_document_id FROM public.purchase_receipts AS r WHERE ${own('r')} AND r.status = 'confirmado')
       GROUP BY 1, 2, 3, 4
    ),
    given_back AS MATERIALIZED (
      SELECT d.id, d.receipt_id, pg_catalog.left(f.day::text, 7) AS month, d.abated_cents + d.supplier_credit_cents AS charged, d.value_cents AS cost, CASE WHEN d.abated_cents = 0 THEN d.credit_document_id END AS credit_document_id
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
                COALESCE(pg_catalog.sum(t.cbs_cents + t.ibs_cents) FILTER (WHERE t.credit_status = 'a_confirmar'), 0) AS reform_credit, COALESCE(pg_catalog.bool_or(i.xml_item_number IS NOT NULL), FALSE) AS from_xml,
                CASE WHEN pg_catalog.count(*) = pg_catalog.count(t.id) THEN pg_catalog.sum(t.payable_cents) END AS charged
           FROM public.purchase_receipt_lines AS i LEFT JOIN public.purchase_receipt_line_reform_taxes AS t ON ${own('t')} AND t.receipt_line_id = i.id
          WHERE ${own('i')} AND i.receipt_id = r.id) AS l
       WHERE ${own('r')} AND r.status = 'confirmado'
         AND (r.payable_document_id IN (SELECT p.document_id FROM posted AS p) OR r.id IN (SELECT g.receipt_id FROM given_back AS g))
    ),
    credit AS MATERIALIZED (
      SELECT b.*, CASE WHEN b.from_xml THEN GREATEST(b.charged - b.cost - b.reform_credit, 0) ELSE b.manual_credit END AS cents FROM bought AS b
    )
    SELECT p.document_id::text AS purchase, p.month, p.category_id::text AS category_id, p.dre_group, p.cents::text AS part, d.total_cents::text AS whole, c.cents::text AS credit, c.reform_credit::text AS reform, FALSE AS back
      FROM posted AS p JOIN credit AS c ON c.payable_document_id = p.document_id JOIN public.fin_documents AS d ON ${own('d')} AND d.id = p.document_id
     WHERE c.cents > 0 OR c.reform_credit > 0
    UNION ALL
    SELECT g.id::text, g.month, k.category_id::text, k.dre_group, GREATEST(g.charged - g.cost, 0)::text, (c.charged - c.cost)::text, c.cents::text, c.reform_credit::text, TRUE
      FROM given_back AS g JOIN credit AS c ON c.id = g.receipt_id AND c.payable_document_id IS NOT NULL
      LEFT JOIN LATERAL (SELECT e.category_id, ${CATEGORY_GROUP} AS dre_group FROM public.fin_ledger_entries AS e JOIN public.fin_categories AS c ON ${own('c')} AND c.id = e.category_id ${CATEGORY_GROUP_JOIN}
                          WHERE ${own('e')} AND e.document_id = g.credit_document_id AND e.basis = 'competencia' ORDER BY e.entry_date, e.id LIMIT 1) AS k ON TRUE
     WHERE (c.cents > 0 OR c.reform_credit > 0) AND c.charged > c.cost
     ORDER BY month, purchase, category_id`));
  const purchases = new Map<string, CreditRow[]>();
  for (const row of rows) {
    const key = `${String(row.back)}:${String(row.purchase)}:${String(row.month)}`;
    const part: CreditRow = { month: String(row.month), categoryId: row.category_id === null ? null : String(row.category_id), dreGroup: row.dre_group as DreGroup | null, part: String(row.part), whole: String(row.whole),
      credit: String(row.credit), reform: String(row.reform), back: row.back === true };
    purchases.set(key, [...(purchases.get(key) ?? []), part]);
  }
  const byMonth = new Map<string, number>();
  const reformCredits: NonNullable<DreTaxFacts['reformCredits']>[number][] = [];
  const returns = { categoryId: financeSystemCategoryId(scope, 'devolucoes_notas'), dreGroup: 'deducoes' as const };
  for (const parts of purchases.values()) {
    const { month, back } = parts[0]!;
    const sign = back ? -1 : 1;
    const share = (key: 'credit' | 'reform', upTo: number): number => {
      const [all, part, whole] = [BigInt(parts[0]![key]), parts.slice(0, upTo).reduce((sum, row) => sum + BigInt(row.part), 0n), BigInt(parts[0]!.whole)];
      const cents = all <= 0n || whole === 0n ? 0n : divideRoundHalfEven(all * part, whole);
      return safeInt((back && cents > all ? all : cents).toString(), 'purchase_credits');
    };
    byMonth.set(month, sumCents([byMonth.get(month) ?? 0, sign * share('credit', parts.length)]));
    parts.forEach((row, index) => {
      // Conta em mais de uma categoria: cada uma leva a diferença do acumulado, e a soma é a da compra.
      const cents = sign * (share('reform', index + 1) - share('reform', index));
      if (cents !== 0) reformCredits.push({ month, cents, ...(row.categoryId === null || row.dreGroup === null ? returns : { categoryId: row.categoryId, dreGroup: row.dreGroup }) });
    });
  }
  return { purchaseCredits: [...byMonth].filter(([, cents]) => cents !== 0).map(([month, cents]) => ({ month, cents })), reformCredits };
}

/** Uma compra (ou devolução) num mês e numa categoria: `part` de `whole` é quanto do crédito entra. */
interface CreditRow { month: string; categoryId: string | null; dreGroup: DreGroup | null; part: string; whole: string; credit: string; reform: string; back: boolean }
