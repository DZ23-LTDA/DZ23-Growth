/**
 * F4-PEND-SRV (item 5a, I7): vendas confirmadas SEM nota viva — fonte do aviso "venda sem nota" do sino.
 *
 * Venda = `sales_documents` do tipo venda, confirmada, não apagada e não de demonstração. Nota viva = documento fiscal v2 de
 * origem `venda` com a mesma id, do ciclo do contrato que gerou a venda, da venda do caixa espelhada ou ligado pelo vínculo
 * (`fiscal_document_origins`; as ligações de `sales/sales-fiscal-view.ts`, R27-AVISO), e estado vivo (os mesmos de `LIVE_FISCAL_STATUSES`: rascunho, enviando, processando,
 * autorizada, cancelamento pendente, situação incerta, em contingência). Rejeitada, denegada, erro de envio e cancelada deixam
 * a venda sem nota. Venda mista (produto e serviço) com nota viva em só um dos grupos NÃO entra aqui (a tela da venda mostra o
 * grupo que falta). Espelho de venda do caixa cancelada ou apagada fica fora (`pos-sale-link.ts`). "Só os seus": só as vendas cujo dono é a pessoa. O cliente anonimizado (LGPD) aparece sem nome.
 *
 * PEND-226: entra também a venda do caixa que ainda não chegou em Vendas (`inSales: false`, dono = quem abriu o turno, só as unidades de quem
 * pede); sai a venda marcada como nota por outro sistema ou dispensada (`sale-note-marks.ts`).
 */
import { sql } from 'drizzle-orm';

import { LIVE_FISCAL_STATUSES } from '../issuance/state-machine.js';

import { POS_SALE_JOIN, POS_SALE_STANDS, markedWithoutNote, posSaleLabel, posSalesWaiting, withSaleUnits } from './pos-sale-link.js';

import type { DatabaseService } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';

export type SaleWithoutDocument = {
  saleId: string;
  number: string;
  issueDate: string;
  totalCents: number;
  /** `null` quando o cliente foi anonimizado. */
  partyName: string | null;
  ownerId: string;
  /** `false`: venda do caixa que ainda não chegou em Vendas; `saleId` é o dela no caixa e `number` diz a hora. */
  inSales?: false;
};

export type SalesWithoutDocumentQuery = {
  owner?: string; limit: number; from?: string;
  /** Unidades de quem pede, para a venda que só está no caixa; ausente ou `null` = todas (dono da empresa). */
  businessUnitIds?: readonly string[] | null;
};

export interface SalesWithoutDocumentSource {
  list(scope: FiscalScope, query: SalesWithoutDocumentQuery): Promise<{ count: number; items: SaleWithoutDocument[] }>;
}

export const SALES_WITHOUT_DOCUMENT_MAX_LIMIT = 50;

type Row = { id: string; number: string; issue_date: string; total_cents: string; party_name: string | null; owner_id: string; in_sales: boolean; total_count: string | number };

function centsOf(value: string): number {
  if (!/^-?\d+$/u.test(value)) throw new Error('SALES_WITHOUT_DOCUMENT_INVALID_TOTAL');
  const cents = Number(value);
  if (!Number.isSafeInteger(cents)) throw new Error('SALES_WITHOUT_DOCUMENT_INVALID_TOTAL');
  return cents;
}

