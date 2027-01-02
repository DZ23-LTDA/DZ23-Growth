/**
 * F4-H1: notas fiscais da venda (porta `SaleFiscalView`). Postgres: `fiscal_documents` (v2) da origem `venda` com o id da
 * venda, mais as ligadas pelo vínculo `fiscal_document_origins.sales_document_id` (ciclo do contrato e espelho do PDV).
 * As tabelas fiscais guardam a empresa em uuid; a venda, em texto — a comparação é pelo texto do uuid.
 *
 * F4-FIX-DS-C (C-01): o vínculo é gravado depois da nota, em outra transação, e pode falhar; por isso a nota do ciclo do
 * contrato (origem `<contrato>:<cobrança>` da cobrança que gerou a venda) e a da venda do PDV (origem = a venda do caixa
 * da marca `{"pdvSaleId": ...}` do espelho) são achadas também pela ORIGEM — a mesma regra do guarda do banco
 * (`dz23_private.sales_document_guard`, migração 20261210001230).
 */

import { sql } from 'drizzle-orm';

import { liveReturnQuery } from '../fiscal/events/returns/live-return.query.js';
import { LIVE_FISCAL_STATUSES } from '../fiscal/issuance/state-machine.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { SaleFiscalDocumentSummary, SaleFiscalView, Scope } from './sales.ports.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const LIVE = new Set<string>(LIVE_FISCAL_STATUSES);

type Row = { id: string; type: string; status: string; number: string | null; series: string | null; attempt: number | string; created_at: string | Date };
type Executor = { execute(query: ReturnType<typeof sql>): Promise<{ rows: unknown[] }> };

export const isLiveSaleFiscalStatus = (status: string): boolean => LIVE.has(status);

const summary = (row: Row): SaleFiscalDocumentSummary => ({
  id: row.id, type: row.type, status: row.status, live: LIVE.has(row.status), number: row.number, series: row.series, attempt: Number(row.attempt),
  createdAt: new Date(row.created_at).toISOString(),
});

/** As notas (`d`) da venda: pela origem ou pelo vínculo. */
export const ofSale = (scope: Scope, saleId: string) => sql`d.tenant_id::text = ${scope.tenantId} AND d.company_id::text = ${scope.companyId} AND d.model_version = 2
        AND ((d.origin_kind = 'venda' AND d.origin_id = ${saleId})
          OR (d.origin_kind = 'contrato_ciclo'
              AND d.origin_id IN (SELECT b.contract_id::text || ':' || b.id::text FROM public.sales_contract_billings AS b
                                   WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.sales_document_id = ${saleId}::uuid))
          OR (d.origin_kind = 'pdv'
              AND d.origin_id = (SELECT CASE WHEN pg_input_is_valid(s.internal_notes, 'jsonb') THEN lower(s.internal_notes::jsonb ->> 'pdvSaleId') END
                                   FROM public.sales_documents AS s
                                  WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.id = ${saleId}::uuid
                                    AND s.origin = 'pdv'))
          OR EXISTS (SELECT 1 FROM public.fiscal_document_origins AS o
                      WHERE o.tenant_id = d.tenant_id AND o.company_id = d.company_id AND o.fiscal_document_id = d.id
                        AND o.sales_document_id = ${saleId}::uuid))`;

export function postgresSaleFiscalView(database: DatabaseService): SaleFiscalView<DatabaseTransaction> {
  const read = async (tx: DatabaseTransaction, scope: Scope, saleId: string): Promise<SaleFiscalDocumentSummary[]> => {
    const result = await (tx as unknown as Executor).execute(sql`SELECT d.id::text AS id, d.type, d.canonical_status AS status, d.number, d.series,
        d.attempt, d.created_at
      FROM public.fiscal_documents AS d
      WHERE ${ofSale(scope, saleId)}
      ORDER BY d.created_at DESC, d.attempt DESC`);
    return (result.rows as Row[]).map(summary);
  };
  const readReturn = async (tx: DatabaseTransaction, scope: Scope, saleId: string): Promise<SaleFiscalDocumentSummary | null> => {
    const [row] = (await (tx as unknown as Executor).execute(liveReturnQuery(scope, ofSale(scope, saleId)))).rows as Row[];
    return row ? summary(row) : null;
  };
  return {
    async documentsForSale(scope, saleId, tx) {
      if (!UUID.test(saleId)) return [];
      const id = saleId.toLowerCase();
      return tx ? read(tx, scope, id) : database.withTenantScope(scope, (own) => read(own, scope, id));
    },
    async liveReturnForSale(scope, saleId, tx) {
      if (!UUID.test(saleId)) return null;
      const id = saleId.toLowerCase();
      return tx ? readReturn(tx, scope, id) : database.withTenantScope(scope, (own) => readReturn(own, scope, id));
    },
  };
}

/** Em memória (testes e app de teste): devolve o que `documentsForSale` do teste disser. */
export function staticSaleFiscalView(source: (scope: Scope, saleId: string) => Promise<SaleFiscalDocumentSummary[]>,
  liveReturn?: (scope: Scope, saleId: string) => Promise<SaleFiscalDocumentSummary | null>): SaleFiscalView<unknown> {
  return { documentsForSale: (scope, saleId) => source(scope, saleId), ...(liveReturn ? { liveReturnForSale: (scope: Scope, saleId: string) => liveReturn(scope, saleId) } : {}) };
}
