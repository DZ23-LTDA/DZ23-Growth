/**
 * REQ-F4-095: o dia da venda do caixa. É o único cálculo desse dia, usado no preço (tributo de dentro), na regra de imposto, na trava da nota
 * e nas listas de venda sem nota (`posSaleDayJoin`, o mesmo cálculo em SQL).
 *
 * - Prova: o que o servidor gravou. A venda existia quando chegou (`created_at`) ou, se antes disso, quando o turno dela foi fechado (`closed_at`).
 *   O fechamento não prova a venda que o próprio aparelho data de depois dele: para essa, só a chegada.
 * - Hora: a da venda sem internet (`sold_at`), nunca depois da prova nem antes da abertura do turno; na venda com internet, a do registro no servidor.
 * - Virada: o dia em que a regra de imposto muda, todo 1º de janeiro e o início da cobrança de CBS e IBS (`REFORM_CHARGE_SINCE`). A hora do aparelho
 *   não leva a venda para antes da virada sem prova: nesse caso vale o dia da prova, e `movedFrom` diz o dia que o aparelho marcou. Essa venda fica a
 *   conferir (`offline-sync/`, motivo `dia_da_virada`). Nota já autorizada não muda.
 * - Fuso: o do estabelecimento do terminal; terminal sem estabelecimento usa o da matriz e, sem matriz, o da empresa.
 *
 * O dia da venda em Vendas, no financeiro e nos relatórios continua o da empresa (`pos_sales.business_date`).
 */
import { sql } from 'drizzle-orm';

import { businessDateOf } from '../../../shared/src/business-date.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { REFORM_CHARGE_SINCE } from '../fiscal/tax-rules/reform-calendar.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/index.js';

type PosScope = { tenantId: string; companyId: string };

export interface PosSaleMoment {
  /** `null` = venda com internet. */
  soldOfflineAt: Date | null;
  recordedAt: Date;
  shiftOpenedAt: Date | null;
  /** `null` = turno ainda aberto. */
  shiftClosedAt: Date | null;
  timeZone: string;
}

/** `provenOn`: o dia em que o servidor prova que a venda já existia. `movedFrom`: o dia da hora do aparelho, só na venda que a virada trouxe para `day`. */
export interface PosSaleDay { day: string; provenOn: string; movedFrom?: string }

/** A última virada até este dia. */
const turnUntil = (day: string) => [`${day.slice(0, 4)}-01-01`, REFORM_CHARGE_SINCE].filter((turn) => turn <= day).sort().at(-1)!;

const earlier = (a: Date, b: Date | null) => (b !== null && b < a ? b : a);

export function posSaleDayOf({ soldOfflineAt, recordedAt, shiftOpenedAt, shiftClosedAt, timeZone }: PosSaleMoment): PosSaleDay {
  const closing = soldOfflineAt !== null && shiftClosedAt !== null && soldOfflineAt > shiftClosedAt ? null : shiftClosedAt;
  const proof = earlier(recordedAt, closing);
  const sold = soldOfflineAt ?? recordedAt;
  const day = businessDateOf(earlier(shiftOpenedAt !== null && sold < shiftOpenedAt ? shiftOpenedAt : sold, proof), timeZone);
  const provenOn = businessDateOf(proof, timeZone);
  return day < turnUntil(provenOn) ? { day: provenOn, provenOn, movedFrom: day } : { day, provenOn };
}

const instant = (value: unknown): Date | null => (value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null);

/** Venda que ainda vai ser gravada: chega agora, no relógio do banco, o mesmo que vai gravar `created_at`. `now` troca esse relógio (testes). */
export interface PendingPosSale { shiftId: string; soldOfflineAt: Date | null; now?: Date | undefined }

