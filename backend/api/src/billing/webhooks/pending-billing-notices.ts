import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';

export const PAYMENT_WITHOUT_SUBSCRIPTION = 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION';

export type PendingBillingNotice = { id: string; type: string; reason: string | null; receivedAt: string };

/**
 * Avisos da Stripe que ficaram sem conclusão, para a administração master (a política do banco só mostra estes, e só no escopo dela):
 * estorno ou contestação sem ligação com assinatura, por 30 dias; e o que falhou e ainda não foi concluído uma hora depois.
 * O aviso concluído num reenvio sai sozinho.
 */
export async function listPendingBillingNotices(database: DatabaseService, platformActorId: string): Promise<PendingBillingNotice[]> {
  const result = await database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
    SELECT stripe_event_id, event_type, error_code, created_at FROM public.webhook_events
    WHERE status = 'received' AND deleted_at IS NULL
      AND CASE WHEN error_code = ${PAYMENT_WITHOUT_SUBSCRIPTION} THEN created_at > now() - interval '30 days' ELSE created_at < now() - interval '1 hour' END
    ORDER BY created_at DESC, id LIMIT 20`));
  return (result.rows as Array<{ stripe_event_id: string; event_type: string; error_code: string | null; created_at: Date | string }>)
    .map((row) => ({ id: row.stripe_event_id, type: row.event_type, reason: row.error_code, receivedAt: new Date(row.created_at).toISOString() }));
}
