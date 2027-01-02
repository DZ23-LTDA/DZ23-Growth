import { TERMINAL_SUBSCRIPTION_STATUSES } from '../subscription-marker.js';
import { dayInBrazil } from './subscription.service.js';
import { INTERVAL_DURATION, PLAN_CHANGE_RULES, planChangeTiming, planOfPrice, priceOfPlan } from './plan-change.policy.js';
import { formatBRL } from '../../../../shared/src/money.js';
import { PLAN_CODES, PLAN_PRICES_CENTS } from '../../../../shared/src/plan-matrix.js';
import { hasPaidTime, subscriptionGrantsAccess } from '../licenses/subscription-selection.js';
import { PLAN_DIFFERENCE, paymentLostForGood } from '../payment-movements.js';
import { confirmedIntent, hasOpenDispute, hasReversal, intentUnsettled, nextPlanStep, paidValueAfter, planEntitlement } from './plan-entitlement.js';

import type { BillingCheckoutGateway } from '../billing.gateway.js';
import type { BillingPlan, BillingSubscription } from '../billing.types.js';
import type { PaymentMovement } from '../payment-movements.js';
import type { BillingRepository } from '../repositories/index.js';
import type { PaidCredit, ProviderPlanChange, ProviderPlanQuote, ProviderPlanState } from '../stripe-plan-change.js';
import type { PlanChangeTiming, PlanChoice } from './plan-change.policy.js';
import type { PaidRight, PlanIntent, PlanStep } from './plan-entitlement.js';

type Scope = { tenantId: string; companyId: string };
type Audit = { requestId?: string; actorId?: string; actorRole?: string };

const REFUSALS = {
  BILLING_PLAN_CHANGE_NO_SUBSCRIPTION: 'Esta empresa ainda não tem assinatura paga. Contrate um plano para começar.',
  BILLING_PLAN_CHANGE_PAID_TIME_LEFT: 'Sua assinatura terminou e não cobra mais. O que você já pagou continua valendo; quando acabar, contrate um plano de novo.',
  BILLING_PLAN_CHANGE_DISPUTE_OPEN: 'Um pagamento seu está em contestação no banco. Até ela terminar, só o plano mensal pode ser contratado, para você não pagar duas vezes pelo mesmo tempo. Escolha um plano mensal, ou peça ao banco para encerrar a contestação.',
  BILLING_PLAN_CHANGE_PAYMENT_REVERSED: 'O dinheiro do último pagamento voltou para você, por isso o acesso parou. Para voltar a usar, contrate um plano de novo. Se você não pediu isso, fale com o suporte.',
  BILLING_PLAN_CHANGE_PAYMENT_PENDING: 'Há um pagamento em aberto. Regularize o pagamento antes de trocar de plano.',
  BILLING_PLAN_CHANGE_ENDING: 'Esta assinatura está marcada para terminar. Retome a assinatura no portal de pagamento antes de trocar de plano.',
  BILLING_PLAN_CHANGE_AFTER_REFUND: 'A diferença da última troca foi devolvida ou está em contestação, e o plano anterior vale até o fim do período já pago. Depois dele, a troca volta a ficar disponível.',
  BILLING_PLAN_CHANGE_SCHEDULED_SOON: 'Há uma troca marcada para as próximas horas. Desista dela antes de escolher outro plano.',
  BILLING_PLAN_CHANGE_UNSUPPORTED: 'Esta assinatura tem condições próprias. Fale com o suporte para trocar de plano.',
  BILLING_PLAN_CHANGE_SAME_PLAN: 'Este já é o seu plano.',
  BILLING_PLAN_CHANGE_QUOTE_EXPIRED: 'O valor mostrado perdeu a validade. Veja o valor de novo antes de confirmar.',
  BILLING_PLAN_CHANGE_QUOTE_CHANGED: 'O valor mudou desde que foi mostrado. Veja o valor de novo antes de confirmar.',
} as const;
type Refusal = keyof typeof REFUSALS;
const NOTICES = {
  disputeInUse: 'Um pagamento seu está em contestação no banco. Até ela terminar, só dá para trocar por um plano mensal. Se foi engano, peça ao banco para encerrar a contestação: confirmado o pagamento, o que ele pagou volta a valer, e cada mês que você pagar até lá entra na conta.',
  stoppingOther: 'Estamos parando a renovação da sua outra assinatura, para só uma cobrar. Está em andamento; se demorar, use Conferir pagamento.',
} as const;

export class PlanChangeError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 409, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'PlanChangeError';
  }
}
const refuse = (code: Refusal) => new PlanChangeError(code, REFUSALS[code]);

export type PlanChangeStatus = {
  changeable: boolean;
  /** Por que não dá para trocar agora (código e texto para a tela). */
  reason: Refusal | null;
  message: string | null;
  current: PlanChoice | null;
  /** `waitsDispute`: espera a contestação terminar; enquanto isso, a renovação segue no plano atual. */
  scheduled: (PlanChoice & { effectiveAt: string; waitsDispute: boolean }) | null;
  pending: (PlanChoice & { amountCents: number; expiresAt: string; payUrl: string | null }) | null;
  /** Quando a assinatura termina, ou até quando vale o tempo pago da que já terminou; null: ela renova. */
  endsAt: string | null;
  /** Plano semestral ou anual que renova: quando e por quanto (preço de tabela). `subscriptionId` é a que se cancela para não renovar. Fica até a data. */
  renewal: (PlanChoice & { subscriptionId: string; at: string; amountCents: number }) | null;
  /** O que dá para contratar agora numa assinatura nova: qualquer plano, só o mensal (contestação em aberto) ou nada (a troca é na atual). */
  subscribe: 'any' | 'monthly' | null;
  /** O que a pessoa precisa saber agora, pronto para mostrar: término marcado, contestação em aberto, pagamento devolvido. */
  notices: string[];
};
export type PlanChangeQuote = PlanChoice & Omit<ProviderPlanQuote, 'nextChargeAt'> & {
  timing: PlanChangeTiming;
  /** Quando o plano novo passa a valer; null = assim que o pagamento for confirmado. */
  effectiveAt: string | null;
  nextChargeAt: string | null;
  /** Instante do cálculo da diferença, para confirmar pelo mesmo valor; null quando nada é cobrado agora. */
  prorationDate: number | null;
  replacesScheduled: boolean;
};
export type PlanChangeResult = PlanChoice & (
  | { outcome: 'applied' }
  | { outcome: 'scheduled'; effectiveAt: string }
  | { outcome: 'payment_required'; payUrl: string | null; amountCents: number; expiresAt: string });

