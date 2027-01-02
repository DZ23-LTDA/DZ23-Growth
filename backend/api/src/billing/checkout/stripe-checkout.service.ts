import type {
  BillingInterval,
  BillingPlanCode,
  CheckoutSessionInput,
  CheckoutSessionResult,
  PublicCheckoutSessionInput,
  PublicCheckoutSessionResult,
} from '../billing.types.js';
import type { BillingEventRecord, BillingRepository } from '../repositories/index.js';
import type { BillingCheckoutGateway, CheckoutSessionState } from '../billing.gateway.js';
import type { PlanChangeService } from '../subscriptions/plan-change.service.js';
import type { TrialStart } from '../trial-claims/trial-claim.service.js';
import { canonicalTrialEmail } from '../trial-claims/trial-identity.js';

export interface PublicCheckoutSteps {
  /** Recusa quem já tem conta. Roda com o e-mail travado e, no teste grátis, só depois do código certo. */
  assertAllowed?(): Promise<void>;
  trial?: TrialStart;
}

type PreviousCheckout = { checkoutSessionId: string | undefined; createdAt: string | undefined };

export class StripeCheckoutService {
  constructor(
    private readonly repository: BillingRepository,
    private readonly gateway: BillingCheckoutGateway,
    private readonly planChanges?: Pick<PlanChangeService, 'assertCanSubscribe'>,
  ) {}

