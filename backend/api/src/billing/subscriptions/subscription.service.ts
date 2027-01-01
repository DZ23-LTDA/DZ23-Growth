import { hasPaidTime, subscriptionGrantsAccess } from '../licenses/subscription-selection.js';
import { paymentReversedAt } from '../payment-movements.js';
import { TERMINAL_SUBSCRIPTION_STATUSES } from '../subscription-marker.js';

import type { BillingCheckoutGateway, ConfirmedCancellation } from '../billing.gateway.js';
import type { BillingRepository } from '../repositories/index.js';
import type { BillingSubscription } from '../billing.types.js';

export type CancelSubscriptionResult = {
  canceled: true;
  subscriptionId: string;
  /** Uma frase para quem pediu, na tela, na API ou numa IA. */
  message: string;
  /** true: a cobrança parou e o acesso segue até accessEndsAt. false: encerrada agora. */
  cancelAtPeriodEnd: boolean;
  /** Só quando a empresa tem acesso agora: estornada, vencida ou pausada não ganha data. */
  accessEndsAt?: string;
};

export class SubscriptionService {
  constructor(
    private readonly repository: BillingRepository,
    private readonly gateway?: Pick<BillingCheckoutGateway, 'cancelSubscription'>,
    private readonly company?: { stopOtherRenewals(scope: { tenantId: string; companyId: string }, except: string, asCustomer: boolean): Promise<void> },
  ) {}

  /**
   * Assinatura da Stripe: a Stripe cancela primeiro e o DZ23 só grava o que ela confirmou; sem confirmação, 503 e nada gravado. Repetir o
   * pedido é seguro. Sem vínculo com a Stripe (teste, cortesia, plano criado pela administração) não há cobrança a parar: no fim do período, os
   * dias que restam continuam valendo; na hora, ou sem dias restantes, encerra só aqui.
   *
   * Cancelar vale para a empresa (R-SEG-27): a renovação das outras assinaturas dela para também.
   */
  async cancelSubscription(input: {
    tenantId: string;
    companyId: string;
    subscriptionId: string;
    cancelAtPeriodEnd?: boolean;
    audit?: { requestId?: string; actorId?: string; actorRole?: string };
  }): Promise<CancelSubscriptionResult> {
    // F0-D6f (MÉDIO, Codex/Qwen da D6e): o cancelamento grava sob a mesma trava do webhook (por id Stripe) e relê o estado dentro dela;
    // sem isso, um webhook que leu a assinatura antes do cancelamento regravava o estado antigo por cima.
    const found = await this.requireSubscription(input);
    const stripeSubscriptionId = found.stripeSubscriptionId;
    const scope = { tenantId: input.tenantId, companyId: input.companyId };
    const cancel = async (): Promise<ConfirmedCancellation> => {
      const current = await this.requireSubscription(input);
      const localEnd = accessEnd(current, stripeSubscriptionId ? paymentReversedAt(await this.repository.listPaymentMovements(stripeSubscriptionId)) : undefined);
      // Para terminar, a descida marcada sai da Stripe, mas continua gravada: caindo no meio, ou se a pessoa retomar no portal, ela volta.
      const intent = stripeSubscriptionId ? await this.repository.getPlanIntent(stripeSubscriptionId) : undefined;
      if (intent?.next && !intent.open) await this.repository.savePlanIntent({ ...intent, open: true });
      const confirmed: ConfirmedCancellation = stripeSubscriptionId
        ? await this.cancelAtProvider(stripeSubscriptionId, input.cancelAtPeriodEnd === true)
        : { ended: input.cancelAtPeriodEnd !== true || !localEnd };
      if (confirmed.ended && intent) await this.repository.savePlanIntent({ stripeSubscriptionId: intent.stripeSubscriptionId, open: false });
      // Encerrada aqui não volta, e a data do encerramento é a primeira.
      const before = confirmed.before ? { before: true as const } : {};
      if (TERMINAL_SUBSCRIPTION_STATUSES.has(current.status)) return { ended: true, ...before, ...(localEnd ? { endsAt: localEnd } : {}) };
      const saved = await this.repository.updateSubscriptionStatus({
        ...scope,
        subscriptionId: input.subscriptionId,
        status: confirmed.ended ? 'canceled' : current.status,
        cancelAtPeriodEnd: !confirmed.ended,
        ...(input.cancelAtPeriodEnd === true ? {} : { waivePaidTime: true }),
      });
      if (!saved) throw subscriptionNotFound();
      // Em atraso vale o fim da tolerância, se vier antes do término na Stripe; em dia, a data que ela confirmou.
      const late = current.status === 'past_due' || current.status === 'unpaid' || hasPaidTime(current, new Date());
      const endsAt = localEnd && confirmed.endsAt && (!late || confirmed.endsAt < localEnd) ? confirmed.endsAt : localEnd;
      return { ended: confirmed.ended, ...before, ...(endsAt ? { endsAt } : {}) };
    };
    const result = stripeSubscriptionId
      ? await this.repository.withSubscriptionLock({ ...scope, stripeSubscriptionId }, cancel)
      : await cancel();

    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      ...scope,
      eventType: 'subscription_canceled',
      status: 'recorded',
      metadata: {
        subscriptionId: input.subscriptionId,
        cancelAtPeriodEnd: !result.ended,
        requestedAtPeriodEnd: input.cancelAtPeriodEnd === true,
        provider: stripeSubscriptionId ? 'stripe' : 'none',
        ...(input.audit?.actorId ? { actorId: input.audit.actorId } : {}),
        ...(input.audit?.actorRole ? { actorRole: input.audit.actorRole } : {}),
        ...(input.audit?.requestId ? { requestId: input.audit.requestId } : {}),
      },
      createdAt: new Date().toISOString(),
    });

    if (stripeSubscriptionId) {
      try {
        // Esta já tinha terminado: o pedido não fica escrito nela, e sim nas que ainda podem cobrar.
        await this.company?.stopOtherRenewals(scope, stripeSubscriptionId, result.before === true);
      } catch (error) {
        throw new BillingSubscriptionError('BILLING_CANCEL_NOT_CONFIRMED',
          'Esta assinatura vai terminar, mas falta o provedor de pagamento confirmar a parada da sua outra assinatura. Tente de novo em alguns minutos.', 503, error);
      }
    }
    return {
      canceled: true,
      subscriptionId: input.subscriptionId,
      message: cancellationMessage(result),
      cancelAtPeriodEnd: !result.ended,
      ...(!result.ended && result.endsAt ? { accessEndsAt: result.endsAt } : {}),
    };
  }

  private async cancelAtProvider(stripeSubscriptionId: string, atPeriodEnd: boolean): Promise<ConfirmedCancellation> {
    if (!this.gateway?.cancelSubscription) throw cancelNotConfirmed();
    try {
      return await this.gateway.cancelSubscription(stripeSubscriptionId, { atPeriodEnd });
    } catch (error) {
      throw cancelNotConfirmed(error);
    }
  }

  /**
   * F0-D6f (ALTO; DEC-53 ampliada): nenhuma reativação local, de nenhum status. Levar
   * unpaid/incomplete/past_due/paused a 'active' no banco dava acesso sem cobrança; a
   * cancelada não volta na Stripe. Quem decide é a Stripe: pagar a fatura ou retomar pelo
   * Portal da Stripe (o webhook traz o novo estado) ou, se encerrada, um novo checkout.
   * Nada muda no banco; assinatura inexistente ou de outra empresa continua 404.
   */
  async reactivateSubscription(input: {
    tenantId: string;
    companyId: string;
    subscriptionId: string;
  }): Promise<never> {
    await this.requireSubscription(input);
    throw new BillingSubscriptionError(
      'BILLING_SUBSCRIPTION_REACTIVATION_REQUIRES_CHECKOUT',
      'A assinatura não é reativada por aqui. Pague ou retome a assinatura no portal de pagamento; se ela já terminou, contrate de novo.',
      409,
    );
  }

  private async requireSubscription(input: { tenantId: string; companyId: string; subscriptionId: string }): Promise<BillingSubscription> {
    const subscription = await this.repository.getSubscriptionById(input);
    if (!subscription || subscription.tenantId !== input.tenantId || subscription.companyId !== input.companyId) {
      throw subscriptionNotFound();
    }
    return subscription;
  }
}