const DAY_MS = 86_400_000;
type Known = BillingSubscription & { stripeSubscriptionId: string };
type Target = PlanChoice & { plan: BillingPlan; priceId: string };
/**
 * De quais assinaturas são os pagamentos que contam (a lida vem primeiro), quais das outras estão vivas na Stripe (a mais nova antes), os
 * pagamentos e, com devolução ou contestação, como cada uma das outras está na Stripe.
 */
type Facts = { sources: string[]; live: string[]; movements: PaymentMovement[]; others: ProviderPlanState[] };
/**
 * A assinatura como ficou e se algo mudou aqui. Só quando houve devolução ou contestação: `company`, o que está pago na empresa, e `right`, o mesmo
 * na assinatura que o carrega.
 */
type Recalculated = Facts & { state: ProviderPlanState; company?: PaidRight; right?: PaidRight; changed: boolean };

/** Passos por recálculo: tirar o agendamento, anular a troca em aberto, desistir da renovação não paga, mudar o plano e marcar a descida. */
const STEPS_LIMIT = 5;

/**
 * Troca de plano e de ciclo (R-SEG-21): sempre na MESMA assinatura da Stripe. As regras estão em plan-change.policy.ts. O plano daqui só muda
 * quando a Stripe diz que o preço da assinatura é o novo; sem resposta dela, 503 e nada muda. Repetir o pedido é seguro.
 *
 * O plano é sempre o resultado de `recalculate` (R-SEG-22): lê os fatos, faz na Stripe o que falta e grava o que ela confirmou. Avisos,
 * botões, devoluções e a rotina só pedem isso. A intenção da pessoa é gravada antes de falar com a Stripe; caindo no meio, o próximo termina.
 */
export class PlanChangeService {
  constructor(
    private readonly repository: BillingRepository,
    private readonly gateway?: Pick<BillingCheckoutGateway, 'planChange' | 'cancelSubscription' | 'stopSubscriptionRenewal' | 'resumeSubscriptionRenewal'>,
  ) {}

  async status(scope: Scope): Promise<PlanChangeStatus> {
    const subscription = await this.repository.getActiveSubscription(scope);
    if (!isKnown(subscription)) return this.describeEnded(subscription);
    const read = await this.ask(async (provider): Promise<Recalculated> => {
      const state = await provider.state(subscription.stripeSubscriptionId);
      const intent = await this.repository.getPlanIntent(subscription.stripeSubscriptionId);
      const facts = await this.facts(provider, subscription.stripeSubscriptionId);
      // Algo ficou pela metade: termina antes de mostrar.
      if ((intent && !state.pending && (intent.open || nextPlanStep(state, intent, undefined, new Date(), await this.suspended(facts)))) || state.paidTerm) {
        return this.locked(scope, subscription.stripeSubscriptionId, () => this.recalculate(provider, subscription.stripeSubscriptionId));
      }
      return { ...facts, state, changed: false };
    });
    return this.describe(await this.requireKnown(scope), read);
  }

  async preview(input: Scope & PlanChoice): Promise<PlanChangeQuote> {
    const subscription = await this.requireKnown(input);
    const target = await this.target(input);
    return this.ask(async (provider) => {
      const state = await provider.state(subscription.stripeSubscriptionId);
      const facts = await this.facts(provider, subscription.stripeSubscriptionId);
      const right = await this.paidRight(provider, facts, state);
      const { timing, prorated } = await this.plan(subscription, { ...facts, state, ...(right ? { right } : {}) }, target);
      const prorationDate = prorated ? Math.floor(Date.now() / 1000) : undefined;
      const { nextChargeAt, ...quote } = await provider.quote(state, target.priceId, prorationDate, creditOf(state, right, prorationDate));
      return {
        planCode: input.planCode, interval: input.interval, ...quote, timing,
        effectiveAt: timing === 'next_period' ? state.currentPeriodEnd ?? null : null,
        nextChargeAt: nextChargeAt ?? null,
        prorationDate: prorationDate ?? null,
        replacesScheduled: Boolean(state.scheduled),
      };
    });
  }

  async change(input: Scope & PlanChoice & { amountNowCents: number; prorationDate?: number; audit?: Audit }): Promise<PlanChangeResult> {
    const { stripeSubscriptionId } = await this.requireKnown(input);
    const target = await this.target(input);
    const scope = { tenantId: input.tenantId, companyId: input.companyId };
    const { result, from } = await this.locked(scope, stripeSubscriptionId, async () => {
      return this.ask(async (provider) => {
        // Primeiro termina o que tiver ficado pela metade; daqui em diante a leitura é a de agora.
        const before = await this.recalculate(provider, stripeSubscriptionId);
        const { state } = before;
        // Já feito: a confirmação repetida devolve o mesmo resultado, sem outro pedido à Stripe.
        const done = this.outcome(state, target);
        if (done) return { result: done, from: undefined };
        const { timing, prorated, current } = await this.plan(await this.requireKnown(input), before, target);
        if (prorated) assertQuoteDate(input.prorationDate);
        const credit = creditOf(state, before.right, input.prorationDate);
        const quote = prorated ? await provider.quote(state, target.priceId, input.prorationDate, credit) : { amountNowCents: 0 };
        if (quote.amountNowCents !== input.amountNowCents) throw refuse('BILLING_PLAN_CHANGE_QUOTE_CHANGED');
        const intent = intentOf(await this.repository.getPlanIntent(stripeSubscriptionId), state);
        const requestedAt = new Date().toISOString();
        let after = state;
        if (timing === 'now') {
          await this.repository.savePlanIntent({ ...intent, now: { priceId: target.priceId, requestedAt }, open: true });
          after = await provider.changePrice(await provider.voidPending(await provider.release(state)), target.priceId, prorated ? input.prorationDate : undefined, credit);
        } else {
          await this.repository.savePlanIntent({ stripeSubscriptionId, next: { priceId: target.priceId, interval: target.interval, markedAt: requestedAt }, open: true });
        }
        const outcome = this.outcome((await this.recalculate(provider, stripeSubscriptionId, after)).state, target);
        if (!outcome) throw notConfirmed();
        return { result: outcome, from: current };
      });
    });
    if (from) await this.record(input, { fromPlan: from.planCode, fromInterval: from.interval, toPlan: input.planCode, toInterval: input.interval, outcome: result.outcome, amountNowCents: input.amountNowCents });
    return result;
  }

