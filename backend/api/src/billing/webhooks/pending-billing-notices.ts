import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';

export const PAYMENT_WITHOUT_SUBSCRIPTION = 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION';
/** Pagamento de uma sessão já substituída: a assinatura foi cancelada e o dinheiro devolvido. */
export const CHECKOUT_NOT_CURRENT = 'BILLING_CHECKOUT_NOT_CURRENT';

export type PendingBillingNotice = { id: string; type: string; reason: string | null; receivedAt: string };
/** Checkout pago cujo acesso não saiu. `id`: o aviso, que libera de novo ou encerra. */
export type UnreleasedPayment = { id: string; reason: string | null; receivedAt: string };
export type UnreleasedPaymentsPage = { items: UnreleasedPayment[]; total: number; page: number; pageSize: number };
export type PaidTimeLeft = { companyId: string; companyName: string | null; stripeSubscriptionId: string | null; status: string; paidUntil: string };
/** Empresas sem conferência de pagamento terminada dentro do prazo, e desde quando está a mais antiga. */
export type PaymentCheckDelay = { companies: number; since: string | null };
export type DuplicateSubscriptions = { companyId: string; companyName: string | null; stripeSubscriptionIds: string[] };

/**
 * Avisos da Stripe que ficaram sem conclusão, para a administração master (as políticas do banco só mostram estes, e só no escopo dela):
 * estorno ou contestação sem ligação com assinatura, por 30 dias, e o que ainda não foi concluído uma hora depois. O aviso concluído num
 * reenvio sai sozinho. O checkout pago sem acesso tem lista própria (abaixo).
 */
export async function listPendingBillingNotices(database: DatabaseService, platformActorId: string): Promise<PendingBillingNotice[]> {
  const result = await database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
    SELECT stripe_event_id, event_type, error_code, created_at
    FROM public.webhook_events
    WHERE deleted_at IS NULL AND status = 'received' AND event_type <> 'checkout.session.completed' AND CASE
      WHEN error_code = ${PAYMENT_WITHOUT_SUBSCRIPTION} THEN created_at > now() - interval '30 days'
      ELSE created_at < now() - interval '1 hour' END
    ORDER BY created_at DESC, id LIMIT 20`));
  return (result.rows as Array<{ stripe_event_id: string; event_type: string; error_code: string | null; created_at: Date | string }>)
    .map((row) => ({ id: row.stripe_event_id, type: row.event_type, reason: row.error_code, receivedAt: new Date(row.created_at).toISOString() }));
}

/** Pagamentos sem acesso, do mais antigo ao mais novo. Ficam na lista, sem prazo, até liberar ou encerrar com motivo. */
export async function listUnreleasedPayments(
  database: DatabaseService,
  platformActorId: string,
  { page, pageSize }: { page: number; pageSize: number },
): Promise<UnreleasedPaymentsPage> {
  const result = await database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
    SELECT stripe_event_id, error_code, created_at, total
    FROM public.billing_unreleased_payments(${pageSize}::integer, ${(page - 1) * pageSize}::integer)`));
  const rows = result.rows as Array<{ stripe_event_id: string | null; error_code: string | null; created_at: Date | string | null; total: string | number }>;
  return {
    items: rows.flatMap((row) => (row.stripe_event_id && row.created_at
      ? [{ id: row.stripe_event_id, reason: row.error_code, receivedAt: new Date(row.created_at).toISOString() }]
      : [])),
    total: Number(rows[0]?.total ?? 0), page, pageSize,
  };
}
/** Empresas com mais de uma assinatura cobrando na Stripe (até 20). Só mostra; quem cancela é uma pessoa. */
export async function listDuplicateSubscriptions(database: DatabaseService, platformActorId: string): Promise<DuplicateSubscriptions[]> {
  const result = await database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
    SELECT company_id, company_name, stripe_subscription_ids FROM public.billing_duplicate_subscriptions()`));
  return (result.rows as Array<{ company_id: string; company_name: string | null; stripe_subscription_ids: string[] }>)
    .map((row) => ({ companyId: row.company_id, companyName: row.company_name, stripeSubscriptionIds: row.stripe_subscription_ids }));
}

/** A conferência é diária; depois deste prazo ela está parada, porque a rotina não roda ou porque a Stripe não responde. */
export const PAYMENT_CHECK_DELAY_DAYS = 2;

export async function readPaymentCheckDelay(database: DatabaseService, platformActorId: string): Promise<PaymentCheckDelay> {
  const result = await database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
    SELECT companies, since FROM public.billing_payment_check_delay(${PAYMENT_CHECK_DELAY_DAYS}::integer)`));
  const [row] = result.rows as Array<{ companies: number; since: Date | string | null }>;
  return { companies: Number(row?.companies ?? 0), since: row?.since ? new Date(row.since).toISOString() : null };
}

/** Empresas com tempo pago cuja assinatura não está em dia na Stripe (até 20): o DZ23 mantém o acesso, e uma pessoa acompanha. */
export async function listPaidTimeLeft(database: DatabaseService, platformActorId: string): Promise<PaidTimeLeft[]> {
  const result = await database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
    SELECT company_id, company_name, stripe_subscription_id, status, paid_until FROM public.billing_paid_time_left()`));
  return (result.rows as Array<{ company_id: string; company_name: string | null; stripe_subscription_id: string | null; status: string; paid_until: Date | string }>)
    .map((row) => ({
      companyId: row.company_id, companyName: row.company_name, stripeSubscriptionId: row.stripe_subscription_id, status: row.status, paidUntil: new Date(row.paid_until).toISOString(),
    }));
}
