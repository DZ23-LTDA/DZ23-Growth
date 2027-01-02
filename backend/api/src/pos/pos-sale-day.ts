/**
 * REQ-F4-095: o dia da venda do caixa. É o único cálculo desse dia, usado no preço (tributo de dentro), na regra de imposto e na nota.
 *
 * - Hora: a da venda sem internet (`sold_at`) ou, na venda com internet, a do registro no servidor (`created_at`).
 * - Fuso: o do estabelecimento do terminal; terminal sem estabelecimento usa o da matriz e, sem matriz, o da empresa.
 * - Prova do servidor: a hora do aparelho nunca leva a venda para antes da abertura do turno, que é gravada pelo servidor.
 *
 * O dia da venda em Vendas, no financeiro e nos relatórios continua o da empresa (`pos_sales.business_date`).
 */
import { sql } from 'drizzle-orm';

import { businessDateOf } from '../../../shared/src/business-date.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';

import type { DatabaseTransaction } from '../database/index.js';

export interface PosSaleMoment {
  /** `null` = venda com internet. */
  soldOfflineAt: Date | null;
  recordedAt: Date;
  shiftOpenedAt: Date | null;
  timeZone: string;
}

export function posSaleDayOf({ soldOfflineAt, recordedAt, shiftOpenedAt, timeZone }: PosSaleMoment): string {
  const at = soldOfflineAt ?? recordedAt;
  return businessDateOf(shiftOpenedAt !== null && at < shiftOpenedAt ? shiftOpenedAt : at, timeZone);
}

const instant = (value: unknown): Date | null => (value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null);

/** `pending`: venda que ainda vai ser gravada, com o turno e a hora dela. `null` = a venda não está no caixa. */
export async function readPosSaleDay(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }, saleId: string,
  pending?: { shiftId: string; at: Date }): Promise<string | null> {
  const result = await tx.execute(sql`
    SELECT s.sold_at, s.created_at, r.opened_at, e.time_zone
      FROM (SELECT ${saleId}::uuid AS sale_id, ${pending?.shiftId ?? null}::uuid AS shift_id) AS q
      LEFT JOIN public.pos_sales AS s ON s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.id = q.sale_id
      LEFT JOIN public.pos_cash_registers AS r ON r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = COALESCE(s.register_id, q.shift_id)
      LEFT JOIN public.pos_terminals AS t ON t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.id = r.terminal_id
      LEFT JOIN public.company_establishments AS e ON e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId}
            AND CASE WHEN t.establishment_id IS NULL THEN e.is_head_office ELSE e.id = t.establishment_id END
     LIMIT 1`);
  const row = (result.rows[0] ?? {}) as { sold_at?: unknown; created_at?: unknown; opened_at?: unknown; time_zone?: unknown };
  const recordedAt = instant(row.created_at) ?? pending?.at ?? null;
  if (recordedAt === null) return null;
  return posSaleDayOf({ soldOfflineAt: instant(row.sold_at), recordedAt, shiftOpenedAt: instant(row.opened_at),
    timeZone: typeof row.time_zone === 'string' ? row.time_zone : await readCompanyTimeZone(tx, scope) });
}
