import { INTERVAL_DURATION } from './subscriptions/plan-change.policy.js';
import { customerCanceledAt, resumedByCustomer } from './stripe-renewal-marks.js';
import { PAID_TERM_KEY, invoicePeriodEnd, isPaidTerm, paidInvoice, stripeSubscriptionSnapshot } from './stripe-subscription-snapshot.js';

import type Stripe from 'stripe';
import type { BillingInterval } from './billing.types.js';
import type { PaidInvoice, StripeSubscriptionSnapshot } from './stripe-subscription-snapshot.js';

/** O que a Stripe diz da assinatura agora, com a troca marcada para depois e a que espera pagamento. */
export type ProviderPlanState = StripeSubscriptionSnapshot & {
  stripeSubscriptionId: string;
  /** Um item só, cobrado no cartão: é o que o DZ23 cria e sabe trocar. */
  supported: boolean;
  ending: boolean;
  itemId?: string;
  scheduleId?: string;
  latestInvoiceId?: string;
  scheduled?: { priceId: string; effectiveAt: string; interval: BillingInterval };
  /** Uma devolução ou contestação mudou o plano sem cobrar: segue assim até o fim do período já pago. */
  paidTerm: boolean;
  /** Produto e moeda do preço atual: um crédito nosso na fatura precisa deles. */
  productId?: string;
  currency?: string;
  pending?: { priceId: string; expiresAt: string; payUrl?: string; amountCents: number };
  /** Cobrança da renovação que ainda não foi paga: a Stripe a prepara por cerca de uma hora e depois tenta cobrar. */
  unpaidRenewal?: { invoiceId: string; draft: boolean };
  /** Encerrada na hora, antes do fim do período, a pedido de quem paga: o que faltava foi dispensado. */
  endedByRequest: boolean;
  createdAt?: string;
  /** Quando quem paga mandou esta assinatura terminar, aqui ou no portal; a parada feita pelo servidor não conta. */
  customerCanceledAt?: string;
  /** Tinha sido parada, e a pessoa a retomou no portal. */
  resumedByCustomer: boolean;
};
/** O que ainda vale do período já pago (centavos), quando a Stripe não tem como calcular: para ela, `paidTerm` é um teste. */
export type PaidCredit = { cents: number; until: string };
/** `creditLeftCents`: o que já estava pago e passa do valor da troca; a Stripe guarda no saldo do cliente e abate das próximas faturas. */
export type ProviderPlanQuote = { amountNowCents: number; recurringCents: number; creditLeftCents: number; currency: string; nextChargeAt?: string };

/** Uma conversa com a Stripe sobre a troca de plano: todas as chamadas dividem o mesmo prazo. Cada passo devolve a assinatura relida. */
export interface ProviderPlanChange {
  state(stripeSubscriptionId: string): Promise<ProviderPlanState>;
  /** As faturas pagas da assinatura, da mais antiga para a mais nova. */
  paidInvoices(stripeSubscriptionId: string): Promise<PaidInvoice[]>;
  /** `prorationDate` (segundos): instante do rateio. Sem ele, nada é cobrado agora. */
  quote(state: ProviderPlanState, priceId: string, prorationDate?: number, credit?: PaidCredit): Promise<ProviderPlanQuote>;
  /** Com `prorationDate` cobra a diferença, e a troca só entra com a fatura paga; sem ele (teste grátis) troca sem cobrar. */
  changePrice(state: ProviderPlanState, priceId: string, prorationDate?: number, credit?: PaidCredit): Promise<ProviderPlanState>;
  /** Marca o preço para o próximo período. */
  schedule(state: ProviderPlanState, priceId: string, interval: BillingInterval): Promise<ProviderPlanState>;
  /** Tira o agendamento; o plano atual segue. */
  release(state: ProviderPlanState): Promise<ProviderPlanState>;
  /** Anula a fatura da troca que espera pagamento, o que desfaz a troca. */
  voidPending(state: ProviderPlanState): Promise<ProviderPlanState>;
  /** Desiste da cobrança da renovação que ainda não foi paga. */
  waiveRenewal(state: ProviderPlanState): Promise<ProviderPlanState>;
  /** Passa ao preço dado sem cobrar nem devolver nada, valendo até `paidUntil`. */
  moveWithoutCharge(state: ProviderPlanState, priceId: string, paidUntil: string): Promise<ProviderPlanState>;
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const secondsOf = (instant: string) => Math.floor(Date.parse(instant) / 1000);
const idOf = (value: string | { id: string } | null | undefined) => (typeof value === 'string' ? value : value?.id);

/** Faturas lidas de uma vez, das mais novas: a mensalidade em curso e as diferenças dela estão sempre entre elas. */
const INVOICES_READ = 100;

/**
 * Troca de plano na MESMA assinatura. Regras conferidas em docs.stripe.com: billing/subscriptions/pending-updates (a troca só vale com a
 * fatura paga), /prorations (mesma `proration_date` na prévia e na troca) e /subscription-schedules (troca no próximo período).
 */
export class StripePlanChange implements ProviderPlanChange {
  constructor(private readonly stripe: Stripe, private readonly options: () => Stripe.RequestOptions) {}

