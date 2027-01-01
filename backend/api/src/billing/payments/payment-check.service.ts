import { StripeWebhookError } from '../webhooks/stripe-webhook.service.js';

import type { BillingCheckoutGateway } from '../billing.gateway.js';
import type { BillingRepository } from '../repositories/index.js';
import type { PlanChangeService } from '../subscriptions/plan-change.service.js';
import type { StripeWebhookService } from '../webhooks/stripe-webhook.service.js';

type Scope = { tenantId: string; companyId: string };
/** `reconciled`: a conferência mudou alguma coisa aqui. */
export type PaymentCheckResult = { reconciled: boolean; paymentStatus: 'paid' | 'pending' | 'expired' | 'not_found' };

/**
 * "Conferir pagamento": pergunta à Stripe em vez de esperar o aviso dela, que pode ter se perdido. Com assinatura, aplica as devoluções e
 * contestações que faltam aqui e relê plano, período e situação; sem, relê o último checkout e, se foi pago, libera o acesso pelo mesmo caminho do aviso. A rotina chama o mesmo. Pode repetir.
 */
export class PaymentCheckService {
  constructor(
    private readonly repository: BillingRepository,
    private readonly gateway: Pick<BillingCheckoutGateway, 'retrieveCheckoutSession'>,
    private readonly plans: Pick<PlanChangeService, 'refresh'>,
    private readonly webhooks: Pick<StripeWebhookService, 'releaseCheckoutSession' | 'applyMissingReversals'>,
  ) {}

  async check(scope: Scope, audit: { requestId?: string; actorId?: string } = {}): Promise<PaymentCheckResult> {
    const reversed = await this.webhooks.applyMissingReversals(scope);
    const read = await this.plans.refresh(scope, { withStatus: true });
    const reconciled = reversed || Boolean(read?.changed);
    if (read?.state.pending) return { reconciled, paymentStatus: 'pending' };
    const status = read?.state.status;
    if (status === 'active' || status === 'trialing' || read?.right?.valid) return { reconciled, paymentStatus: 'paid' };
    if (status === 'past_due' || status === 'unpaid' || status === 'incomplete' || status === 'paused') return { reconciled, paymentStatus: 'pending' };
    const checkout = await this.checkLastCheckout(scope, audit);
    return { ...checkout, reconciled: checkout.reconciled || reconciled };
  }

  private async checkLastCheckout(scope: Scope, audit: { requestId?: string; actorId?: string }): Promise<PaymentCheckResult> {
    const id = (await this.repository.getLatestCheckoutEvent(scope.tenantId, scope.companyId))?.metadata.checkoutSessionId;
    if (typeof id !== 'string' || !this.gateway.retrieveCheckoutSession) return { reconciled: false, paymentStatus: 'not_found' };
    let session;
    try {
      session = await this.gateway.retrieveCheckoutSession(id, id);
    } catch {
      throw new StripeWebhookError('BILLING_PAYMENT_CHECK_UNAVAILABLE', 'O provedor de pagamento não respondeu. Tente de novo em alguns minutos.', 503);
    }
    if (session?.status === 'open') return { reconciled: false, paymentStatus: 'pending' };
    if (session?.status === 'expired') return { reconciled: false, paymentStatus: 'expired' };
    // Já conhecida aqui (a licença foi lida acima), devolvida ou encerrada na Stripe: não há acesso a liberar.
    if (!session?.paid || !session.charging || session.refunded || !session.stripeSubscriptionId) return { reconciled: false, paymentStatus: 'not_found' };
    if (await this.repository.getSubscriptionByStripeId(session.stripeSubscriptionId)) return { reconciled: false, paymentStatus: 'not_found' };
    const { released } = await this.webhooks.releaseCheckoutSession(id, audit);
    return { reconciled: released, paymentStatus: released ? 'paid' : 'pending' };
  }
}
