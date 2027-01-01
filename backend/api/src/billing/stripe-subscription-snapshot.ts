import type { SubscriptionStatus } from './billing.types.js';

/**
 * Leitura da assinatura e da fatura da Stripe na versão de API fixada pelo
 * cliente (STRIPE_API_VERSION = 2026-06-24.dahlia).
 *
 * Desde a 2025-03-31.basil o período de cobrança saiu da assinatura e foi para
 * cada item: `items.data[].current_period_start/end`
 * (https://docs.stripe.com/changelog/basil/2025-03-31/deprecate-subscription-current-period-start-and-end).
 * O campo antigo do topo só é lido se o item não trouxer o período (endpoint de
 * webhook numa versão anterior). Na fatura, a assinatura fica em
 * `parent.subscription_details.subscription` (o campo `subscription` do topo
 * também só vale para versão anterior).
 */
export type StripeSubscriptionSnapshot = {
  status?: SubscriptionStatus;
  trialEndsAt?: string;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd?: boolean;
  /** Preço da assinatura, só quando ela tem um item. */
  priceId?: string;
};

/** Metadata da assinatura: até quando (segundos) vale o período já pago, quando uma devolução ou contestação mudou o plano sem cobrar. */
export const PAID_TERM_KEY = 'dz23PaidUntil';

/**
 * Período já pago mantido na Stripe como `trial_end`, para nada ser cobrado antes do fim: lá a assinatura aparece como teste, mas o cliente pagou.
 * Aqui ela é uma assinatura em dia.
 */
export function isPaidTerm(object: Record<string, unknown> | undefined): boolean {
  return object?.status === 'trialing' && typeof object.trial_end === 'number' && asRecord(object.metadata)?.[PAID_TERM_KEY] === String(object.trial_end);
}

const SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set<SubscriptionStatus>([
  'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused',
]);

/**
 * Status de assinatura da Stripe. Ausente ou desconhecido (inclusive 'complete',
 * que é status de Checkout Session) devolve undefined: quem chama não muda o
 * estado. Nunca 'active' por padrão.
 */
export function subscriptionStatusFromStripe(value: unknown): SubscriptionStatus | undefined {
  return typeof value === 'string' && SUBSCRIPTION_STATUSES.has(value) ? value as SubscriptionStatus : undefined;
}

export function stripeSubscriptionSnapshot(object: Record<string, unknown> | undefined): StripeSubscriptionSnapshot {
  if (!object) return {};
  const paidTerm = isPaidTerm(object);
  const status = paidTerm ? 'active' : subscriptionStatusFromStripe(object.status);
  const trialEndsAt = paidTerm ? undefined : timestamp(object.trial_end);
  const period = itemPeriod(object.items) ?? {
    start: timestamp(object.current_period_start),
    end: timestamp(object.current_period_end),
  };
  const priceId = singlePrice(object.items);
  return {
    ...(status ? { status } : {}),
    ...(priceId ? { priceId } : {}),
    ...(trialEndsAt ? { trialEndsAt } : {}),
    ...(period.start ? { currentPeriodStart: period.start } : {}),
    ...(period.end ? { currentPeriodEnd: period.end } : {}),
    ...(typeof object.cancel_at_period_end === 'boolean' ? { cancelAtPeriodEnd: object.cancel_at_period_end } : {}),
  };
}

/** Fim do período cobrado pela fatura: o maior `lines.data[].period.end`. */
export function invoicePeriodEnd(object: Record<string, unknown> | undefined): string | undefined {
  const lines = asRecord(object?.lines)?.data;
  if (!Array.isArray(lines)) return undefined;
  let latest: number | undefined;
  for (const line of lines) {
    const end = asRecord(asRecord(line)?.period)?.end;
    if (typeof end === 'number' && Number.isFinite(end) && (latest === undefined || end > latest)) latest = end;
  }
  return latest === undefined ? undefined : new Date(latest * 1000).toISOString();
}