  /**
   * Contratação. Quem já tem assinatura viva troca de plano nela (plan-change.service.ts): outro checkout seria outra cobrança. Pelo mesmo motivo
   * só um checkout por empresa pode ser pago: um pedido por vez, e o anterior é encerrado antes de abrir outro. A trava põe os pedidos em fila;
   * quem garante é a gravação da sessão vigente (`makeCurrent`), que recusa quem perdeu a trava no meio.
   */
  async createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    const plan = await this.requirePlan(input.planCode, input.interval);
    const scope = { tenantId: input.tenantId, companyId: input.companyId };
    return this.repository.withUsageLock({ ...scope, lockKey: 'billing-checkout' }, async () => {
      await this.planChanges?.assertCanSubscribe(scope, input.interval);
      const previous = await this.closePreviousCheckout(scope);
      // A anterior pode ter sido paga, e o aviso dela concluído, entre a primeira conferência e o encerramento.
      await this.planChanges?.assertCanSubscribe(scope, input.interval);
      return this.openCheckout(input, plan.code, previous);
    });
  }

  /** Devolve a sessão anterior, já encerrada: a nova só vale se ela ainda for a vigente, e fica gravada depois dela. */
  private async closePreviousCheckout(scope: { tenantId: string; companyId: string }): Promise<PreviousCheckout> {
    const latest = await this.repository.getLatestCheckoutEvent(scope.tenantId, scope.companyId);
    const id = latest?.metadata.checkoutSessionId;
    const checkoutSessionId = typeof id === 'string' ? id : undefined;
    const paid = checkoutSessionId ? await this.endCheckout(checkoutSessionId) : undefined;
    // Paga e ainda cobrando, mas desconhecida aqui: o acesso não saiu. Outro checkout cobraria de novo.
    if (paid && !await this.repository.getSubscriptionByStripeId(paid)) {
      throw alreadyPaid('Você já pagou esta contratação e o acesso ainda não foi liberado. Use Conferir pagamento; se não resolver, fale com o suporte. Nada foi cobrado de novo.');
    }
    return { checkoutSessionId, createdAt: latest?.createdAt };
  }

  /**
   * A sessão nova só vira a vigente se a anterior, já encerrada, ainda for a gravada. Outro pedido gravou a dele antes, ou o banco não confirmou:
   * esta é encerrada na Stripe antes de responder, e o endereço dela não sai daqui. Se nem encerrar der certo, o pagamento de uma sessão que não
   * é a vigente é desfeito quando o aviso chegar (stripe-webhook.service.ts).
   */
  private async makeCurrent(checkoutSessionId: string, event: BillingEventRecord, previous: string | undefined): Promise<void> {
    const end = () => this.gateway.expireCheckoutSession?.(checkoutSessionId).catch(() => undefined);
    const current = await this.repository.recordCurrentCheckout(event, previous).catch(async (error: unknown) => { await end(); throw error; });
    if (current) return;
    await end();
    throw new BillingCheckoutError('BILLING_CHECKOUT_REPLACED', 'Outro pedido desta contratação foi aberto ao mesmo tempo. Nada foi cobrado. Continue na outra janela ou tente de novo aqui.', 409);
  }

  /** Encerra a sessão ainda aberta. Se já foi paga, devolve a assinatura que ela deixou cobrando. */
  private async endCheckout(checkoutSessionId: string): Promise<string | undefined> {
    const { gateway } = this;
    if (!gateway.retrieveCheckoutSession || !gateway.expireCheckoutSession) return undefined;
    const read = () => confirmed(gateway.retrieveCheckoutSession!(checkoutSessionId, checkoutSessionId));
    let session = await read();
    if (session?.status === 'open') {
      try {
        await gateway.expireCheckoutSession(checkoutSessionId);
        return undefined;
      } catch {
        // Pode ter sido paga ou vencido neste instante: a releitura diz.
        session = await read();
        if (session?.status === 'open') throw notConfirmed();
      }
    }
    return subscriptionLeftBy(session);
  }

  private async openCheckout(input: CheckoutSessionInput, planCode: BillingPlanCode, previous: PreviousCheckout): Promise<CheckoutSessionResult> {
    const result = await opened(this.gateway.createCheckoutSession(input));
    await this.makeCurrent(result.checkoutSessionId, {
      id: crypto.randomUUID(),
      tenantId: input.tenantId,
      companyId: input.companyId,
      eventType: 'checkout_session_created',
      status: 'recorded',
      metadata: {
        planCode,
        interval: input.interval,
        checkoutSessionId: result.checkoutSessionId,
        provider: result.provider,
        ...(result.providerCorrelationId ? { providerCorrelationId: result.providerCorrelationId } : {}),
        checkoutType: 'authenticated',
      },
      createdAt: after(previous.createdAt),
    }, previous.checkoutSessionId);
    return result;
  }

  /**
   * Contratação pelo site, antes de existir conta. A mesma regra, por caixa de e-mail: um pedido por vez, o anterior é encerrado antes de abrir
   * outro, e quem já pagou espera a conta nascer. No teste grátis, a reserva só muda de sessão depois que a anterior não pode mais ser concluída,
   * e a sessão nova só é entregue com a reserva ligada a ela.
   */
  async createPublicCheckoutSession(input: PublicCheckoutSessionInput, steps: PublicCheckoutSteps = {}): Promise<PublicCheckoutSessionResult> {
    const plan = await this.requirePlan(input.planCode, input.interval);
    return this.repository.withUsageLock({ tenantId: 'public_checkout', companyId: canonicalTrialEmail(input.ownerEmail), lockKey: 'billing-checkout' }, async () => {
      const { trial } = steps;
      await trial?.confirm();
      await steps.assertAllowed?.();
      const latest = await this.repository.getLatestPublicCheckout(input.ownerEmail);
      for (const previous of new Set([...(latest ? [latest.checkoutSessionId] : []), ...(await trial?.heldCheckouts() ?? [])])) {
        if (await this.endCheckout(previous)) throw alreadyPaid(PUBLIC_ALREADY_PAID);
      }
      const open = () => this.openPublicCheckout(input, plan.code, latest);
      return trial ? this.openTrialCheckout(trial, open) : open();
    });
  }

  /** Falhou no meio: a sessão aberta é encerrada e a reserva é solta. Se nem isso tiver resposta, ninguém conclui a sessão: o endereço não saiu daqui. */
  private async openTrialCheckout(trial: TrialStart, open: () => Promise<PublicCheckoutSessionResult>): Promise<PublicCheckoutSessionResult> {
    let session: PublicCheckoutSessionResult | undefined;
    try {
      await trial.reserve();
      session = await open();
      await trial.bind(session.checkoutSessionId);
      return session;
    } catch (error) {
      if (session) await this.gateway.expireCheckoutSession?.(session.checkoutSessionId).catch(() => undefined);
      await trial.release().catch(() => undefined);
      throw error;
    }
  }

  private async openPublicCheckout(input: PublicCheckoutSessionInput, planCode: BillingPlanCode, previous?: PreviousCheckout): Promise<PublicCheckoutSessionResult> {
    const result = await opened(this.gateway.createPublicCheckoutSession(input));
    await this.makeCurrent(result.checkoutSessionId, {
      id: crypto.randomUUID(),
      tenantId: 'public_checkout',
      eventType: 'public_checkout_session_created',
      status: 'recorded',
      metadata: {
        planCode,
        interval: input.interval,
        checkoutSessionId: result.checkoutSessionId,
        provider: result.provider,
        ...(result.providerCorrelationId ? { providerCorrelationId: result.providerCorrelationId } : {}),
        checkoutType: 'tenant_provisioning',
        ownerEmail: input.ownerEmail,
        ownerName: input.ownerName,
        companyName: input.companyName,
        tenantSlug: input.tenantSlug,
        companySlug: input.companySlug,
        termsAcceptedAt: input.termsAcceptedAt,
        termsVersion: input.termsVersion,
        privacyAcceptedAt: input.privacyAcceptedAt,
        privacyVersion: input.privacyVersion,
        ...(input.consentReceivedAt ? { consentReceivedAt: input.consentReceivedAt } : {}),
        ...(input.phone ? { phone: input.phone } : {}),
      },
      createdAt: after(previous?.createdAt),
    }, previous?.checkoutSessionId);
    return result;
  }

  private async requirePlan(code: BillingPlanCode, _interval: BillingInterval) {
    const plan = await this.repository.getPlanByCode(code);

    if (!plan || plan.status !== 'active') {
      throw new BillingCheckoutError('BILLING_PLAN_UNAVAILABLE', 'Este plano não está disponível.');
    }

    return plan;
  }
}

