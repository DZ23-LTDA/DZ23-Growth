import type Stripe from 'stripe';

/** Metadata da assinatura: quem parou a renovação foi o servidor (estorno total, contestação perdida ou outra assinatura da empresa cobrando). */
export const RENEWAL_STOP_KEY = 'dz23RenewalStoppedAt';
export const RENEWAL_STOP_PENDING = 'pending:';
/** Metadata da assinatura: quantas vezes o cliente mandou terminar no fim do período pela API. */
export const CUSTOMER_CANCEL_KEY = 'dz23CustomerCancelCount';
/** O pedido dura até 10 segundos; o resto é diferença de relógio entre o servidor e a Stripe. */
const RENEWAL_STOP_PENDING_SECONDS = 60;

/**
 * Parada do servidor que ficou pela metade: a marca leva o instante do pedido, e o `canceled_at` precisa ser desse instante. Se o cliente
 * retomou e depois pediu para terminar, a marca antiga continua lá, mas o `canceled_at` é de outro momento: o pedido é dele.
 */
export function isPendingServerStop(subscription: Stripe.Subscription): boolean {
  const mark = subscription.metadata?.[RENEWAL_STOP_KEY];
  return Boolean(subscription.canceled_at) && Boolean(mark?.startsWith(RENEWAL_STOP_PENDING))
    && Math.abs(subscription.canceled_at! - Number(mark!.slice(RENEWAL_STOP_PENDING.length))) <= RENEWAL_STOP_PENDING_SECONDS;
}

/** O término marcado é o do servidor, e não um pedido de quem paga. */
export const isServerStop = (subscription: Stripe.Subscription): boolean => isPendingServerStop(subscription)
  || (Boolean(subscription.canceled_at) && subscription.metadata?.[RENEWAL_STOP_KEY] === String(subscription.canceled_at));

const isEnding = (subscription: Stripe.Subscription): boolean => subscription.cancel_at_period_end || Boolean(subscription.cancel_at);

/** Quando quem paga mandou esta assinatura terminar, aqui ou no portal da Stripe (segundos). undefined: não mandou, ou retomou depois. */
export function customerCanceledAt(subscription: Stripe.Subscription): number | undefined {
  const asked = subscription.status === 'canceled' ? subscription.cancellation_details?.reason === 'cancellation_requested' : isEnding(subscription);
  return asked && subscription.canceled_at && !isServerStop(subscription) ? subscription.canceled_at : undefined;
}

/** Já tinha sido parada e está renovando: o servidor apaga a marca dele ao retomar, então quem retomou foi a pessoa, no portal. */
export const resumedByCustomer = (subscription: Stripe.Subscription): boolean =>
  !isEnding(subscription) && Boolean(subscription.metadata?.[RENEWAL_STOP_KEY] || subscription.metadata?.[CUSTOMER_CANCEL_KEY]);
