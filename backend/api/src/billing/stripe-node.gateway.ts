import Stripe from 'stripe';

import { TRIAL_DAYS } from '../../../shared/src/plan-matrix.js';
import { disputeBlocks, disputeSettled } from './payment-movements.js';
import { STRIPE_API_VERSION } from './stripe-api-version.js';
import { StripePlanChange } from './stripe-plan-change.js';
import { CUSTOMER_CANCEL_KEY, RENEWAL_STOP_KEY, RENEWAL_STOP_PENDING, isPendingServerStop, isServerStop } from './stripe-renewal-marks.js';
import { invoicePeriodEnd, invoiceSubscriptionId, paidInvoice, stripeSubscriptionSnapshot, subscriptionStatusFromStripe } from './stripe-subscription-snapshot.js';

import type {
  BillingPlan,
  CheckoutSessionInput,
  CheckoutSessionResult,
  PortalSessionInput,
  PortalSessionResult,
  PublicCheckoutSessionInput,
  PublicCheckoutSessionResult,
} from './billing.types.js';
import type { PaymentMovement } from './payment-movements.js';
import type { BillingRepository } from './repositories/index.js';
import type { BillingCheckoutGateway, CheckoutEventState, CheckoutSessionState, ConfirmedCancellation, ResolvedPaymentSubscription } from './billing.gateway.js';
import type { StripeSubscriptionSnapshot } from './stripe-subscription-snapshot.js';

export type StripeNodeBillingGatewayOptions = {
  secretKey: string;
  repository: BillingRepository;
};

const EVENT_READ_MS = 10_000;
const LOCKED_CALLS_MS = 10_000;
/**
 * Chamadas feitas com a assinatura travada (e uma conexão do banco presa): 10 segundos somados, sem repetição da biblioteca. Estourou, erro:
 * o servidor responde 503 e a Stripe reenvia o aviso. O prazo vai na própria chamada, para a trava não soltar com pedido em curso.
 */
function lockedCallOptions(): () => Stripe.RequestOptions {
  const end = Date.now() + LOCKED_CALLS_MS;
  return () => {
    const timeout = end - Date.now();
    if (timeout <= 0) throw new StripeNodeGatewayError('STRIPE_TIMEOUT', 'A Stripe demorou para responder. Tente de novo em instantes.', 503);
    return { timeout, maxNetworkRetries: 0 };
  };
}

/** undefined: a Stripe não tem mais o objeto. Os outros erros seguem. */
async function found<T>(request: Promise<T>): Promise<T | undefined> {
  try {
    return await request;
  } catch (error) {
    if ((error as { statusCode?: unknown }).statusCode === 404) return undefined;
    throw error;
  }
}