export class BillingCheckoutError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'BillingCheckoutError';
  }
}

const PUBLIC_ALREADY_PAID = 'Esta contratação já foi concluída e a conta está sendo criada. Espere alguns minutos e confira o seu e-mail; '
  + 'se não chegar, fale com o suporte. Nada foi cobrado de novo.';
const alreadyPaid = (message: string) => new BillingCheckoutError('BILLING_CHECKOUT_ALREADY_PAID', message, 409);

/** A assinatura que a sessão concluída deixou cobrando. */
function subscriptionLeftBy(session: CheckoutSessionState | undefined): string | undefined {
  return session?.status === 'complete' && session.charging ? session.stripeSubscriptionId : undefined;
}

/** Duas no mesmo milissegundo, ou relógios diferentes entre servidores: a mais nova é sempre a última gravada. */
const after = (previousAt: string | undefined) => new Date(Math.max(Date.now(), previousAt ? Date.parse(previousAt) + 1 : 0)).toISOString();

const notConfirmed = () => new BillingCheckoutError('BILLING_CHECKOUT_NOT_CONFIRMED',
  'O provedor de pagamento não respondeu. Nada foi cobrado; tente de novo em alguns minutos.', 503);

async function confirmed<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch {
    throw notConfirmed();
  }
}

/** Sem resposta, ninguém recebeu o endereço da sessão: nada pode ser pago nela. */
async function opened<T>(session: Promise<T>): Promise<T> {
  try {
    return await session;
  } catch (error) {
    throw (error as { type?: unknown } | undefined)?.type === 'StripeConnectionError' ? notConfirmed() : error;
  }
}