export const dayInBrazil = (instant: string): string => new Date(instant).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

function cancellationMessage({ ended, endsAt }: ConfirmedCancellation): string {
  if (!ended) return endsAt ? `Sua assinatura termina em ${dayInBrazil(endsAt)}. Até lá o acesso continua, e nada mais será cobrado.`
    : 'Sua assinatura termina no fim do período. Nada mais será cobrado.';
  return endsAt ? `Sua assinatura já terminou e não cobra mais. O acesso pago continua até ${dayInBrazil(endsAt)}.` : 'Sua assinatura foi encerrada. Nada mais será cobrado.';
}

/** Até quando a empresa tem acesso hoje, pela mesma regra da licença; undefined = já está sem acesso. */
function accessEnd(subscription: BillingSubscription, reversedAt: string | undefined): string | undefined {
  if (!subscriptionGrantsAccess({ ...subscription, ...(reversedAt ? { paymentReversedAt: reversedAt } : {}) }, new Date())) return undefined;
  if (hasPaidTime(subscription, new Date())) return subscription.paidUntil;
  if (subscription.status === 'active') return subscription.currentPeriodEnd;
  return subscription.status === 'trialing' ? subscription.trialEndsAt : subscription.gracePeriodEndsAt;
}

export class BillingSubscriptionError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 404, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'BillingSubscriptionError';
  }
}

function subscriptionNotFound(): BillingSubscriptionError {
  return new BillingSubscriptionError('BILLING_SUBSCRIPTION_NOT_FOUND', 'Assinatura não encontrada.');
}

function cancelNotConfirmed(cause?: unknown): BillingSubscriptionError {
  return new BillingSubscriptionError(
    'BILLING_CANCEL_NOT_CONFIRMED',
    'O provedor de pagamento não confirmou o cancelamento. Nada mudou aqui; tente de novo em alguns minutos.',
    503,
    cause,
  );
}
