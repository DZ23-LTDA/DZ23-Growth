import Stripe from 'stripe';

import { TRIAL_DAYS } from '../../../shared/src/plan-matrix.js';
import { invoicePeriodEnd, invoiceSubscriptionId, stripeSubscriptionSnapshot } from './stripe-subscription-snapshot.js';

import type {
  BillingPlan,
  CheckoutSessionInput,
  CheckoutSessionResult,
  PortalSessionInput,
  PortalSessionResult,
  PublicCheckoutSessionInput,
  PublicCheckoutSessionResult,
} from './billing.types.js';
import type { BillingRepository } from './repositories/index.js';
import type { BillingCheckoutGateway, ConfirmedCancellation, ResolvedPaymentSubscription } from './billing.gateway.js';
import type { StripeSubscriptionSnapshot } from './stripe-subscription-snapshot.js';

/**
 * Versão da API Stripe fixada no cliente (F0-D6c): a mesma do SDK instalado
 * (stripe@22). O formato lido (período nos itens da assinatura, assinatura da
 * fatura em parent.subscription_details) é o desta versão; trocar o SDK exige
 * conferir o changelog e o teste billing-d6c-trial-invoice.
 */
export const STRIPE_API_VERSION = '2026-06-24.dahlia' as const;

export type StripeNodeBillingGatewayOptions = {
  secretKey: string;
  repository: BillingRepository;
};

/** Metadata da assinatura: quem parou a renovação foi o servidor (estorno total ou contestação perdida). */
const RENEWAL_STOP_KEY = 'dz23RenewalStoppedAt';
const RENEWAL_STOP_PENDING = 'pending:';
/** Metadata da assinatura: quantas vezes o cliente mandou terminar no fim do período pela API. */
const CUSTOMER_CANCEL_KEY = 'dz23CustomerCancelCount';
/** O pedido dura até 10 segundos; o resto é diferença de relógio entre o servidor e a Stripe. */
const RENEWAL_STOP_PENDING_SECONDS = 60;

/**
 * Parada do servidor que ficou pela metade: a marca leva o instante do pedido, e o `canceled_at` precisa ser desse instante. Se o cliente
 * retomou e depois pediu para terminar, a marca antiga continua lá, mas o `canceled_at` é de outro momento: o pedido é dele.
 */
function isPendingServerStop(subscription: Stripe.Subscription): boolean {
  const mark = subscription.metadata?.[RENEWAL_STOP_KEY];
  return Boolean(subscription.canceled_at) && Boolean(mark?.startsWith(RENEWAL_STOP_PENDING))
    && Math.abs(subscription.canceled_at! - Number(mark!.slice(RENEWAL_STOP_PENDING.length))) <= RENEWAL_STOP_PENDING_SECONDS;
}

const LOCKED_CALLS_MS = 10_000;
/**
 * Chamadas feitas com a assinatura travada (e uma conexão do banco presa): 10 segundos somados, sem repetição da biblioteca. Estourou, erro:
 * o servidor responde 503 e a Stripe reenvia o aviso. O prazo vai na própria chamada, para a trava não soltar com pedido em curso.
 */
function lockedCallOptions(): () => Stripe.RequestOptions {
  const end = Date.now() + LOCKED_CALLS_MS;
  return () => {
    const timeout = end - Date.now();
    if (timeout <= 0) throw new StripeNodeGatewayError('STRIPE_TIMEOUT', 'Stripe took too long to answer.', 503);
    return { timeout, maxNetworkRetries: 0 };
  };
}

const notConfirmed = () => new StripeNodeGatewayError('STRIPE_CANCEL_NOT_CONFIRMED', 'Stripe did not confirm the cancellation.', 503);

export class StripeNodeBillingGateway implements BillingCheckoutGateway {
  private readonly stripe: Stripe;

  constructor(private readonly options: StripeNodeBillingGatewayOptions) {
    this.stripe = new Stripe(options.secretKey, {
      apiVersion: STRIPE_API_VERSION,
      typescript: true,
    });
  }