/**
 * Fatura paga da assinatura (centavos): o preço que ela pagou, o período, o valor desse preço e o que entrou de verdade por ele (com cupom, menos
 * que o preço). Só na diferença de uma troca: `previousEnd`, até quando ia o que já estava pago antes dela, `creditCents`, o que foi abatido, e `creditPriceId`, o preço abatido.
 */
export type PaidInvoice = {
  id: string; createdAt: string; priceId: string; start: string; end: string; priceCents: number; valueCents: number; previousEnd?: string; creditCents?: number; creditPriceId?: string;
};

/**
 * undefined: fatura que não paga plano (avulsa, ou de zero numa mudança sem cobrança). Na diferença, a linha de crédito traz o fim do período já
 * pago, e a de débito, o preço novo.
 */
export function paidInvoice(object: Record<string, unknown> | undefined): PaidInvoice | undefined {
  const data = asRecord(object?.lines)?.data;
  const reason = object?.billing_reason;
  const createdAt = timestamp(object?.created);
  if (!object || typeof object.id !== 'string' || !createdAt || !Array.isArray(data)) return undefined;
  if (reason !== 'subscription_create' && reason !== 'subscription_cycle' && reason !== 'subscription_update') return undefined;
  const lines = data.flatMap((value) => {
    const line = asRecord(value);
    const period = asRecord(line?.period);
    const priceId = objectId(asRecord(asRecord(line?.pricing)?.price_details)?.price);
    const [start, end] = [timestamp(period?.start), timestamp(period?.end)];
    return typeof line?.amount === 'number' && priceId && start && end ? [{ amount: line.amount, priceId, start, end }] : [];
  });
  const paid = lines.filter((line) => line.amount > 0).sort((left, right) => Date.parse(right.end) - Date.parse(left.end) || right.amount - left.amount)[0]
    ?? (reason === 'subscription_update' ? undefined : lines[0]);
  if (!paid) return undefined;
  const credit = reason === 'subscription_update' ? lines.find((line) => line.amount < 0) : undefined;
  const priceCents = Math.max(0, paid.amount);
  return {
    id: object.id, createdAt, priceId: paid.priceId, start: paid.start, end: paid.end, priceCents,
    valueCents: typeof object.amount_paid === 'number' ? Math.min(priceCents, Math.max(0, object.amount_paid)) : 0,
    ...(credit ? { previousEnd: credit.end, creditCents: -credit.amount, creditPriceId: credit.priceId } : {}),
  };
}

/** Id da assinatura de uma fatura: `parent.subscription_details.subscription` (basil+) ou `subscription`. */
export function invoiceSubscriptionId(object: Record<string, unknown> | undefined): string | undefined {
  const details = asRecord(asRecord(object?.parent)?.subscription_details);
  return objectId(details?.subscription) ?? objectId(object?.subscription);
}

function singlePrice(items: unknown): string | undefined {
  const data = asRecord(items)?.data;
  return Array.isArray(data) && data.length === 1 ? objectId(asRecord(data[0])?.price) : undefined;
}

/** O item que vence primeiro manda: é quando a Stripe cobra de novo. */
function itemPeriod(items: unknown): { start?: string; end?: string } | undefined {
  const data = asRecord(items)?.data;
  if (!Array.isArray(data)) return undefined;
  let chosen: { start?: number; end: number } | undefined;
  for (const item of data) {
    const record = asRecord(item);
    const end = record?.current_period_end;
    if (typeof end !== 'number' || !Number.isFinite(end)) continue;
    if (!chosen || end < chosen.end) {
      const start = record?.current_period_start;
      chosen = { end, ...(typeof start === 'number' && Number.isFinite(start) ? { start } : {}) };
    }
  }
  if (!chosen) return undefined;
  return {
    end: new Date(chosen.end * 1000).toISOString(),
    ...(chosen.start !== undefined ? { start: new Date(chosen.start * 1000).toISOString() } : {}),
  };
}

function timestamp(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value * 1000).toISOString() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function objectId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  const id = asRecord(value)?.id;
  return typeof id === 'string' && id.trim() ? id : undefined;
}
