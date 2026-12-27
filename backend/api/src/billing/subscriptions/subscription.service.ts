import { TERMINAL_SUBSCRIPTION_STATUSES } from '../subscription-marker.js';

import type { BillingCheckoutGateway, ConfirmedCancellation } from '../billing.gateway.js';
import type { BillingRepository } from '../repositories/index.js';
import type { BillingSubscription } from '../billing.types.js';

export type CancelSubscriptionResult = {
  canceled: true;
  subscriptionId: string;
  /** true: a cobrança parou e o acesso segue até accessEndsAt. false: encerrada agora. */
  cancelAtPeriodEnd: boolean;
  accessEndsAt?: string;
};

export class SubscriptionService {
  constructor(
    private readonly repository: BillingRepository,
    private readonly gateway?: Pick<BillingCheckoutGateway, 'cancelSubscription'>,
  ) {}

  /**
   * Assinatura da Stripe: a Stripe cancela primeiro e o DZ23 só grava o que ela confirmou; sem confirmação, 503 e nada gravado. Repetir o
   * pedido é seguro. Sem vínculo com a Stripe (teste, cortesia, plano criado pela administração) não há cobrança a parar: encerra só aqui.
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
      const confirmed = stripeSubscriptionId
        ? await this.cancelAtProvider(stripeSubscriptionId, input.cancelAtPeriodEnd === true)
        : { ended: true };
      // Encerrada aqui não volta, e a data do encerramento é a primeira.
      if (TERMINAL_SUBSCRIPTION_STATUSES.has(current.status)) return { ended: true };
      const saved = await this.repository.updateSubscriptionStatus({
        ...scope,
        subscriptionId: input.subscriptionId,
        status: confirmed.ended ? 'canceled' : current.status,
        cancelAtPeriodEnd: !confirmed.ended,
      });
      if (!saved) throw subscriptionNotFound();
      const endsAt = confirmed.endsAt ?? current.currentPeriodEnd;
      return { ended: confirmed.ended, ...(endsAt ? { endsAt } : {}) };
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

    return {
      canceled: true,
      subscriptionId: input.subscriptionId,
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
      'Subscriptions are not reactivated locally: pay or resume it in the Stripe billing portal, or start a new checkout if it has ended.',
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

export class BillingSubscriptionError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 404) {
    super(message);
    this.name = 'BillingSubscriptionError';
  }
}

function subscriptionNotFound(): BillingSubscriptionError {
  return new BillingSubscriptionError('BILLING_SUBSCRIPTION_NOT_FOUND', 'Subscription was not found.');
}

function cancelNotConfirmed(cause?: unknown): BillingSubscriptionError {
  const error = new BillingSubscriptionError(
    'BILLING_CANCEL_NOT_CONFIRMED',
    'The payment provider did not confirm the cancellation. Nothing was changed here; try again.',
    503,
  );
  if (cause !== undefined) error.cause = cause;
  return error;
}