  async state(stripeSubscriptionId: string): Promise<ProviderPlanState> {
    return planState(await this.stripe.subscriptions.retrieve(stripeSubscriptionId, { expand: ['schedule', 'latest_invoice'] }, this.options()));
  }

  async paidInvoices(stripeSubscriptionId: string): Promise<PaidInvoice[]> {
    const list = await this.stripe.invoices.list({ subscription: stripeSubscriptionId, status: 'paid', limit: INVOICES_READ }, this.options());
    return list.data.flatMap((invoice) => paidInvoice(invoice as unknown as Record<string, unknown>) ?? []).reverse();
  }

  async quote(state: ProviderPlanState, priceId: string, prorationDate?: number, credit?: PaidCredit): Promise<ProviderPlanQuote> {
    const items = [{ ...(state.itemId ? { id: state.itemId } : {}), price: priceId }];
    // O valor de cada ciclo. No teste grátis a Stripe não aceita a assinatura nesta estimativa: vai só o preço.
    const recurring = await this.stripe.invoices.createPreview(state.status === 'trialing' || state.paidTerm
      ? { preview_mode: 'recurring', subscription_details: { items: [{ price: priceId, quantity: 1 }] } }
      : { preview_mode: 'recurring', subscription: state.stripeSubscriptionId, subscription_details: { items } }, this.options());
    const base = { recurringCents: recurring.total, currency: recurring.currency };
    if (prorationDate === undefined) {
      const nextChargeAt = state.status === 'trialing' ? state.trialEndsAt : state.currentPeriodEnd;
      return { ...base, amountNowCents: 0, creditLeftCents: 0, ...(nextChargeAt ? { nextChargeAt } : {}) };
    }
    const now = await this.stripe.invoices.createPreview(credit
      ? {
        subscription: state.stripeSubscriptionId,
        subscription_details: { items, trial_end: 'now', proration_behavior: 'none' },
        invoice_items: [{ amount: -credit.cents, currency: recurring.currency, period: { start: prorationDate, end: secondsOf(credit.until) } }],
      }
      : { subscription: state.stripeSubscriptionId, subscription_details: { items, proration_behavior: 'always_invoice', proration_date: prorationDate } }, this.options());
    const nextChargeAt = invoicePeriodEnd(now as unknown as Record<string, unknown>);
    return { ...base, amountNowCents: now.amount_due, creditLeftCents: Math.max(0, -now.total), ...(nextChargeAt ? { nextChargeAt } : {}) };
  }

  async changePrice(state: ProviderPlanState, priceId: string, prorationDate?: number, credit?: PaidCredit): Promise<ProviderPlanState> {
    const change: Stripe.SubscriptionUpdateParams = { items: [{ id: state.itemId!, price: priceId }], expand: ['schedule', 'latest_invoice'] };
    if (prorationDate === undefined) {
      const trialEnd = state.trialEndsAt ? { trial_end: secondsOf(state.trialEndsAt) } : {};
      return planState(await this.stripe.subscriptions.update(state.stripeSubscriptionId, { ...change, ...trialEnd, proration_behavior: 'none' }, this.options()));
    }
    // A última fatura entra na chave: a mesma confirmação repetida é um pedido só, e a de depois de outra cobrança é outro.
    const idempotencyKey = `dz23-plan:${state.stripeSubscriptionId}:${priceId}:${prorationDate}:${state.latestInvoiceId ?? 'none'}`;
    return planState(await this.stripe.subscriptions.update(state.stripeSubscriptionId, {
      ...change, payment_behavior: 'pending_if_incomplete',
      ...(credit ? this.newPeriod(state, prorationDate, credit) : { proration_behavior: 'always_invoice', proration_date: prorationDate }),
    }, { ...this.options(), idempotencyKey }));
  }

