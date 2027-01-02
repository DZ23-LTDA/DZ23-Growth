import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';
import type { UnknownRefund } from './unapplied-payments.repository.js';

/** REQ-F3-020: estornos de cobranças que o DZ23 não conhece, para a administração master. Ficam na lista, sem prazo, até alguém encerrar com motivo. */
export type OpenUnknownRefund = UnknownRefund & { id: string; receivedAt: string };
export type UnknownRefundList = { items: OpenUnknownRefund[]; total: number };

export async function listUnknownRefunds(database: DatabaseService, platformActorId: string, limit = 20): Promise<UnknownRefundList> {
  const result = await database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
    SELECT id::text AS id, provider, provider_charge_id, event_id, refund_total_cents::text AS refund_total_cents, received_at, total
      FROM dz23_private.list_unknown_refunds(${limit}::integer)`));
  const rows = result.rows as Array<{ id: string; provider: string; provider_charge_id: string; event_id: string; refund_total_cents: string | null; received_at: Date | string;
    total: string | number }>;
  return {
    items: rows.map((row) => ({ id: row.id, provider: row.provider, providerChargeId: row.provider_charge_id, eventId: row.event_id,
      refundTotalCents: row.refund_total_cents === null ? null : Number(row.refund_total_cents), receivedAt: new Date(row.received_at).toISOString() })),
    total: Number(rows[0]?.total ?? 0),
  };
}

/** `false`: não existe ou já foi encerrado. Quem encerrou e o motivo ficam na própria linha, que não muda mais. */
export async function closeUnknownRefund(database: DatabaseService, platformActorId: string, id: string, reason: string): Promise<boolean> {
  const result = await database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
    SELECT dz23_private.close_unknown_refund(${id}::uuid, ${reason}) AS closed`));
  return (result.rows[0] as { closed?: unknown } | undefined)?.closed === true;
}