  /** Desiste da troca marcada para o próximo período ou da que ficou esperando pagamento. Nada marcado: devolve como está. */
  async undo(input: Scope & { audit?: Audit }): Promise<PlanChangeStatus> {
    const { stripeSubscriptionId } = await this.requireKnown(input);
    const { status, undone } = await this.locked(input, stripeSubscriptionId, () => this.ask(async (provider) => {
      const before = await this.recalculate(provider, stripeSubscriptionId);
      const { scheduled, pending } = before.state;
      const { now: _asked, next, ...intent } = intentOf(await this.repository.getPlanIntent(stripeSubscriptionId), before.state);
      // A troca pode estar só aqui: com contestação aberta, ou com o término marcado, ela sai da Stripe e voltaria depois.
      if (!scheduled && !pending && !next) return { status: await this.describe(await this.requireKnown(input), before), undone: false };
      // Com uma troca esperando pagamento, desiste dela; a descida que já estava marcada continua.
      await this.repository.savePlanIntent({ ...intent, ...(pending && next ? { next } : {}), open: true });
      return { status: await this.describe(await this.requireKnown(input), await this.recalculate(provider, stripeSubscriptionId, before.state)), undone: true };
    }));
    if (undone) await this.record(input, { outcome: 'undone' });
    return status;
  }

  /**
   * A empresa já tem assinatura viva na Stripe, ou tempo pago numa que terminou? Então um checkout novo cobraria duas vezes. Com contestação em
   * aberto, semestral e anual esperam: se ela for ganha, o tempo contestado volta.
   */
  async assertCanSubscribe(scope: Scope, interval: PlanChoice['interval']): Promise<void> {
    const latest = await this.repository.getActiveSubscription(scope);
    if (latest && !isKnown(latest) && hasPaidTime(latest, new Date())) {
      throw new PlanChangeError('BILLING_SUBSCRIPTION_PAID_TIME_LEFT',
        `Sua assinatura terminou, mas o que você já pagou vale até ${dayInBrazil(latest.paidUntil!)}. Contrate de novo a partir dessa data para não pagar duas vezes pelo mesmo tempo.`);
    }
    if (interval !== 'monthly') {
      if (await this.disputeOpen(scope)) throw refuse('BILLING_PLAN_CHANGE_DISPUTE_OPEN');
    }
    if (await this.hasOtherLiveSubscription(scope)) throw new PlanChangeError('BILLING_SUBSCRIPTION_ALREADY_LIVE',
      'Esta empresa já tem uma assinatura. Troque de plano nela, ou regularize o pagamento no portal; contratar de novo cobraria duas vezes.');
  }

  /**
   * Relê a assinatura na Stripe e grava aqui o que ela diz: plano, ciclo e período. Vale para aviso perdido, atrasado ou pagamento feito pelo link.
   * `withStatus`: conferência pedida, e não aviso; aí a situação também vale (em dia ou encerrada; o atraso continua vindo pelos avisos).
   */
  async refresh(scope: Scope, input: { withStatus: boolean }): Promise<Recalculated | undefined> {
    const known = await this.repository.getActiveSubscription(scope);
    if (!known?.stripeSubscriptionId || !this.gateway?.planChange) return undefined;
    // A que terminou só importa se um pagamento dela ainda pode voltar.
    if (!isKnown(known) && !known.paidUntil && !hasReversal(await this.repository.listPaymentMovements(known.stripeSubscriptionId))) return undefined;
    const { stripeSubscriptionId } = known;
    const read = await this.locked(scope, stripeSubscriptionId, () => this.sync(stripeSubscriptionId, input));
    if (await this.countsPaidTime(scope)) await this.syncOthers(scope, stripeSubscriptionId);
    return read;
  }

  /** O mesmo, com a assinatura já travada por quem chama. undefined: sem provedor para perguntar. */
  async sync(stripeSubscriptionId: string, input: { withStatus: boolean } = { withStatus: false }): Promise<Recalculated | undefined> {
    if (!this.gateway?.planChange) return undefined;
    const read = await this.ask((provider) => this.recalculate(provider, stripeSubscriptionId, undefined, input.withStatus));
    await this.settleRenewal(read);
    return read;
  }

  /** Mudou um pagamento da empresa: as assinaturas dela que ainda valem são recalculadas, porque o tempo pago soma e só uma cobra. */
  async syncOthers(scope: Scope, except?: string): Promise<void> {
    if (!this.gateway?.planChange) return;
    for (const { stripeSubscriptionId, status, paidUntil } of await this.repository.listSubscriptions(scope)) {
      if (!stripeSubscriptionId || stripeSubscriptionId === except || (TERMINAL_SUBSCRIPTION_STATUSES.has(status) && !paidUntil)) continue;
      await this.locked(scope, stripeSubscriptionId, () => this.sync(stripeSubscriptionId)).catch(async (error: unknown) => {
        if (!(error instanceof PlanChangeError && error.cause instanceof UnknownAtProvider)) throw error;
        await this.reportUnknown(scope, stripeSubscriptionId);
      });
    }
  }

