/**
 * R27-AVISO: a venda do caixa por trás da venda espelho (`sales_documents.origin = 'pdv'`, marca `{"pdvSaleId": ...}`), a mesma regra
 * nos dois avisos de venda sem nota. Venda do caixa cancelada ou apagada não é venda a notar: o espelho sai da conta, e a nota
 * ligada a ela não serve de nota dele. Linha escondida pela RLS (caixa de outra unidade) não tira o espelho aqui; quem precisa
 * tirar soma a sua condição de unidade.
 *
 * Os trechos usam `d` para `sales_documents`, `mirror.pos_key` para a id da venda do caixa em texto e `ps` para `pos_sales`.
 */
import { sql } from 'drizzle-orm';

import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { postgresSalesChannelReader } from '../../reports/library/sales-channel.reader.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';

export const POS_SALE_JOIN = sql`CROSS JOIN LATERAL (SELECT CASE WHEN d.origin = 'pdv' AND pg_catalog.pg_input_is_valid(d.internal_notes, 'jsonb')
                                            THEN pg_catalog.lower(d.internal_notes::jsonb ->> 'pdvSaleId') END AS pos_key) AS mirror
            LEFT JOIN public.pos_sales AS ps ON ps.tenant_id = d.tenant_id AND ps.company_id = d.company_id AND ps.id::text = mirror.pos_key`;

export const POS_SALE_STANDS = sql`(ps.id IS NULL OR (ps.status <> 'cancelada' AND ps.deleted_at IS NULL))`;

/** Transação que enxerga o caixa das unidades de quem pede; `null` (dono da empresa) = todas as unidades dela. */
export async function withSaleUnits<T>(database: DatabaseService, scope: FiscalScope, businessUnitIds: readonly string[] | null, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
  const units = businessUnitIds ?? await database.withTenantScope(scope, (tx) => postgresSalesChannelReader.companyUnitIds(tx, scope));
  return database.withTenantScope({ ...scope, businessUnitIds: [...units] }, work);
}

/** PEND-226: a venda do caixa não tem número; no aviso ela é "do caixa às 14:32" (a hora da venda, no fuso da empresa). Usa `ps`. */
export async function posSaleLabel(tx: DatabaseTransaction, scope: FiscalScope): Promise<SQL> {
  return sql`('do caixa às ' || pg_catalog.to_char(COALESCE(ps.sold_at, ps.created_at) AT TIME ZONE ${await readCompanyTimeZone(tx, scope)}, 'HH24:MI'))`;
}

/**
 * PEND-226: a venda do caixa que ainda não chegou em Vendas (o espelho sai logo depois da venda, e a venda que falha fica na fila). Usa
 * `ps`; as marcas dos espelhos são lidas uma vez só.
 */
export const posSalesWaiting = (scope: FiscalScope): SQL => sql`ps.tenant_id = ${scope.tenantId} AND ps.company_id = ${scope.companyId} AND ps.status <> 'cancelada' AND ps.deleted_at IS NULL
  AND ps.id::text NOT IN (SELECT e.pos_key FROM (SELECT CASE WHEN pg_catalog.pg_input_is_valid(d.internal_notes, 'jsonb') THEN pg_catalog.lower(d.internal_notes::jsonb ->> 'pdvSaleId') END AS pos_key
        FROM public.sales_documents AS d WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.origin = 'pdv') AS e WHERE e.pos_key IS NOT NULL)`;

/** A venda (`saleId`) ou a venda do caixa (`posKey`, em texto) tem marcação valendo. */
export const markedWithoutNote = (scope: FiscalScope, saleId: SQL, posKey: SQL): SQL => sql`EXISTS (SELECT 1 FROM public.fiscal_sale_note_marks AS m
  WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.undone_at IS NULL AND (m.sales_document_id = ${saleId} OR m.pos_sale_id::text = ${posKey}))`;