/** `null` = a venda não está no caixa. */
async function readMoment(tx: DatabaseTransaction, scope: PosScope, saleId: string, pending?: PendingPosSale): Promise<PosSaleMoment | null> {
  const result = await tx.execute(sql`
    SELECT s.sold_at, s.created_at, r.opened_at, r.closed_at, e.time_zone, now() AS server_now
      FROM (SELECT ${saleId}::uuid AS sale_id, ${pending?.shiftId ?? null}::uuid AS shift_id) AS q
      LEFT JOIN public.pos_sales AS s ON s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.id = q.sale_id
      LEFT JOIN public.pos_cash_registers AS r ON r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = COALESCE(s.register_id, q.shift_id)
      LEFT JOIN public.pos_terminals AS t ON t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.id = r.terminal_id
      LEFT JOIN public.company_establishments AS e ON e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId}
            AND CASE WHEN t.establishment_id IS NULL THEN e.is_head_office ELSE e.id = t.establishment_id END
     LIMIT 1`);
  const row = (result.rows[0] ?? {}) as { sold_at?: unknown; created_at?: unknown; opened_at?: unknown; closed_at?: unknown; time_zone?: unknown; server_now?: unknown };
  const saved = instant(row.created_at);
  const recordedAt = saved ?? (pending ? pending.now ?? instant(row.server_now) : null);
  if (recordedAt === null) return null;
  return { soldOfflineAt: saved === null ? pending!.soldOfflineAt : instant(row.sold_at), recordedAt, shiftOpenedAt: instant(row.opened_at), shiftClosedAt: instant(row.closed_at),
    timeZone: typeof row.time_zone === 'string' ? row.time_zone : await readCompanyTimeZone(tx, scope) };
}

/** `pending` e `null`: como em `readMoment`. */
export async function readPosSaleDay(tx: DatabaseTransaction, scope: PosScope, saleId: string, pending?: PendingPosSale): Promise<PosSaleDay | null> {
  const moment = await readMoment(tx, scope, saleId, pending);
  return moment && posSaleDayOf(moment);
}

/** O mesmo cálculo para as listas: junta `pos_day.day` e `pos_day.proven_on` à venda do caixa `ps` (nulos sem ela). `timeZone`: o da empresa. */
export const posSaleDayJoin = (scope: PosScope, timeZone: string): SQL => sql`LEFT JOIN public.pos_cash_registers AS pr ON pr.tenant_id = ps.tenant_id AND pr.company_id = ps.company_id AND pr.id = ps.register_id
            LEFT JOIN public.pos_terminals AS pt ON pt.tenant_id = pr.tenant_id AND pt.company_id = pr.company_id AND pt.id = pr.terminal_id
            LEFT JOIN public.company_establishments AS pe ON pe.tenant_id = ps.tenant_id AND pe.company_id = ps.company_id
                 AND pe.id = COALESCE(pt.establishment_id, (SELECT h.id FROM public.company_establishments AS h WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.is_head_office))
            CROSS JOIN LATERAL (SELECT CASE WHEN ps.sold_at > pr.closed_at THEN NULL ELSE pr.closed_at END AS closed_at) AS pc
            CROSS JOIN LATERAL (SELECT (LEAST(GREATEST(COALESCE(ps.sold_at, ps.created_at), pr.opened_at), ps.created_at, pc.closed_at) AT TIME ZONE COALESCE(pe.time_zone, ${timeZone}))::date AS sold_on,
                                       (LEAST(ps.created_at, pc.closed_at) AT TIME ZONE COALESCE(pe.time_zone, ${timeZone}))::date AS proven_on) AS pd
            CROSS JOIN LATERAL (SELECT CASE WHEN pd.sold_on < GREATEST(pg_catalog.date_trunc('year', pd.proven_on::timestamp)::date,
                                            CASE WHEN pd.proven_on >= ${REFORM_CHARGE_SINCE}::date THEN ${REFORM_CHARGE_SINCE}::date END) THEN pd.proven_on ELSE pd.sold_on END AS day, pd.proven_on) AS pos_day`;