  /** A Stripe não conhece esta assinatura da empresa: não há o que recalcular nela. As outras seguem, e uma pessoa a vê em "O que parou". */
  private async reportUnknown({ tenantId, companyId }: Scope, stripeSubscriptionId: string): Promise<void> {
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(), tenantId, companyId, eventType: 'subscription_unknown_at_provider', status: 'recorded', reasonCode: 'STRIPE_SUBSCRIPTION_UNKNOWN',
      metadata: { stripeSubscriptionId }, createdAt: new Date().toISOString(),
    });
  }

  /** Há devolução ou contestação na história da empresa? Então cada pagamento novo muda até quando vai o tempo pago. */
  async countsPaidTime({ tenantId, companyId }: Scope): Promise<boolean> {
    for (const { stripeSubscriptionId } of await this.repository.listSubscriptions({ tenantId, companyId })) {
      if (stripeSubscriptionId && hasReversal(await this.repository.listPaymentMovements(stripeSubscriptionId))) return true;
    }
    return false;
  }

  /** A renovação vai ser parada pelo servidor: se a descida marcada sair da Stripe e a retomada cair, a rotina termina. */
  async expectResume(stripeSubscriptionId: string): Promise<void> {
    const intent = await this.repository.getPlanIntent(stripeSubscriptionId);
    if (intent?.next && !intent.open) await this.repository.savePlanIntent({ ...intent, open: true });
  }

  /**
   * O único lugar que muda o plano, com a assinatura já travada: lê os fatos, faz na Stripe os passos que faltam, até não sobrar nenhum, e grava
   * aqui o que ela confirmou. Cada passo leva a um estado dito por inteiro, então repetir não faz de novo. O tempo pago é gravado antes: o acesso
   * de quem pagou não espera a Stripe, e continua se ela recusar o passo.
   */
  private async recalculate(provider: ProviderPlanChange, stripeSubscriptionId: string, known?: ProviderPlanState, withStatus = false): Promise<Recalculated> {
    const readAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
    let state = known ?? await provider.state(stripeSubscriptionId);
    const facts = await this.facts(provider, stripeSubscriptionId);
    const company = await this.paidRight(provider, facts, state);
    const right = company?.valid && carrier(company, facts, state) !== stripeSubscriptionId ? undefined : company;
    const suspended = await this.suspended(facts);
    const paidTimeChanged = await this.savePaidTime(stripeSubscriptionId, right);
    const saved = await this.repository.getPlanIntent(stripeSubscriptionId);
    let intent = saved && confirmedIntent(state, saved, new Date());
    let step = nextPlanStep(state, intent, right, new Date(), suspended);
    if (step) {
      intent = { ...intentOf(intent, state), open: true };
      await this.repository.savePlanIntent(intent);
    }
    let moved = false;
    let refused = false;
    for (let count = 0; step && count < STEPS_LIMIT; count += 1) {
      try {
        state = await take(provider, state, step);
      } catch (error) {
        if (!right?.valid || !refusedByProvider(error)) throw error;
        refused = true;
        break;
      }
      moved ||= step.do === 'move';
      intent = confirmedIntent(state, intent!, new Date());
      step = nextPlanStep(state, intent, right, new Date(), suspended);
    }
    if (intent) {
      const settled = { ...intent, open: Boolean(step) || intentUnsettled(state, intent) };
      if (JSON.stringify(settled) !== JSON.stringify(saved)) await this.repository.savePlanIntent(settled);
    }
    const changed = await this.saveRead(state, { readAt, withStatus, right }) || paidTimeChanged;
    const local = (moved || (refused && paidTimeChanged)) && await this.repository.getSubscriptionByStripeId(stripeSubscriptionId);
    if (local) {
      const plan = planOfPrice(await this.repository.listPlans(), right?.priceId ?? state.priceId);
      const outcome = right?.source === 'base' ? 'difference_returned' : 'difference_restored';
      await this.record(local, { outcome, ...(refused ? { provider: 'refused' } : {}), ...(plan ? { toPlan: plan.planCode, toInterval: plan.interval } : {}) });
    }
    return { ...facts, state, changed, ...(company ? { company } : {}), ...(right ? { right } : {}) };
  }

  /**
   * Os pagamentos que contam. Com devolução ou contestação na história da empresa, os de todas as assinaturas dela, vivas ou não, menos a que a
   * pessoa encerrou na hora: o que faltava dela foi dispensado.
   */
  private async facts(provider: ProviderPlanChange, stripeSubscriptionId: string): Promise<Facts> {
    const own = await this.repository.listPaymentMovements(stripeSubscriptionId);
    const local = await this.repository.getSubscriptionByStripeId(stripeSubscriptionId);
    const others: Facts[] = [];
    for (const other of local ? await this.repository.listSubscriptions(local) : []) {
      if (!other.stripeSubscriptionId || other.stripeSubscriptionId === stripeSubscriptionId) continue;
      others.push({ sources: [other.stripeSubscriptionId], live: [], others: [], movements: await this.repository.listPaymentMovements(other.stripeSubscriptionId) });
    }
    const facts: Facts = { sources: [stripeSubscriptionId], live: [], others: [], movements: [...own] };
    if (!hasReversal([...own, ...others.flatMap(({ movements }) => movements)])) return facts;
    for (const { sources: [id], movements } of others) {
      const state = await provider.state(id!).catch((error: unknown) => {
        if (error instanceof UnknownAtProvider) return undefined;
        throw error;
      });
      if (!state) {
        await this.reportUnknown(local!, id!);
        continue;
      }
      facts.others.push(state);
      if (state.endedByRequest) continue;
      facts.sources.push(id!);
      facts.movements.push(...movements);
      if (isLive(state)) facts.live.push(id!);
    }
    return facts;
  }

  /** As faturas só são lidas quando houve devolução ou contestação: sem isso, a própria assinatura já diz o que está pago. */
  private async paidRight(provider: ProviderPlanChange, { sources, movements }: Facts, state: ProviderPlanState): Promise<PaidRight | undefined> {
    if (state.endedByRequest || !hasReversal(movements)) return undefined;
    const invoices = [];
    for (const owner of sources) invoices.push(...(await provider.paidInvoices(owner)).map((invoice) => ({ ...invoice, owner })));
    const plans = await this.repository.listPlans();
    return planEntitlement(invoices, movements, new Date(), (priceId) => {
      const plan = planOfPrice(plans, priceId);
      return plan && { level: PLAN_CODES.indexOf(plan.planCode), months: monthsOf(plan.interval) };
    }, state.stripeSubscriptionId);
  }

  /**
   * Uma empresa tem no máximo uma assinatura que cobra (R-SEG-25): a dona do último trecho pago, se o dinheiro dela não voltou de vez. A renovação
   * das outras para, e volta se a vez voltar a ser delas, a não ser que a pessoa tenha cancelado (R-SEG-27): aí nenhuma volta. A Stripe não fez: 503, e o reenvio ou a
   * conferência diária faz de novo.
   */
  private async settleRenewal(read: Recalculated): Promise<void> {
    const { state, movements } = read;
    const { stripeSubscriptionId } = state;
    if (!isLive(state) || !hasReversal(movements)) return;
    const renews = await this.renewsHere(state, read, read.company);
    if (renews !== state.ending) return;
    const change = renews ? this.gateway?.resumeSubscriptionRenewal?.bind(this.gateway) : this.gateway?.stopSubscriptionRenewal?.bind(this.gateway);
    if (!change) return;
    if (!renews) await this.expectResume(stripeSubscriptionId);
    let done: boolean;
    try {
      done = await change(stripeSubscriptionId) !== false;
    } catch (error) {
      throw notConfirmed(error);
    }
    const local = done && await this.repository.getSubscriptionByStripeId(stripeSubscriptionId);
    if (local) await this.repository.saveSubscription({ ...local, cancelAtPeriodEnd: !renews, updatedAt: new Date().toISOString() });
  }

  private async renewsHere(state: ProviderPlanState, { others }: Facts, company: PaidRight | undefined): Promise<boolean> {
    const { stripeSubscriptionId } = state;
    return !companyCanceled([state, ...others]) && !paymentLostForGood(await this.repository.listPaymentMovements(stripeSubscriptionId)) && (!company?.valid || company.owner === stripeSubscriptionId);
  }

  /** O dinheiro desta assinatura voltou: a renovação dela pode voltar, ou quem cobra agora é outra da empresa? */
  async mayRenew(stripeSubscriptionId: string): Promise<boolean> {
    if (!this.gateway?.planChange) return true;
    return this.ask(async (provider) => {
      const [facts, state] = [await this.facts(provider, stripeSubscriptionId), await provider.state(stripeSubscriptionId)];
      return this.renewsHere(state, facts, await this.paidRight(provider, facts, state));
    });
  }

  /** A pessoa cancelou uma assinatura da empresa: as outras que ainda valem param de renovar. `asCustomer`: o pedido dela fica escrito nas que pararam. Repetir é seguro. */
  async stopOtherRenewals(scope: Scope, except: string, asCustomer = false): Promise<void> {
    const { gateway } = this;
    const stop = asCustomer ? gateway?.cancelSubscription && ((id: string) => gateway.cancelSubscription!(id, { atPeriodEnd: true })) : gateway?.stopSubscriptionRenewal?.bind(gateway);
    if (!stop) return;
    for (const { stripeSubscriptionId, status } of await this.repository.listSubscriptions(scope)) {
      if (!stripeSubscriptionId || stripeSubscriptionId === except || TERMINAL_SUBSCRIPTION_STATUSES.has(status)) continue;
      await this.locked(scope, stripeSubscriptionId, async () => {
        await this.expectResume(stripeSubscriptionId);
        await stop(stripeSubscriptionId);
        const local = await this.repository.getSubscriptionByStripeId(stripeSubscriptionId);
        if (local) await this.repository.saveSubscription({ ...local, cancelAtPeriodEnd: true, updatedAt: new Date().toISOString() });
      });
    }
  }

  /** Com contestação em aberto, semestral e anual não são vendidos nem renovam uma troca marcada. */
  private async suspended({ movements }: Facts): Promise<(priceId: string) => boolean> {
    if (!hasOpenDispute(movements)) return () => false;
    const plans = await this.repository.listPlans();
    return (priceId) => (planOfPrice(plans, priceId)?.interval ?? 'monthly') !== 'monthly';
  }

  private async disputeOpen(scope: Scope): Promise<boolean> {
    for (const { stripeSubscriptionId } of await this.repository.listSubscriptions({ tenantId: scope.tenantId, companyId: scope.companyId })) {
      if (stripeSubscriptionId && hasOpenDispute(await this.repository.listPaymentMovements(stripeSubscriptionId))) return true;
    }
    return false;
  }

  /** Outra assinatura da empresa que ainda não parou de renovar. */
  private async otherStillRenews(subscription: Known): Promise<boolean> {
    return hasPaidTime(subscription, new Date()) && (await this.repository.listSubscriptions(subscription))
      .some((other) => other.id !== subscription.id && isKnown(other) && other.status !== 'incomplete' && !other.cancelAtPeriodEnd);
  }

  private locked<T>({ tenantId, companyId }: Scope, stripeSubscriptionId: string, work: () => Promise<T>): Promise<T> {
    return this.repository.withSubscriptionLock({ tenantId, companyId, stripeSubscriptionId }, work);
  }

  /** Assinatura desta empresa que ainda vale na Stripe, fora a dada. */
  async hasOtherLiveSubscription(scope: Scope, stripeSubscriptionId?: string): Promise<boolean> {
    const subscription = await this.repository.getActiveSubscription(scope);
    if (!isKnown(subscription) || subscription.stripeSubscriptionId === stripeSubscriptionId) return false;
    if (subscription.status === 'incomplete' || (subscription.paymentReversedAt && !hasPaidTime(subscription, new Date())) || !this.gateway?.planChange) return false;
    const { status } = await this.ask((provider) => provider.state(subscription.stripeSubscriptionId));
    return Boolean(status) && !TERMINAL_SUBSCRIPTION_STATUSES.has(status!);
  }

  private async plan(subscription: Known, read: Omit<Recalculated, 'changed'>, target: Target): Promise<{ timing: PlanChangeTiming; prorated: boolean; current: PlanChoice }> {
    const { state } = read;
    const refusal = refusalOf(subscription, read);
    if (refusal) throw refuse(refusal);
    if (state.priceId === target.priceId) throw refuse('BILLING_PLAN_CHANGE_SAME_PLAN');
    if (target.interval !== 'monthly' && hasOpenDispute(read.movements)) throw refuse('BILLING_PLAN_CHANGE_DISPUTE_OPEN');
    const current = await this.current(subscription, state);
    // No teste grátis ninguém pagou ainda: qualquer troca vale na hora, sem cobrança, e o teste acaba no mesmo dia.
    const trialing = state.status === 'trialing';
    const timing = trialing ? 'now' : planChangeTiming(current, target);
    if (timing === 'now' && !trialing && state.scheduled && Date.parse(state.scheduled.effectiveAt) - Date.now() < PLAN_CHANGE_RULES.scheduledSoonHours * 3_600_000) {
      throw refuse('BILLING_PLAN_CHANGE_SCHEDULED_SOON');
    }
    return { timing, prorated: timing === 'now' && !trialing, current };
  }

  private outcome(state: ProviderPlanState, target: Target): PlanChangeResult | undefined {
    const choice = { planCode: target.planCode, interval: target.interval };
    if (state.pending?.priceId === target.priceId) {
      return { ...choice, outcome: 'payment_required', payUrl: state.pending.payUrl ?? null, amountCents: state.pending.amountCents, expiresAt: state.pending.expiresAt };
    }
    if (state.priceId === target.priceId) return { ...choice, outcome: 'applied' };
    if (state.scheduled?.priceId === target.priceId) return { ...choice, outcome: 'scheduled', effectiveAt: state.scheduled.effectiveAt };
    return undefined;
  }

  /** Sem assinatura que valha na Stripe: nunca contratou, ou ela terminou, e aí o que foi pago pode ainda valer. */
  private async describeEnded(subscription: BillingSubscription | undefined): Promise<PlanChangeStatus> {
    const paid = subscription && hasPaidTime(subscription, new Date()) ? subscription : undefined;
    const plan = paid && await this.repository.getPlanById(paid.planId);
    const refusal = paid ? 'BILLING_PLAN_CHANGE_PAID_TIME_LEFT' : 'BILLING_PLAN_CHANGE_NO_SUBSCRIPTION';
    const disputed = !paid && subscription !== undefined && await this.disputeOpen(subscription);
    return {
      changeable: false, ...reason(refusal),
      current: paid && plan ? { planCode: plan.code, interval: paid.interval } : null, scheduled: null, pending: null,
      endsAt: paid?.paidUntil ?? null, renewal: null, subscribe: paid ? null : disputed ? 'monthly' : 'any',
      notices: paid ? [`Sua assinatura terminou e não cobra mais. O que você já pagou vale até ${dayInBrazil(paid.paidUntil!)}.${await this.givenBackToEnded(paid)}`] : disputed ? [REFUSALS.BILLING_PLAN_CHANGE_DISPUTE_OPEN] : [],
    };
  }

  /** Na que terminou, os dias devolvidos saem dos mesmos fatos. Sem resposta da Stripe, a tela mostra o resto. */
  private async givenBackToEnded({ stripeSubscriptionId }: BillingSubscription): Promise<string> {
    if (!stripeSubscriptionId) return '';
    try {
      return await this.ask(async (provider) => {
        const facts = await this.facts(provider, stripeSubscriptionId);
        const kept = recentlyKept(facts.movements, new Date());
        return kept ? daysGivenBack(kept, await this.paidRight(provider, facts, await provider.state(stripeSubscriptionId))) : '';
      });
    } catch (error) {
      if (error instanceof PlanChangeError) return '';
      throw error;
    }
  }

  private async describe(subscription: Known, read: Omit<Recalculated, 'changed'>): Promise<PlanChangeStatus> {
    const { state } = read;
    const plans = await this.repository.listPlans();
    const [scheduled, pending] = [planOfPrice(plans, state.scheduled?.priceId), planOfPrice(plans, state.pending?.priceId)];
    const { next } = (await this.repository.getPlanIntent(subscription.stripeSubscriptionId)) ?? {};
    const waiting = !state.scheduled && !state.ending && next && (await this.suspended(read))(next.priceId) ? planOfPrice(plans, next.priceId) : undefined;
    const choice = (plan: PlanChoice) => ({ planCode: plan.planCode, interval: plan.interval });
    const refusal = refusalOf(subscription, read);
    const now = new Date();
    const subscribe = refusal === 'BILLING_PLAN_CHANGE_PAYMENT_REVERSED' ? 'any' as const : refusal === 'BILLING_PLAN_CHANGE_DISPUTE_OPEN' ? 'monthly' as const : null;
    // Sem acesso agora (devolução, contestação), dizer que ele continua até uma data seria falso.
    const endsAt = state.ending && subscriptionGrantsAccess(subscription, new Date()) ? (read.right?.valid ? read.right.until : state.currentPeriodEnd) ?? null : null;
    const kept = subscribe ? undefined : recentlyKept(read.movements, now);
    const current = await this.current(subscription, state);
    const renews = renewalOf(plans, read, waiting ? undefined : next);
    const renewal = !subscribe && current.interval !== 'monthly' && renews?.plan && Date.parse(renews.at) > now.getTime()
      ? { ...choice(renews.plan), subscriptionId: subscription.id, at: renews.at, amountCents: priceCents(renews.plan) } : null;
    return {
      endsAt,
      renewal,
      notices: [
        ...(endsAt && !kept ? [`Sua assinatura termina em ${dayInBrazil(endsAt)}. Até lá o acesso continua, e nada mais será cobrado.`] : []),
        ...(refusal === 'BILLING_PLAN_CHANGE_PAYMENT_REVERSED' ? [REFUSALS[refusal]] : []),
        ...(hasOpenDispute(read.movements) ? [subscribe ? REFUSALS.BILLING_PLAN_CHANGE_DISPUTE_OPEN : NOTICES.disputeInUse] : []),
        ...(kept ? [`A contestação terminou e o pagamento foi confirmado: o que ele pagou voltou a valer.${daysGivenBack(kept, read.right)}${renewal ? '' : renewalText(plans, read, next)}`] : []),
        ...(subscribe || !await this.otherStillRenews(subscription) ? [] : [NOTICES.stoppingOther]),
      ],
      subscribe,
      changeable: !refusal,
      ...reason(refusal),
      current,
      scheduled: scheduled && state.scheduled ? { ...choice(scheduled), effectiveAt: state.scheduled.effectiveAt, waitsDispute: false }
        : waiting && state.currentPeriodEnd ? { ...choice(waiting), effectiveAt: state.currentPeriodEnd, waitsDispute: true } : null,
      pending: pending && state.pending
        ? { ...choice(pending), amountCents: state.pending.amountCents, expiresAt: state.pending.expiresAt, payUrl: state.pending.payUrl ?? null }
        : null,
    };
  }

  /** O preço na Stripe diz o plano atual; preço que não é de plano nenhum: vale o que está gravado aqui. */
  private async current(subscription: Known, state: ProviderPlanState): Promise<PlanChoice> {
    const mapped = planOfPrice(await this.repository.listPlans(), state.priceId);
    if (mapped) return { planCode: mapped.planCode, interval: mapped.interval };
    const local = await this.repository.getPlanById(subscription.planId);
    if (!local) throw refuse('BILLING_PLAN_CHANGE_UNSUPPORTED');
    return { planCode: local.code, interval: subscription.interval };
  }

  private async target(input: PlanChoice): Promise<Target> {
    const plan = await this.repository.getPlanByCode(input.planCode);
    const priceId = plan?.status === 'active' ? priceOfPlan(plan, input.interval) : undefined;
    if (!plan || !priceId) throw new PlanChangeError('BILLING_PLAN_UNAVAILABLE', 'Este plano não está disponível para contratação agora.', 400);
    return { planCode: input.planCode, interval: input.interval, plan, priceId };
  }

  /** Grava até quando há tempo pago, e o plano dele. Vale também com a assinatura encerrada, em atraso ou sem a Stripe ter feito o passo. */
  private async savePaidTime(stripeSubscriptionId: string, right: PaidRight | undefined): Promise<boolean> {
    const current = await this.repository.getSubscriptionByStripeId(stripeSubscriptionId);
    const paid = right?.valid ? right : undefined;
    if (!current || sameInstant(current.paidUntil, paid?.until)) return false;
    const { paidUntil: _before, ...rest } = current;
    const plan = paid && planOfPrice(await this.repository.listPlans(), paid.priceId);
    await this.repository.saveSubscription({
      ...rest, ...(paid ? { paidUntil: paid.until } : {}), ...(plan ? { planId: plan.planId, interval: plan.interval } : {}), updatedAt: new Date().toISOString(),
    });
    return true;
  }

  /**
   * Grava o plano, o ciclo e o período lidos na Stripe; preço que não é de plano nenhum mantém o plano daqui. Com tempo pago, o plano é o dele, e a
   * assinatura que a Stripe mostra em dia sai do atraso. `withStatus`: grava também a situação.
   */
  private async saveRead(state: ProviderPlanState, { readAt, withStatus, right }: { readAt: string; withStatus: boolean; right: PaidRight | undefined }): Promise<boolean> {
    const current = await this.repository.getSubscriptionByStripeId(state.stripeSubscriptionId);
    if (!current || TERMINAL_SUBSCRIPTION_STATUSES.has(current.status)) return false;
    const plan = planOfPrice(await this.repository.listPlans(), right?.valid ? right.priceId : state.priceId);
    const ended = state.status !== undefined && TERMINAL_SUBSCRIPTION_STATUSES.has(state.status);
    const known = withStatus ? ended || state.status === 'active' || state.status === 'trialing' : right?.valid && state.status === 'active';
    const status = known ? state.status! : current.status;
    const next: BillingSubscription = {
      ...current,
      ...(plan ? { planId: plan.planId, interval: plan.interval } : {}),
      ...(state.currentPeriodStart ? { currentPeriodStart: state.currentPeriodStart } : {}),
      ...(state.currentPeriodEnd ? { currentPeriodEnd: state.currentPeriodEnd } : {}),
      status,
    };
    const changed = next.planId !== current.planId || next.interval !== current.interval || next.status !== current.status
      || !sameInstant(next.currentPeriodEnd, current.currentPeriodEnd);
    if (!changed) return false;
    const now = new Date().toISOString();
    await this.repository.saveSubscription({
      ...next,
      ...(ended && status !== current.status ? { canceledAt: current.canceledAt ?? now } : {}),
      // A leitura é mais nova que qualquer aviso anterior a ela: um atrasado não desfaz a situação conferida.
      ...(status !== current.status ? { lastStripeEventAt: readAt } : {}),
      updatedAt: now,
    });
    return true;
  }
  private async requireKnown(scope: Scope): Promise<Known> {
    const subscription = await this.repository.getActiveSubscription({ tenantId: scope.tenantId, companyId: scope.companyId });
    if (!isKnown(subscription)) throw refuse('BILLING_PLAN_CHANGE_NO_SUBSCRIPTION');
    return subscription;
  }

  private async ask<T>(talk: (provider: ProviderPlanChange) => Promise<T>): Promise<T> {
    const provider = this.gateway?.planChange?.();
    if (!provider) throw notConfirmed();
    try {
      return await talk(guarded(provider));
    } catch (error) {
      if (error instanceof ProviderFailure) throw notConfirmed(error instanceof UnknownAtProvider ? error : error.cause);
      throw error;
    }
  }

  private async record(input: Scope & { audit?: Audit }, metadata: Record<string, unknown>): Promise<void> {
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(), tenantId: input.tenantId, companyId: input.companyId, eventType: 'plan_changed', status: 'recorded',
      metadata: {
        ...metadata,
        ...(input.audit?.actorId ? { actorId: input.audit.actorId } : {}),
        ...(input.audit?.actorRole ? { actorRole: input.audit.actorRole } : {}),
        ...(input.audit?.requestId ? { requestId: input.audit.requestId } : {}),
      },
      createdAt: new Date().toISOString(),
    });
  }
}

