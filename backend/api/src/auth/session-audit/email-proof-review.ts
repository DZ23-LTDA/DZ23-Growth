import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';

/** Conta da administração master que a migração 20261229000100 manteve como estava: falta alguém conferir com a pessoa. */
export const EMAIL_PROOF_REVIEW_PENDING = 'EMAIL_PROOF_REVIEW_PENDING';
/** Comprovação registrada. Com request_id é a decisão de quem opera o servidor; sem ele, a volta da migração. */
export const EMAIL_PROOF_RECORDED = 'EMAIL_PROOF_RECORDED';

/** Anotação sem decisão posterior. Só constantes no texto; o comando do servidor usa a mesma condição. */
export const UNDECIDED_REVIEW_SQL = `pending.reason_code = '${EMAIL_PROOF_REVIEW_PENDING}'
     AND NOT EXISTS (SELECT 1 FROM public.auth_session_audit_events decision
                      WHERE decision.user_id = pending.user_id AND decision.reason_code = '${EMAIL_PROOF_RECORDED}'
                        AND decision.request_id IS NOT NULL AND decision.created_at >= pending.created_at)`;

/** Só sim ou não: quem é a conta aparece apenas no comando do servidor. */
export async function hasPendingAccessReview(database: DatabaseService, platformActorId: string): Promise<boolean> {
  const result = await database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
    SELECT EXISTS (SELECT 1 FROM public.auth_session_audit_events pending WHERE ${sql.raw(UNDECIDED_REVIEW_SQL)}) AS pending
  `));
  return (result.rows as Array<{ pending: boolean }>)[0]?.pending === true;
}