export function postgresSalesWithoutDocument(database: DatabaseService): SalesWithoutDocumentSource {
  const live = sql.raw(`ARRAY[${LIVE_FISCAL_STATUSES.map((status) => `'${status}'`).join(', ')}]`);
  return {
    async list(scope, query) {
      const filters = [
        query.owner === undefined ? sql`` : sql` AND d.owner_id = ${query.owner}`,
        query.from === undefined ? sql`` : sql` AND d.issue_date >= ${query.from}::date`,
      ];
      const tillFilters = [
        query.owner === undefined ? sql`` : sql` AND r.created_by = ${query.owner}`,
        query.from === undefined ? sql`` : sql` AND ps.business_date >= ${query.from}::date`,
      ];
      const result = await withSaleUnits(database, scope, query.businessUnitIds ?? null, async (tx) => tx.execute(sql`
        SELECT w.id::text AS id, w.label AS number, w.day::text AS issue_date, w.cents::text AS total_cents, w.in_sales,
               CASE WHEN p.anonymized_at IS NULL AND p.deleted_at IS NULL THEN p.name END AS party_name, w.owner_id, pg_catalog.count(*) OVER () AS total_count
          FROM (
        SELECT d.id, d.number::text AS label, d.number AS position, d.issue_date AS day, (pg_catalog.round(d.total * 100))::bigint AS cents, d.party_id::text AS party_key, d.owner_id, TRUE AS in_sales
          FROM public.sales_documents AS d
          ${POS_SALE_JOIN}
         WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.deleted_at IS NULL AND NOT d.is_demo
           AND d.kind = 'venda' AND d.status = 'confirmada' AND ${POS_SALE_STANDS} AND NOT ${markedWithoutNote(scope, sql`d.id`, sql`mirror.pos_key`)}${sql.join(filters, sql``)}
           AND NOT EXISTS (SELECT 1 FROM public.fiscal_documents AS f
                            WHERE f.tenant_id::text = d.tenant_id AND f.company_id::text = d.company_id
                              AND f.origin_kind = 'venda' AND f.origin_id = d.id::text AND f.canonical_status = ANY (${live}))
           AND NOT EXISTS (SELECT 1 FROM public.sales_contract_billings AS b
                             JOIN public.fiscal_documents AS f ON f.origin_kind = 'contrato_ciclo' AND f.origin_id = b.contract_id::text || ':' || b.id::text
                            WHERE b.tenant_id = d.tenant_id AND b.company_id = d.company_id AND b.sales_document_id = d.id
                              AND f.tenant_id::text = b.tenant_id AND f.company_id::text = b.company_id AND f.canonical_status = ANY (${live}))
           AND NOT EXISTS (SELECT 1 FROM public.fiscal_documents AS f
                            WHERE f.tenant_id::text = d.tenant_id AND f.company_id::text = d.company_id AND f.origin_kind = 'pdv' AND f.canonical_status = ANY (${live}) AND f.origin_id = mirror.pos_key)
           AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_origins AS o
                             JOIN public.fiscal_documents AS f ON f.tenant_id = o.tenant_id AND f.company_id = o.company_id AND f.id = o.fiscal_document_id
                            WHERE o.tenant_id::text = d.tenant_id AND o.company_id::text = d.company_id AND o.sales_document_id = d.id
                              AND f.canonical_status = ANY (${live}))
        UNION ALL
        SELECT ps.id, ${await posSaleLabel(tx, scope)}, 0, ps.business_date, ps.total_cents, pg_catalog.lower(ps.client_id), COALESCE(r.created_by, ''), FALSE
          FROM public.pos_sales AS ps
          LEFT JOIN public.pos_cash_registers AS r ON r.tenant_id = ps.tenant_id AND r.company_id = ps.company_id AND r.id = ps.register_id
         WHERE ${posSalesWaiting(scope)} AND NOT ${markedWithoutNote(scope, sql`NULL::uuid`, sql`ps.id::text`)}${sql.join(tillFilters, sql``)}
           AND NOT EXISTS (SELECT 1 FROM public.fiscal_documents AS f
                            WHERE f.tenant_id::text = ps.tenant_id AND f.company_id::text = ps.company_id AND f.origin_kind = 'pdv' AND f.origin_id = ps.id::text AND f.canonical_status = ANY (${live}))
           AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_origins AS o
                             JOIN public.fiscal_documents AS f ON f.tenant_id = o.tenant_id AND f.company_id = o.company_id AND f.id = o.fiscal_document_id
                            WHERE o.tenant_id::text = ps.tenant_id AND o.company_id::text = ps.company_id AND o.pos_sale_id = ps.id AND f.canonical_status = ANY (${live}))
          ) AS w
          LEFT JOIN public.parties AS p ON p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id::text = w.party_key
         ORDER BY w.day DESC, w.position DESC, w.id
         LIMIT ${query.limit}`));
      const rows = result.rows as Row[];
      return {
        count: rows.length === 0 ? 0 : Number(rows[0]!.total_count),
        items: rows.map((row) => ({
          saleId: row.id, number: row.number, issueDate: row.issue_date, totalCents: centsOf(row.total_cents), partyName: row.party_name, ownerId: row.owner_id, ...(row.in_sales ? {} : { inSales: false as const }),
        })),
      };
    },
  };
}

/** App de teste e testes de rota: lista fixa filtrada como no Postgres (dono, data, limite). */
export function inMemorySalesWithoutDocument(rows: ReadonlyArray<SaleWithoutDocument & FiscalScope>): SalesWithoutDocumentSource & { calls: SalesWithoutDocumentQuery[] } {
  const calls: SalesWithoutDocumentQuery[] = [];
  return {
    calls,
    async list(scope, query) {
      calls.push(query);
      const matching = rows
        .filter((row) => row.tenantId === scope.tenantId && row.companyId === scope.companyId)
        .filter((row) => (query.owner === undefined || row.ownerId === query.owner) && (query.from === undefined || row.issueDate >= query.from))
        .sort((a, b) => (a.issueDate === b.issueDate ? Number(b.number) - Number(a.number) : a.issueDate < b.issueDate ? 1 : -1));
      return {
        count: matching.length,
        items: matching.slice(0, query.limit).map(({ tenantId: _t, companyId: _c, ...item }) => item),
      };
    },
  };
}
