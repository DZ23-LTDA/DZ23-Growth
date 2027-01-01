import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../../database/index.js';
import type { PosOverviewData, PosOverviewQuery, PosOverviewReader, PosOverviewScope } from './pos-overview.service.js';

/**
 * F5-H3: leitura da visão do caixa no Postgres (tabelas da D1/D6: `pos_cash_registers` = turno, `pos_terminals`, `pos_offline_sales`).
 * Uma transação da empresa e das unidades da sessão (`withTenantScope`, dz23_app com RLS); só SELECT, nenhuma trava. O recorte de
 * unidade é explícito (além do RLS): sem unidade sempre; com unidade só as da lista; lista vazia = só as sem unidade.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function unitFilter(column: SQL, scope: PosOverviewScope): SQL {
  const units = [...new Set(scope.businessUnitIds)].filter((id) => UUID.test(id)).map((id) => id.toLowerCase());
  if (units.length === 0) return sql`${column} IS NULL`;
  const array = sql`ARRAY[${sql.join(units.map((id) => sql`${id}`), sql`, `)}]::uuid[]`;
  return sql`(${column} IS NULL OR ${column} = ANY (${array}))`;
}

/** integer/bigint do Postgres (contador) → inteiro seguro. */
function safeInt(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/u.test(value) && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  throw new Error(`POS_OVERVIEW_COUNT_OUT_OF_RANGE:${String(value)}`);
}

const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();

export class PostgresPosOverviewReader implements PosOverviewReader {
  constructor(private readonly database: DatabaseService) {}

  async read(scope: PosOverviewScope, query: PosOverviewQuery): Promise<PosOverviewData> {
    const { tenantId, companyId } = scope;
    return this.database.withTenantScope({ tenantId, companyId, businessUnitIds: [...scope.businessUnitIds] }, async (tx) => {
      const shiftConditions: SQL[] = [
        sql`r.tenant_id = ${tenantId}`, sql`r.company_id = ${companyId}`, sql`r.status IN ('aberto', 'fechando')`, sql`r.deleted_at IS NULL`,
        unitFilter(sql`r.business_unit_id`, scope),
      ];
      if (query.ownerId !== null) shiftConditions.push(sql`r.created_by = ${query.ownerId}`);
      const counts = await tx.execute(sql`
        SELECT pg_catalog.count(*)::text AS open_count,
               pg_catalog.count(*) FILTER (WHERE r.opened_at < ${query.longOpenBefore}::timestamptz)::text AS long_open_count
          FROM public.pos_cash_registers AS r
         WHERE ${sql.join(shiftConditions, sql` AND `)}`);
      const items = await tx.execute(sql`
        SELECT r.id::text AS id, r.terminal_id::text AS terminal_id, t.name AS terminal_name, r.operator, r.opened_at
          FROM public.pos_cash_registers AS r
          LEFT JOIN public.pos_terminals AS t ON t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.id = r.terminal_id
         WHERE ${sql.join(shiftConditions, sql` AND `)} AND r.opened_at < ${query.longOpenBefore}::timestamptz
         ORDER BY r.opened_at, r.id
         LIMIT ${query.itemLimit}`);
      const offlineConditions: SQL[] = [
        sql`o.tenant_id = ${tenantId}`, sql`o.company_id = ${companyId}`, sql`o.state IN ('pendencia_estoque', 'recusada')`, sql`o.resolved_at IS NULL`,
        unitFilter(sql`o.business_unit_id`, scope),
      ];
      if (query.ownerId !== null) offlineConditions.push(sql`r.created_by = ${query.ownerId}`);
      const offline = await tx.execute(sql`
        SELECT pg_catalog.count(*)::text AS offline_pending_count
          FROM public.pos_offline_sales AS o
          LEFT JOIN public.pos_cash_registers AS r ON r.id = o.register_id AND r.tenant_id = o.tenant_id AND r.company_id = o.company_id
         WHERE ${sql.join(offlineConditions, sql` AND `)}`);
      const approvals = query.approvals ? await tx.execute(sql`
        SELECT pg_catalog.count(*)::text AS approval_count
          FROM public.pos_offline_sales AS o
         WHERE o.tenant_id = ${tenantId} AND o.company_id = ${companyId} AND o.approval_state = 'pendente' AND ${unitFilter(sql`o.business_unit_id`, scope)}`) : null;
      const unusual = query.approvals ? await tx.execute(sql`
        SELECT pg_catalog.count(*)::text AS unusual_count
          FROM public.pos_offline_sales AS o
         WHERE o.tenant_id = ${tenantId} AND o.company_id = ${companyId} AND o.received_at >= ${query.approvals.unusualSince}::timestamptz
           AND o.conflicts @> '[{"kind":"fora_do_normal"}]'::jsonb AND ${unitFilter(sql`o.business_unit_id`, scope)}`) : null;
      const count = (counts.rows[0] ?? {}) as Record<string, unknown>;
      return {
        openCount: safeInt(count.open_count ?? 0),
        longOpenCount: safeInt(count.long_open_count ?? 0),
        longOpen: (items.rows as Array<Record<string, unknown>>).map((row) => ({
          id: String(row.id), terminalId: typeof row.terminal_id === 'string' ? row.terminal_id : null,
          terminalName: typeof row.terminal_name === 'string' ? row.terminal_name : null, operator: String(row.operator), openedAt: iso(row.opened_at),
        })),
        offlinePendingCount: safeInt(((offline.rows[0] ?? {}) as Record<string, unknown>).offline_pending_count ?? 0),
        ...(approvals ? { offlineApprovalCount: safeInt(((approvals.rows[0] ?? {}) as Record<string, unknown>).approval_count ?? 0) } : {}),
        ...(unusual ? { offlineUnusualCount: safeInt(((unusual.rows[0] ?? {}) as Record<string, unknown>).unusual_count ?? 0) } : {}),
      };
    });
  }
}
