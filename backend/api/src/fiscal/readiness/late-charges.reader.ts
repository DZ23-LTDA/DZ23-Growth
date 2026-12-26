import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';

/**
 * R27-B6 (D5): juros, multas e acréscimos de renegociação recebidos em títulos com CBS e IBS cobrados, para o contador. Estão sujeitos à CBS e
 * ao IBS e o sistema não emite nota de débito: aqui só se lista, nada é gravado nem calculado. Sai do CAIXA do razão, então o estorno aparece
 * negativo no dia em que foi feito.
 */
export type LateCharge = { receivedOn: string; documentId: string; documentNumber: string | null; description: string; amountCents: number };
export type LateCharges = { items: LateCharge[]; /** Do período inteiro, não só desta página. */ count: number; totalCents: number; /** Peça de novo com `offset` = este número. */ next: number | null };
export type LateChargesQuery = { from: string; to: string; offset: number };
export type LateChargesReader = (scope: FiscalScope, query: LateChargesQuery) => Promise<LateCharges>;

export const LATE_CHARGES_PAGE = 100;

export const postgresLateChargesReader = (database: Pick<DatabaseService, 'withTenantScope'>): LateChargesReader => (scope, query) => database.withTenantScope(scope, async (tx) => {
  const { rows } = await tx.execute<{ received_on: string | null; document_id: string | null; document_number: string | null; description: string | null; cents: string | null; count: number; total: string }>(sql`
    WITH charges AS (
      SELECT e.entry_date, e.settlement_id, d.id AS document_id, d.document_number, d.description, sum(e.amount_cents) AS cents
        FROM public.fin_ledger_entries AS e
        JOIN public.fin_categories AS c ON c.id = e.category_id AND c.tenant_id = e.tenant_id AND c.company_id = e.company_id AND c.system_key = 'juros_recebidos'
        JOIN public.fin_documents AS d ON d.id = e.document_id AND d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.direction = 'receber'
       WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.basis = 'caixa' AND e.entry_date BETWEEN ${query.from}::date AND ${query.to}::date
         AND EXISTS (SELECT 1 FROM public.fin_allocations AS a JOIN public.fin_categories AS t ON t.id = a.category_id AND t.tenant_id = a.tenant_id AND t.company_id = a.company_id
                      WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND t.system_key = 'cbs_ibs_cobrados')
       GROUP BY e.entry_date, e.settlement_id, d.id, d.document_number, d.description),
    page AS (SELECT * FROM charges ORDER BY entry_date, document_id, settlement_id LIMIT ${LATE_CHARGES_PAGE} OFFSET ${query.offset})
    SELECT p.entry_date::text AS received_on, p.document_id::text AS document_id, p.document_number, p.description, p.cents::text AS cents, t.count, t.total
      FROM (SELECT count(*)::int AS count, COALESCE(sum(cents), 0)::text AS total FROM charges) AS t LEFT JOIN page AS p ON true
     ORDER BY p.entry_date, p.document_id, p.settlement_id`);
  const items = rows.filter((row) => row.document_id !== null).map((row) => ({ receivedOn: row.received_on!, documentId: row.document_id!, documentNumber: row.document_number,
    description: row.description!, amountCents: Number(row.cents) }));
  const [first] = rows;
  const read = query.offset + items.length;
  return { items, count: first!.count, totalCents: Number(first!.total), next: items.length > 0 && read < first!.count ? read : null };
});