class ProviderFailure extends Error {}
/** A Stripe respondeu que a assinatura não existe; sem resposta é outra coisa, e o aviso tem de ser repetido. */
class UnknownAtProvider extends ProviderFailure {}

/** Só a falha da Stripe vira 503 da troca; erro do banco ou recusa nossa seguem como são. */
function guarded(provider: ProviderPlanChange): ProviderPlanChange {
  const call = async <T>(work: Promise<T>): Promise<T> => {
    try { return await work; } catch (cause) { throw new ProviderFailure('provider', { cause }); }
  };
  return {
    state: (id) => call(provider.state(id)).catch((error: ProviderFailure) => {
      throw (error.cause as { statusCode?: unknown } | undefined)?.statusCode === 404 ? new UnknownAtProvider('unknown', { cause: error.cause }) : error;
    }),
    quote: (...args) => call(provider.quote(...args)),
    paidInvoices: (id) => call(provider.paidInvoices(id)),
    changePrice: (...args) => call(provider.changePrice(...args)),
    schedule: (...args) => call(provider.schedule(...args)),
    release: (state) => call(provider.release(state)),
    voidPending: (state) => call(provider.voidPending(state)),
    waiveRenewal: (state) => call(provider.waiveRenewal(state)),
    moveWithoutCharge: (...args) => call(provider.moveWithoutCharge(...args)),
  };
}

