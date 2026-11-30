import type { BillingRepository } from '../repositories/index.js';
import type { BillingSubscription } from '../billing.types.js';

export class SubscriptionService {
  constructor(private readonly repository: BillingRepository) {}

  async cancelSubscription(input: {
    tenantId: string;
    companyId: string;
    subscriptionId: string;
    cancelAtPeriodEnd?: boolean;
  }): Promise<{ canceled: true; subscriptionId: string }> {
    // F0-D6f (MÉDIO, Codex/Qwen da D6e): o cancelamento local grava sob a mesma trava do
    // webhook (por id Stripe) e relê o estado dentro dela; sem isso, um webhook que leu a
    // assinatura antes do cancelamento regravava o estado antigo por cima.
    const found = await this.requireSubscription(input);
    const cancel = async (): Promise<BillingSubscription | undefined> => {
      const current = await this.repository.getSubscriptionById(input);
      if (!current) return undefined;
      return this.repository.updateSubscriptionStatus({
        tenantId: input.tenantId,
        companyId: input.companyId,
        subscriptionId: input.subscriptionId,
        status: 'canceled',
      });
    };
    const subscription = found.stripeSubscriptionId
      ? await this.repository.withSubscriptionLock({ tenantId: input.tenantId, companyId: input.companyId, stripeSubscriptionId: found.stripeSubscriptionId }, cancel)
      : await cancel();
    if (!subscription || subscription.tenantId !== input.tenantId || subscription.companyId !== input.companyId) {
      throw new BillingSubscriptionError('BILLING_SUBSCRIPTION_NOT_FOUND', 'Subscription was not found.');
    }

    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: input.tenantId,
      companyId: input.companyId,
      eventType: 'subscription_canceled',
      status: 'recorded',
      metadata: {
        subscriptionId: input.subscriptionId,
        cancelAtPeriodEnd: input.cancelAtPeriodEnd === true,
      },
      createdAt: new Date().toISOString(),
    });

    return { canceled: true, subscriptionId: input.subscriptionId };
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
      throw new BillingSubscriptionError('BILLING_SUBSCRIPTION_NOT_FOUND', 'Subscription was not found.');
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