  /** Período novo inteiro a partir de agora, menos o que ainda valia do que já foi pago. */
  private newPeriod(state: ProviderPlanState, prorationDate: number, credit: PaidCredit): Stripe.SubscriptionUpdateParams {
    return {
      trial_end: 'now', proration_behavior: 'none',
      add_invoice_items: [{
        price_data: { currency: state.currency!, product: state.productId!, unit_amount: -credit.cents },
        period: { start: { type: 'timestamp', timestamp: prorationDate }, end: { type: 'timestamp', timestamp: secondsOf(credit.until) } },
      }],
    };
  }

  async schedule(state: ProviderPlanState, priceId: string, interval: BillingInterval): Promise<ProviderPlanState> {
    // O agendamento que já existe é aproveitado: `from_subscription` só cria um por assinatura.
    const schedule = state.scheduleId
      ? await this.stripe.subscriptionSchedules.retrieve(state.scheduleId, {}, this.options())
      : await this.stripe.subscriptionSchedules.create({ from_subscription: state.stripeSubscriptionId }, this.options());
    const current = schedule.phases.find((phase) => phase.start_date === schedule.current_phase?.start_date);
    if (!current) throw new Error('STRIPE_SCHEDULE_WITHOUT_CURRENT_PHASE');
    const terms = phaseTerms(current);
    await this.stripe.subscriptionSchedules.update(schedule.id, {
      end_behavior: 'release',
      phases: [
        { ...terms, ...(current.trial_end ? { trial_end: current.trial_end } : {}), start_date: current.start_date, end_date: current.end_date, items: current.items.map((item) => ({ price: idOf(item.price)!, quantity: item.quantity ?? 1 })) },
        { ...terms, items: [{ price: priceId, quantity: 1 }], proration_behavior: 'none', duration: INTERVAL_DURATION[interval] },
      ],
    }, this.options());
    return this.state(state.stripeSubscriptionId);
  }

  /** Com outro período, `trial_end` guarda o fim do que já está pago: a Stripe só cobra a partir dele. */
  async moveWithoutCharge(state: ProviderPlanState, priceId: string, paidUntil: string): Promise<ProviderPlanState> {
    const until = secondsOf(paidUntil);
    const samePeriod = !state.paidTerm && state.currentPeriodEnd !== undefined && secondsOf(state.currentPeriodEnd) === until;
    return planState(await this.stripe.subscriptions.update(state.stripeSubscriptionId, {
      items: [{ id: state.itemId!, price: priceId }], proration_behavior: 'none', expand: ['schedule', 'latest_invoice'],
      ...(samePeriod ? {} : { trial_end: until, metadata: { [PAID_TERM_KEY]: String(until) } }),
    }, this.options()));
  }

  async release(state: ProviderPlanState): Promise<ProviderPlanState> {
    if (!state.scheduleId) return state;
    await this.stripe.subscriptionSchedules.release(state.scheduleId, {}, this.options());
    return this.state(state.stripeSubscriptionId);
  }

  async voidPending(state: ProviderPlanState): Promise<ProviderPlanState> {
    if (!state.pending || !state.latestInvoiceId) return state;
    await this.stripe.invoices.voidInvoice(state.latestInvoiceId, {}, this.options());
    return this.state(state.stripeSubscriptionId);
  }

  /** Rascunho não pode ser anulado: fecha sem cobrar e anula. */
  async waiveRenewal(state: ProviderPlanState): Promise<ProviderPlanState> {
    if (!state.unpaidRenewal) return state;
    const { invoiceId, draft } = state.unpaidRenewal;
    if (draft) await this.stripe.invoices.finalizeInvoice(invoiceId, { auto_advance: false }, this.options());
    await this.stripe.invoices.voidInvoice(invoiceId, {}, this.options());
    return this.state(state.stripeSubscriptionId);
  }