function isKnown(subscription: BillingSubscription | undefined): subscription is Known {
  return Boolean(subscription?.stripeSubscriptionId) && !TERMINAL_SUBSCRIPTION_STATUSES.has(subscription!.status);
}

const isLive = ({ status }: ProviderPlanState): boolean => status !== undefined && status !== 'incomplete' && !TERMINAL_SUBSCRIPTION_STATUSES.has(status);

/** A assinatura que carrega o tempo pago da empresa: a dona do último trecho; se ela já terminou, a mais nova que está viva. */
function carrier(company: PaidRight, { live }: Facts, state: ProviderPlanState): string {
  const alive = isLive(state) ? [state.stripeSubscriptionId, ...live] : live;
  return alive.includes(company.owner) ? company.owner : live[0] ?? alive[0] ?? company.owner;
}

const monthsOf = (interval: PlanChoice['interval']): number => INTERVAL_DURATION[interval].interval_count * (INTERVAL_DURATION[interval].interval === 'year' ? 12 : 1);

/**
 * R-SEG-27: cancelar vale para a empresa. Depois do último cancelamento feito por quem paga, nenhuma assinatura dela volta a cobrar, a não ser que
 * a pessoa peça de novo: contratou outra, ou retomou uma no portal. Parada feita pelo servidor não é cancelamento.
 */