  async createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    const plan = await this.options.repository.getPlanByCode(input.planCode);
    const price = resolveStripePriceId(plan, input.interval);

    if (!price) {
      throw new StripeNodeGatewayError('STRIPE_PRICE_NOT_CONFIGURED', 'Stripe price is not configured.');
    }

    const customer = await this.options.repository.getCustomerByCompany(input.tenantId, input.companyId);
    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      ...(customer?.stripeCustomerId ? { customer: customer.stripeCustomerId } : {}),
      line_items: [{ price, quantity: 1 }],
      metadata: {
        tenantId: input.tenantId,
        companyId: input.companyId,
        planCode: input.planCode,
        interval: input.interval,
      },
      // Quem já é cliente não ganha outro teste grátis: o teste de 14 dias
      // (D19) vale para a conta nova, criada pelo checkout público.
      subscription_data: {
        metadata: {
          tenantId: input.tenantId,
          companyId: input.companyId,
          planCode: input.planCode,
          interval: input.interval,
        },
      },
    });

    if (!session.url) {
      throw new StripeNodeGatewayError('STRIPE_CHECKOUT_URL_MISSING', 'Stripe checkout URL is missing.');
    }

    return {
      checkoutSessionId: session.id,
      url: session.url,
      provider: 'stripe',
    };
  }

  async createPublicCheckoutSession(input: PublicCheckoutSessionInput): Promise<PublicCheckoutSessionResult> {
    const plan = await this.options.repository.getPlanByCode(input.planCode);
    const price = resolveStripePriceId(plan, input.interval);

    if (!price) {
      throw new StripeNodeGatewayError('STRIPE_PRICE_NOT_CONFIGURED', 'Stripe price is not configured.');
    }

    const metadata = {
      checkoutType: 'tenant_provisioning',
      ownerEmail: input.ownerEmail,
      ownerName: input.ownerName,
      companyName: input.companyName,
      tenantSlug: input.tenantSlug,
      companySlug: input.companySlug,
      planCode: input.planCode,
      interval: input.interval,
      termsAcceptedAt: input.termsAcceptedAt,
      termsVersion: input.termsVersion,
      privacyAcceptedAt: input.privacyAcceptedAt,
      privacyVersion: input.privacyVersion,
      ...(input.consentReceivedAt ? { consentReceivedAt: input.consentReceivedAt } : {}),
      ...(input.phone ? { phone: input.phone } : {}),
      // Só a reserva feita no servidor dá teste; sem ela, a sessão é paga desde o primeiro dia.
      ...(input.trialClaimId ? { trialClaimId: input.trialClaimId } : { trial: 'none' }),
    };

    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      customer_email: input.ownerEmail,
      client_reference_id: input.ownerEmail,
      line_items: [{ price, quantity: 1 }],
      metadata,
      // D19: 14 dias grátis em qualquer plano, sem exigir cartão. Sem cartão até
      // o fim do teste, o Stripe cancela a assinatura e o webhook encerra a licença.
      // https://docs.stripe.com/payments/checkout/free-trials#free-trials-without-collecting-a-payment-method
      payment_method_collection: input.trialClaimId ? 'if_required' : 'always',
      subscription_data: {
        ...(input.trialClaimId
          ? { trial_period_days: TRIAL_DAYS, trial_settings: { end_behavior: { missing_payment_method: 'cancel' as const } } }
          : {}),
        metadata,
      },
    });

    if (!session.url) {
      throw new StripeNodeGatewayError('STRIPE_CHECKOUT_URL_MISSING', 'Stripe checkout URL is missing.');
    }

    return {
      checkoutSessionId: session.id,
      url: session.url,
      provider: 'stripe',
    };
  }

  /**
   * D6b: grava tenant e empresa no metadata da assinatura criada pelo checkout
   * público (que nasce antes do tenant). Idempotente: mesma chave, mesmo valor.
   */
  async tagSubscriptionScope(input: { stripeSubscriptionId: string; tenantId: string; companyId: string }): Promise<void> {
    await this.stripe.subscriptions.update(
      input.stripeSubscriptionId,
      { metadata: { tenantId: input.tenantId, companyId: input.companyId } },
      { idempotencyKey: `dz23-subscription-scope:${input.stripeSubscriptionId}:${input.tenantId}:${input.companyId}` },
    );
  }

  /** Status, fim do teste e período atual da assinatura, lidos na Stripe (F0-D6c). */
  async retrieveSubscriptionSnapshot(stripeSubscriptionId: string): Promise<StripeSubscriptionSnapshot> {
    const subscription = await this.stripe.subscriptions.retrieve(stripeSubscriptionId);
    return stripeSubscriptionSnapshot(subscription as unknown as Record<string, unknown>);
  }

  /**
   * Na versão dahlia a cobrança não traz mais a fatura; o caminho é pagamento → InvoicePayment → fatura →
   * assinatura. Contestação e estorno chegam com o payment_intent; sem ele, a cobrança é lida para achá-lo.
   */
  async resolvePaymentSubscription(payment: { paymentIntentId?: string; chargeId?: string }): Promise<ResolvedPaymentSubscription | undefined> {
    let intent = payment.paymentIntentId;
    if (!intent && payment.chargeId) {
      const charge = await this.stripe.charges.retrieve(payment.chargeId);
      intent = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    }
    if (!intent) return undefined;
    const list = await this.stripe.invoicePayments.list({
      payment: { type: 'payment_intent', payment_intent: intent }, limit: 10, expand: ['data.invoice'],
    });
    for (const item of list.data) {
      const invoice = typeof item.invoice === 'string' ? await this.stripe.invoices.retrieve(item.invoice) : item.invoice;
      const record = invoice as unknown as Record<string, unknown>;
      const stripeSubscriptionId = invoiceSubscriptionId(record);
      if (!stripeSubscriptionId || typeof record.id !== 'string') continue;
      const periodEnd = invoicePeriodEnd(record);
      return { stripeSubscriptionId, invoiceId: record.id, ...(periodEnd ? { periodEnd } : {}) };
    }
    return undefined;
  }

  /**
   * Para a renovação sem cancelar na hora: o cancelamento imediato não tem volta na Stripe. Fica escrito na assinatura que foi o
   * servidor, com o `canceled_at` DESTA parada: se a pessoa retomar e depois pedir o cancelamento, o instante é outro e a marca
   * dela não se confunde com a nossa. Assinatura que ela já tinha mandado terminar não é tocada.
   */
  async stopSubscriptionRenewal(stripeSubscriptionId: string): Promise<void> {
    const options = lockedCallOptions();
    let subscription = await this.stripe.subscriptions.retrieve(stripeSubscriptionId, {}, options());
    if (subscription.status === 'canceled' || subscription.status === 'incomplete_expired') return;
    // A Stripe respondeu nesta mesma chamada: o `canceled_at` é o da nossa parada, sem comparar relógios.
    const answered = !subscription.cancel_at_period_end && !subscription.cancel_at;
    if (answered) {
      subscription = await this.stripe.subscriptions.update(stripeSubscriptionId, {
        cancel_at_period_end: true, metadata: { [RENEWAL_STOP_KEY]: `${RENEWAL_STOP_PENDING}${Math.floor(Date.now() / 1000)}` },
      }, options());
    }
    // Pendente e do mesmo instante: repetição de uma parada que caiu entre as duas gravações.
    if (answered || isPendingServerStop(subscription)) {
      await this.stripe.subscriptions.update(stripeSubscriptionId, { metadata: { [RENEWAL_STOP_KEY]: String(subscription.canceled_at) } }, options());
    }
  }

  async resumeSubscriptionRenewal(stripeSubscriptionId: string): Promise<boolean> {
    const options = lockedCallOptions();
    const subscription = await this.stripe.subscriptions.retrieve(stripeSubscriptionId, {}, options());
    const ours = isPendingServerStop(subscription)
      || (Boolean(subscription.canceled_at) && subscription.metadata?.[RENEWAL_STOP_KEY] === String(subscription.canceled_at));
    if (!ours || !subscription.cancel_at_period_end || subscription.status === 'canceled') return false;
    await this.stripe.subscriptions.update(stripeSubscriptionId, { cancel_at_period_end: false, metadata: { [RENEWAL_STOP_KEY]: '' } }, options());
    return true;
  }

  /**
   * Cancelamento pedido pelo cliente. No fim do período, apaga a marca do servidor: `resumeSubscriptionRenewal` só desfaz o que tem essa
   * marca, então pagamento nenhum desfaz este pedido, nem quando a renovação já estava parada pelo servidor.
   * A chave de idempotência leva o número do pedido (cancelar, retomar no portal e cancelar de novo é outro pedido) e o minuto (a Stripe
   * guarda também as respostas de erro por 24 horas, e uma falha dela não pode impedir o cancelamento pelo resto do dia).
   */
  async cancelSubscription(stripeSubscriptionId: string, input: { atPeriodEnd: boolean }): Promise<ConfirmedCancellation> {
    const options = lockedCallOptions();
    const write = (request: string): Stripe.RequestOptions => ({
      ...options(), idempotencyKey: `dz23-cancel:${stripeSubscriptionId}:${request}:${Math.floor(Date.now() / 60_000)}`,
    });
    let subscription = await this.stripe.subscriptions.retrieve(stripeSubscriptionId, {}, options());
    if (subscription.status === 'canceled' || subscription.status === 'incomplete_expired') return { ended: true };
    // 'incomplete': a primeira cobrança não foi paga, não há período a esperar.
    if (!input.atPeriodEnd || subscription.status === 'incomplete') {
      subscription = await this.stripe.subscriptions.cancel(stripeSubscriptionId, {}, write('now'));
      if (subscription.status !== 'canceled') throw notConfirmed();
      return { ended: true };
    }
    if (!subscription.cancel_at_period_end || subscription.metadata?.[RENEWAL_STOP_KEY]) {
      const count = (Number(subscription.metadata?.[CUSTOMER_CANCEL_KEY]) || 0) + 1;
      subscription = await this.stripe.subscriptions.update(stripeSubscriptionId, {
        cancel_at_period_end: true, metadata: { [RENEWAL_STOP_KEY]: '', [CUSTOMER_CANCEL_KEY]: String(count) },
      }, write(`period-end-${count}`));
      if (!subscription.cancel_at_period_end) throw notConfirmed();
    }
    const endsAt = stripeSubscriptionSnapshot(subscription as unknown as Record<string, unknown>).currentPeriodEnd;
    return { ended: false, ...(endsAt ? { endsAt } : {}) };
  }

  async createPortalSession(input: PortalSessionInput): Promise<PortalSessionResult> {
    const customer = await this.options.repository.getCustomerByCompany(input.tenantId, input.companyId);
    if (!customer?.stripeCustomerId) {
      throw new StripeNodeGatewayError('STRIPE_CUSTOMER_NOT_CONFIGURED', 'Stripe customer is not configured.');
    }

    const session = await this.stripe.billingPortal.sessions.create({
      customer: customer.stripeCustomerId,
      return_url: input.returnUrl,
    });

    return {
      portalSessionId: session.id,
      url: session.url,
    };
  }
}

/**
 * O price ID do Stripe para o plano e o ciclo pedidos, lido de
 * STRIPE_PRICE_<PLANO>_<MONTHLY|SIX_MONTH|YEARLY>. Sem o price do ciclo pedido
 * devolve `undefined` — nunca o de outro ciclo (A02).
 */
export function resolveStripePriceId(
  plan: Pick<BillingPlan, 'stripeMonthlyPriceId' | 'stripeSixMonthPriceId' | 'stripeYearlyPriceId'> | undefined,
  interval: CheckoutSessionInput['interval'],
): string | undefined {
  if (!plan) return undefined;
  if (interval === 'monthly') return plan.stripeMonthlyPriceId;
  if (interval === 'sixMonth') return plan.stripeSixMonthPriceId;
  if (interval === 'yearly') return plan.stripeYearlyPriceId;
  return undefined;
}

export class StripeNodeGatewayError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'StripeNodeGatewayError';
  }
}