  /**
   * A assinatura vai terminar no fim do período: com agendamento ligado a Stripe não aceita marcar o término, e a diferença em aberto ainda
   * poderia ser paga. Os dois saem; a descida marcada continua na intenção gravada aqui.
   */
  async clear(stripeSubscriptionId: string): Promise<void> {
    await this.voidPending(await this.release(await this.state(stripeSubscriptionId)));
  }
}

/** Cartão, descontos e impostos da fase atual seguem para as duas fases; sem isso a virada poderia ficar sem meio de pagamento. */
function phaseTerms(phase: Stripe.SubscriptionSchedule.Phase): Partial<Stripe.SubscriptionScheduleUpdateParams.Phase> {
  const paymentMethod = idOf(phase.default_payment_method);
  const discounts = phase.discounts.flatMap((item): Stripe.SubscriptionScheduleUpdateParams.Phase.Discount[] => {
    const [discount, promotion, coupon] = [idOf(item.discount), idOf(item.promotion_code), idOf(item.coupon)];
    if (discount) return [{ discount }];
    if (promotion) return [{ promotion_code: promotion }];
    return coupon ? [{ coupon }] : [];
  });
  return {
    ...(paymentMethod ? { default_payment_method: paymentMethod } : {}),
    ...(phase.collection_method ? { collection_method: phase.collection_method } : {}),
    ...(phase.default_tax_rates?.length ? { default_tax_rates: phase.default_tax_rates.map((rate) => rate.id) } : {}),
    ...(discounts.length > 0 ? { discounts } : {}),
  };
}

/** O ciclo pela duração da fase: o agendamento guarda as datas, não a duração pedida. */
function phaseInterval(phase: Pick<Stripe.SubscriptionSchedule.Phase, 'start_date' | 'end_date'>): BillingInterval {
  const days = (phase.end_date - phase.start_date) / 86_400;
  if (days > 300) return 'yearly';
  return days > 100 ? 'sixMonth' : 'monthly';
}

function planState(subscription: Stripe.Subscription): ProviderPlanState {
  const [item, ...others] = subscription.items.data;
  const schedule = typeof subscription.schedule === 'object' ? subscription.schedule : null;
  const invoice = typeof subscription.latest_invoice === 'object' ? subscription.latest_invoice : null;
  const next = schedule?.phases.find((phase) => phase.start_date >= (schedule.current_phase?.end_date ?? Infinity));
  const nextPrice = next && idOf(next.items[0]?.price);
  const pendingPrice = idOf(subscription.pending_update?.subscription_items?.[0]?.price);
  const scheduleId = idOf(subscription.schedule);
  const latestInvoiceId = idOf(subscription.latest_invoice);
  const productId = idOf(item?.price.product);
  const canceledAt = customerCanceledAt(subscription);
  const renewal = invoice?.billing_reason === 'subscription_cycle' && (invoice.status === 'draft' || invoice.status === 'open') ? invoice : undefined;
  return {
    ...stripeSubscriptionSnapshot(subscription as unknown as Record<string, unknown>),
    stripeSubscriptionId: subscription.id,
    supported: Boolean(item) && others.length === 0 && (item?.quantity ?? 1) === 1 && subscription.collection_method === 'charge_automatically',
    ending: subscription.cancel_at_period_end || Boolean(subscription.cancel_at),
    paidTerm: isPaidTerm(subscription as unknown as Record<string, unknown>),
    endedByRequest: subscription.status === 'canceled' && subscription.cancellation_details?.reason === 'cancellation_requested'
      && Boolean(subscription.ended_at && item && subscription.ended_at < item.current_period_end),
    ...(subscription.created ? { createdAt: iso(subscription.created) } : {}),
    ...(canceledAt ? { customerCanceledAt: iso(canceledAt) } : {}),
    resumedByCustomer: resumedByCustomer(subscription),
    ...(renewal ? { unpaidRenewal: { invoiceId: renewal.id!, draft: renewal.status === 'draft' } } : {}),
    ...(productId ? { productId } : {}),
    ...(subscription.currency ? { currency: subscription.currency } : {}),
    ...(item ? { itemId: item.id } : {}),
    ...(scheduleId ? { scheduleId } : {}),
    ...(latestInvoiceId ? { latestInvoiceId } : {}),
    ...(next && nextPrice ? { scheduled: { priceId: nextPrice, effectiveAt: iso(next.start_date), interval: phaseInterval(next) } } : {}),
    ...(pendingPrice && subscription.pending_update ? { pending: {
      priceId: pendingPrice, expiresAt: iso(subscription.pending_update.expires_at), amountCents: invoice?.amount_due ?? 0,
      ...(invoice?.hosted_invoice_url ? { payUrl: invoice.hosted_invoice_url } : {}),
    } } : {}),
  };
}