function companyCanceled(states: readonly ProviderPlanState[]): boolean {
  const canceledAt = states.flatMap((state) => state.customerCanceledAt ?? []).sort().at(-1);
  if (!canceledAt) return false;
  return !states.some((state) => (isLive(state) && state.resumedByCustomer)
    || (state.status !== 'incomplete' && state.status !== 'incomplete_expired' && state.createdAt !== undefined && Date.parse(state.createdAt) > Date.parse(canceledAt)));
}

/** A contestação que terminou há pouco com o pagamento valendo: a tela conta que o plano voltou. */
const recentlyKept = (movements: readonly PaymentMovement[], now: Date): PaymentMovement | undefined => (hasOpenDispute(movements) ? undefined
  : movements.filter((item) => item.kind === 'dispute' && item.settled && !item.blocks && now.getTime() - Date.parse(item.occurredAt) < 30 * DAY_MS)
    .sort((left, right) => Date.parse(right.occurredAt) - Date.parse(left.occurredAt))[0]);

/** Os dias sem plano nenhum durante a contestação dada, que voltaram para o fim. Menos de meio dia não se conta. */
function daysGivenBack({ openedAt, occurredAt }: PaymentMovement, right: PaidRight | undefined): string {
  const [from, to] = [Date.parse(openedAt ?? occurredAt), Date.parse(occurredAt)];
  const days = Math.round((right?.givenBack ?? []).reduce((sum, { since, until }) => sum + Math.max(0, Math.min(to, Date.parse(until)) - Math.max(from, Date.parse(since))), 0) / DAY_MS);
  if (!days) return '';
  return days === 1 ? ' O dia em que você ficou sem plano voltou para o fim dele.' : ` Os ${days} dias em que você ficou sem plano voltaram para o fim dele.`;
}