const notConfirmed = () => new StripeNodeGatewayError('STRIPE_CANCEL_NOT_CONFIRMED', 'A Stripe não confirmou o cancelamento. Tente de novo em instantes.', 503);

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
      throw new StripeNodeGatewayError('STRIPE_PRICE_NOT_CONFIGURED', 'Este plano ainda não está à venda neste ciclo de cobrança.');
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
    // Roda com a contratação da empresa travada: mesmo prazo das outras chamadas feitas assim.
    }, lockedCallOptions()());

    if (!session.url) {
      throw new StripeNodeGatewayError('STRIPE_CHECKOUT_URL_MISSING', 'A Stripe não devolveu o link de pagamento. Nada foi cobrado; tente de novo em instantes.');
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
      throw new StripeNodeGatewayError('STRIPE_PRICE_NOT_CONFIGURED', 'Este plano ainda não está à venda neste ciclo de cobrança.');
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
    // Roda com a contratação deste e-mail travada.
    }, lockedCallOptions()());

    if (!session.url) {
      throw new StripeNodeGatewayError('STRIPE_CHECKOUT_URL_MISSING', 'A Stripe não devolveu o link de pagamento. Nada foi cobrado; tente de novo em instantes.');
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

  /** Status, preço, fim do teste e período atual da assinatura, lidos na Stripe (F0-D6c). */
  async retrieveSubscriptionSnapshot(stripeSubscriptionId: string, input: { locked?: boolean } = {}): Promise<StripeSubscriptionSnapshot> {
    const subscription = input.locked
      ? await this.stripe.subscriptions.retrieve(stripeSubscriptionId, {}, lockedCallOptions()())
      : await this.stripe.subscriptions.retrieve(stripeSubscriptionId);
    return stripeSubscriptionSnapshot(subscription as unknown as Record<string, unknown>);
  }

  /** Um aviso pelo código, para processar de novo. undefined = a Stripe não o tem mais (ela guarda 30 dias). */
  async retrieveEvent(stripeEventId: string): Promise<unknown> {
    try {
      return await this.stripe.events.retrieve(stripeEventId, {}, { timeout: EVENT_READ_MS, maxNetworkRetries: 0 });
    } catch (error) {
      if ((error as { code?: unknown }).code === 'resource_missing') return undefined;
      throw new StripeNodeGatewayError('STRIPE_EVENT_READ_FAILED', 'Stripe did not answer the event read.', 503);
    }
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
      const previousPeriodEnd = paidInvoice(record)?.previousEnd;
      return { stripeSubscriptionId, invoiceId: record.id, ...(periodEnd ? { periodEnd } : {}), ...(previousPeriodEnd ? { previousPeriodEnd } : {}) };
    }
    return undefined;
  }

  /**
   * Devoluções e contestações das assinaturas dadas que ainda não estão em `known` como a Stripe mostra agora, cada uma no formato do aviso que
   * se perdeu. O que é novo aqui leva o instante em que aconteceu; o que mudou, o da leitura. As 100 cobranças mais recentes bastam para anos.
   */
  async listMissingReversals(stripeSubscriptionIds: readonly string[], known: readonly PaymentMovement[]): Promise<string[]> {
    if (!stripeSubscriptionIds[0]) return [];
    const options = lockedCallOptions();
    const { customer } = await this.stripe.subscriptions.retrieve(stripeSubscriptionIds[0], {}, options());
    const charges = await this.stripe.charges.list({ customer: typeof customer === 'string' ? customer : customer.id, limit: 100 }, options());
    const movement = (kind: PaymentMovement['kind'], reference: string) => known.find((item) => item.kind === kind && item.reference === reference);
    const now = Math.floor(Date.now() / 1000);
    const notices: string[] = [];
    for (const charge of charges.data) {
      const missing: { id: string; type: string; created: number; data: { object: object } }[] = [];
      const refund = movement('refund', charge.id);
      if (charge.amount_refunded !== (refund?.amountCents ?? 0)) {
        const refunds = refund ? undefined : await this.stripe.refunds.list({ charge: charge.id, limit: 100 }, options());
        missing.push({
          id: `evt_dz23_${charge.id}_${charge.amount_refunded}`, type: 'charge.refunded',
          created: refunds?.data.length ? Math.max(...refunds.data.map((item) => item.created)) : now, data: { object: charge },
        });
      }
      for (const dispute of charge.disputed ? (await this.stripe.disputes.list({ charge: charge.id, limit: 100 }, options())).data : []) {
        const saved = movement('dispute', dispute.id);
        const settled = disputeSettled(dispute.status);
        if (saved && saved.blocks === disputeBlocks(dispute.status) && Boolean(saved.settled) === settled) continue;
        missing.push({
          id: `evt_dz23_${dispute.id}_${dispute.status}`, type: settled ? 'charge.dispute.closed' : 'charge.dispute.updated',
          created: saved ? now : dispute.created, data: { object: dispute },
        });
      }
      if (!missing.length) continue;
      const intent = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
      const paid = await this.resolvePaymentSubscription({ chargeId: charge.id, ...(intent ? { paymentIntentId: intent } : {}) });
      if (paid && stripeSubscriptionIds.includes(paid.stripeSubscriptionId)) notices.push(...missing.map((item) => JSON.stringify(item)));
    }
    return notices;
  }

  /** O portal da Stripe deixa trocar de plano? Então a troca escaparia das regras daqui. */
  async portalAllowsPlanChange(): Promise<boolean> {
    const configurations = await this.stripe.billingPortal.configurations.list({ active: true, is_default: true, limit: 1 });
    return configurations.data.some((item) => item.features.subscription_update.enabled);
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
    if (subscription.schedule || subscription.pending_update) await new StripePlanChange(this.stripe, options).clear(stripeSubscriptionId);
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
    const resumed = isServerStop(subscription) && subscription.cancel_at_period_end && subscription.status !== 'canceled';
    if (resumed) await this.stripe.subscriptions.update(stripeSubscriptionId, { cancel_at_period_end: false, metadata: { [RENEWAL_STOP_KEY]: '' } }, options());

    return resumed;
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
    if (subscription.status === 'canceled' || subscription.status === 'incomplete_expired') return { ended: true, before: true };
    if (subscription.schedule || subscription.pending_update) await new StripePlanChange(this.stripe, options).clear(stripeSubscriptionId);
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

  async retrieveCheckoutEvent(stripeEventId: string, checkoutSessionId?: string): Promise<CheckoutEventState | undefined> {
    const options = lockedCallOptions();
    const event = await found(this.stripe.events.retrieve(stripeEventId, {}, options()));
    if (!event) return checkoutSessionId ? this.readCheckoutSession(checkoutSessionId, options, stripeEventId) : undefined;
    if (event.type !== 'checkout.session.completed') return undefined;
    const state = await this.readCheckoutSession(event.data.object.id, options, stripeEventId);
    return state && { ...state, payload: JSON.stringify(event) };
  }

  retrieveCheckoutSession(checkoutSessionId: string, stripeEventId: string): Promise<CheckoutSessionState | undefined> {
    return this.readCheckoutSession(checkoutSessionId, lockedCallOptions(), stripeEventId);
  }

  async expireCheckoutSession(checkoutSessionId: string): Promise<void> {
    await this.stripe.checkout.sessions.expire(checkoutSessionId, {}, lockedCallOptions()());
  }

  async undoCheckout({ checkoutSessionId, stripeSubscriptionId }: { checkoutSessionId: string; stripeSubscriptionId: string }): Promise<void> {
    await this.cancelSubscription(stripeSubscriptionId, { atPeriodEnd: false });
    const options = lockedCallOptions();
    const session = await found(this.stripe.checkout.sessions.retrieve(checkoutSessionId, {}, options()));
    const invoice = typeof session?.invoice === 'string' ? session.invoice : session?.invoice?.id;
    if (!invoice) return;
    for (const { paymentIntentId, charge } of await this.paidCharges(invoice, options())) {
      // Já devolvida numa tentativa anterior. Duas ao mesmo tempo: a Stripe não devolve mais do que recebeu.
      if (charge.refunded) continue;
      const refund = await this.stripe.refunds.create({ payment_intent: paymentIntentId },
        { ...options(), idempotencyKey: `dz23-sessao-substituida:${paymentIntentId}:${Math.floor(Date.now() / 60_000)}` });
      if (refund.status === 'failed' || refund.status === 'canceled') {
        throw new StripeNodeGatewayError('STRIPE_REFUND_NOT_CONFIRMED', 'A Stripe não confirmou a devolução. Tente de novo em instantes.', 503);
      }
    }
  }

  private async readCheckoutSession(checkoutSessionId: string, options: () => Stripe.RequestOptions, stripeEventId: string): Promise<CheckoutSessionState | undefined> {
    const session = await found(this.stripe.checkout.sessions.retrieve(checkoutSessionId, {}, options()));
    if (!session?.status) return undefined;
    const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
    const subscription = subscriptionId ? await this.stripe.subscriptions.retrieve(subscriptionId, {}, options()) : undefined;
    const status = subscription && subscriptionStatusFromStripe(subscription.status);
    const invoice = typeof session.invoice === 'string' ? session.invoice : session.invoice?.id;
    return {
      status: session.status,
      payload: JSON.stringify({ id: stripeEventId, type: 'checkout.session.completed', created: session.created, data: { object: session } }),
      paid: session.status === 'complete' && (session.payment_status === 'paid' || session.payment_status === 'no_payment_required'),
      refunded: invoice ? await this.invoiceRefunded(invoice, options()) : false,
      charging: Boolean(status) && status !== 'canceled' && status !== 'incomplete_expired' && !subscription!.cancel_at_period_end && !subscription!.cancel_at,
      ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
      ...(status ? { subscriptionStatus: status } : {}),
    };
  }

  /** Todas as cobranças pagas da fatura foram devolvidas por inteiro. */
  private async invoiceRefunded(invoice: string, options: Stripe.RequestOptions): Promise<boolean> {
    const charges = await this.paidCharges(invoice, options);
    return charges.length > 0 && charges.every(({ charge }) => charge.refunded);
  }

  private async paidCharges(invoice: string, options: Stripe.RequestOptions): Promise<Array<{ paymentIntentId: string; charge: Stripe.Charge }>> {
    const payments = await this.stripe.invoicePayments.list({ invoice, status: 'paid', limit: 10, expand: ['data.payment.payment_intent.latest_charge'] }, options);
    return payments.data.flatMap(({ payment: { payment_intent: intent } }) => (
      intent && typeof intent === 'object' && intent.latest_charge && typeof intent.latest_charge === 'object' ? [{ paymentIntentId: intent.id, charge: intent.latest_charge }] : []));
  }

  planChange(): StripePlanChange {
    return new StripePlanChange(this.stripe, lockedCallOptions());
  }

  async createPortalSession(input: PortalSessionInput): Promise<PortalSessionResult> {
    const customer = await this.options.repository.getCustomerByCompany(input.tenantId, input.companyId);
    if (!customer?.stripeCustomerId) {
      throw new StripeNodeGatewayError('STRIPE_CUSTOMER_NOT_CONFIGURED', 'Esta empresa ainda não tem cobrança na Stripe. O portal abre depois do primeiro pagamento.');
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
