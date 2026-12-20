import { sql } from 'drizzle-orm';

import type { DatabaseTransaction } from '../../database/index.js';
import type { LedgerSqlClient } from '../ledger/index.js';

/**
 * FIX-O11A (REQ-F5-025) / JUNCAO-O12 (FIX-O12B, T-O11-08): leitura das contagens CEGAS ativas (aberta, contando, em revisão) no
 * Postgres. Vive no domínio da contagem para que as análises (`inventory/analytics`) declarem a porta sem depender de plugin; o
 * recorte compartilhado (`plugins/inventory-blind-count.ts`) reexporta estas funções. Só leitura, sob a RLS do dz23_app.
 */
export type BlindCount = { locationId: string; productIds: string[] | null };

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Contagens cegas ativas dos depósitos (RLS do dz23_app; só leitura). */
export async function postgresBlindCounts(tx: LedgerSqlClient, scope: { tenantId: string; companyId: string }, locationIds: readonly string[]): Promise<BlindCount[]> {
  const ids = locationIds.filter((id) => UUID_TEXT.test(id)).map((id) => id.toLowerCase());
  if (ids.length === 0) return [];
  const result = await (tx as DatabaseTransaction).execute(sql`SELECT c.location_id::text AS location_id, c.product_ids::text[] AS product_ids FROM public.inventory_counts AS c
    WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.blind AND c.status IN ('aberta', 'contando', 'em_revisao')
      AND c.location_id = ANY(${`{${ids.join(',')}}`}::uuid[]) ORDER BY c.location_id, c.id`);
  return (result.rows as Array<{ location_id: string; product_ids: string[] | null }>).map((row) => ({
    locationId: String(row.location_id).toLowerCase(), productIds: row.product_ids ? row.product_ids.map((id) => String(id).toLowerCase()) : null,
  }));
}

/** Contagens cegas ativas de TODOS os depósitos da empresa (a rota antiga de movimentos não tem depósito na linha). */
export async function postgresCompanyBlindCounts(tx: LedgerSqlClient, scope: { tenantId: string; companyId: string }): Promise<BlindCount[]> {
  const result = await (tx as DatabaseTransaction).execute(sql`SELECT c.location_id::text AS location_id, c.product_ids::text[] AS product_ids FROM public.inventory_counts AS c
    WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.blind AND c.status IN ('aberta', 'contando', 'em_revisao')
    ORDER BY c.location_id, c.id`);
  return (result.rows as Array<{ location_id: string; product_ids: string[] | null }>).map((row) => ({
    locationId: String(row.location_id).toLowerCase(), productIds: row.product_ids ? row.product_ids.map((id) => String(id).toLowerCase()) : null,
  }));
}