/** Se renova, quando e por quanto: o preço do plano marcado ou, sem troca, o do último trecho pago. */
function renewalText(plans: readonly BillingPlan[], read: Pick<Recalculated, 'state' | 'right'>, next: PlanIntent['next']): string {
  const until = periodEnd(read);
  if (!until) return '';
  const renews = renewalOf(plans, read, next);
  if (!renews) return read.state.ending ? ` Ele não renova: vale até ${dayInBrazil(until)}, e nada mais será cobrado.` : '';
  return renews.plan ? ` Ele renova em ${dayInBrazil(until)}, por ${formatBRL(priceCents(renews.plan))}.` : ` Ele renova em ${dayInBrazil(until)}.`;
}

const periodEnd = ({ state, right }: Pick<Recalculated, 'state' | 'right'>): string | undefined => (right?.valid ? right.until : state.currentPeriodEnd);
const priceCents = ({ planCode, interval }: PlanChoice): number => PLAN_PRICES_CENTS[planCode][interval];

/** A próxima renovação: a data e o plano que ela cobra. undefined: não renova. */
function renewalOf(plans: readonly BillingPlan[], read: Pick<Recalculated, 'state' | 'right'>, next: PlanIntent['next']) {
  const { state, right } = read;
  const at = periodEnd(read);
  if (!at || state.ending || (state.status !== 'active' && state.status !== 'trialing')) return undefined;
  return { at, plan: planOfPrice(plans, next?.priceId ?? state.scheduled?.priceId ?? right?.stretches.at(-1)?.priceId ?? state.priceId) };
}

function take(provider: ProviderPlanChange, state: ProviderPlanState, step: PlanStep): Promise<ProviderPlanState> {
  if (step.do === 'move') return provider.moveWithoutCharge(state, step.priceId, step.until);
  if (step.do === 'schedule') return provider.schedule(state, step.priceId, step.interval);
  if (step.do === 'waive') return provider.waiveRenewal(state);
  return step.do === 'release' ? provider.release(state) : provider.voidPending(state);
}

/** Troca marcada direto na Stripe, sem pedido gravado aqui: passa a valer como pedido, para um passo nosso não a perder. */
function intentOf(saved: PlanIntent | undefined, { stripeSubscriptionId, scheduled }: ProviderPlanState): PlanIntent {
  const intent = saved ?? { stripeSubscriptionId, open: false };
  if (intent.open || intent.next || !scheduled) return intent;
  return { ...intent, next: { priceId: scheduled.priceId, interval: scheduled.interval, markedAt: new Date().toISOString() } };
}

/** O que ainda vale do período pago, quando ele está na Stripe como teste e ela não faz essa conta. */
function creditOf(state: ProviderPlanState, right: PaidRight | undefined, prorationDate: number | undefined): PaidCredit | undefined {
  if (!state.paidTerm || !right || prorationDate === undefined) return undefined;
  return { cents: paidValueAfter(right.stretches, new Date(prorationDate * 1000).toISOString()), until: right.until };
}

function refusalOf(subscription: Known, { state, right, movements }: Omit<Recalculated, 'changed'>): Refusal | undefined {
  if (!state.status || TERMINAL_SUBSCRIPTION_STATUSES.has(state.status)) return 'BILLING_PLAN_CHANGE_NO_SUBSCRIPTION';
  if (subscription.paymentReversedAt && !hasPaidTime(subscription, new Date())) return hasOpenDispute(movements) ? 'BILLING_PLAN_CHANGE_DISPUTE_OPEN' : 'BILLING_PLAN_CHANGE_PAYMENT_REVERSED';
  if (state.status !== 'active' && state.status !== 'trialing') return 'BILLING_PLAN_CHANGE_PAYMENT_PENDING';
  if (state.ending) return 'BILLING_PLAN_CHANGE_ENDING';
  // Voltou ao que a mensalidade paga: a troca espera o fim dele. Com a diferença paga (contestação ganha), trocar continua livre.
  const differenceReturned = movements.some((item) => item.kind !== 'payment' && item.blocks && item.billingReason === PLAN_DIFFERENCE);
  if (state.paidTerm && differenceReturned && right?.source !== 'difference') return 'BILLING_PLAN_CHANGE_AFTER_REFUND';
  return state.supported ? undefined : 'BILLING_PLAN_CHANGE_UNSUPPORTED';
}

/** A Stripe respondeu que não faz (e não que falhou): repetir na mesma hora não adianta. */
function refusedByProvider(error: unknown): boolean {
  const status = error instanceof ProviderFailure ? (error.cause as { statusCode?: unknown } | undefined)?.statusCode : undefined;
  return status === 400 || status === 402 || status === 404;
}

const sameInstant = (left: string | undefined, right: string | undefined) => (left && right ? Date.parse(left) === Date.parse(right) : left === right);

const reason = (code: Refusal | undefined) => ({ reason: code ?? null, message: code ? REFUSALS[code] : null });

function assertQuoteDate(prorationDate: number | undefined): void {
  const age = Math.floor(Date.now() / 1000) - (prorationDate ?? Number.NaN);
  if (!(age >= 0 && age <= PLAN_CHANGE_RULES.quoteMinutes * 60)) throw refuse('BILLING_PLAN_CHANGE_QUOTE_EXPIRED');
}

function notConfirmed(cause?: unknown): PlanChangeError {
  return new PlanChangeError('BILLING_PLAN_CHANGE_NOT_CONFIRMED',
    'A troca de plano não foi confirmada pelo provedor de pagamento. Aguarde um instante e confira o seu plano antes de tentar de novo.', 503, cause);
}