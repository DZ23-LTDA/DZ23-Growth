/**
 * F4-PEND-SRV (item 5a, I7): vendas confirmadas à espera de nota, fonte do aviso "venda sem nota" do sino.
 *
 * R27 (REV2): a regra é a de `year-end-pending.ts` (`withClassifiedSales`), a mesma da lista de fim de ano: aqui entra a venda pendente, com ou sem
 * configuração fiscal na empresa. Fica fora a que tem nota que vale em tudo o que pede nota, a que está com a nota em processamento e a marcada
 * como nota por outro sistema ou dispensada. Venda mista com nota só dos produtos entra, porque falta a dos serviços; nota de teste não
 * serve. `from` é a data do FATO (no contrato, o 1º dia da competência), a mesma que separa os dois lados da virada: nenhuma venda fica nos dois
 * avisos nem fora deles. "Só os seus" pelo dono da venda (e do contrato); unidade como na F5. O cliente anonimizado (LGPD) aparece sem nome.
 * A venda do caixa que ainda não chegou em Vendas entra com `inSales: false` (dono = quem abriu o turno).
 */
import { sql } from 'drizzle-orm';

import { withClassifiedSales } from './year-end-pending.js';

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
  /** Unidades de quem pede; ausente ou `null` = todas (dono da empresa). */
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
  return {
    async list(scope, query) {
      const rows = await withClassifiedSales<Row>(database, scope, { from: query.from ?? null, before: null }, { owner: query.owner ?? null, businessUnitIds: query.businessUnitIds ?? null }, sql`
        SELECT w.id::text AS id, w.label AS number, w.sale_day::text AS issue_date, w.total_cents::text AS total_cents, w.in_sales, w.owner_id, w.total_count,
               CASE WHEN p.anonymized_at IS NULL AND p.deleted_at IS NULL THEN p.name END AS party_name
          FROM (SELECT k.*, pg_catalog.count(*) OVER () AS total_count FROM classified AS k
                 WHERE k.place NOT IN ('marcada', 'fora_da_janela') AND k.situation <> 'em_processamento'
                 ORDER BY k.sale_day DESC, k.number DESC, k.id LIMIT ${query.limit}) AS w
          LEFT JOIN public.parties AS p ON p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id::text = w.party_key
         ORDER BY w.sale_day DESC, w.number DESC, w.id`);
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
