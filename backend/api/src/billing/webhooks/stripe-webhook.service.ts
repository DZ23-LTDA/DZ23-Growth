import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import type {
  BillingInterval,
  BillingPlanCode,
  BillingSubscription,
  StripeWebhookInput,
  StripeWebhookResult,
  SubscriptionStatus,
} from '../billing.types.js';
import { TRIAL_DAYS } from '../../../../shared/src/plan-matrix.js';
import { trialLongerThanPlan } from '../provisioning/provisioning.service.js';
import { BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT, BillingSubscriptionStripeIdConflictError } from '../repositories/billing.repository.js';
import { PLAN_DIFFERENCE, disputeBlocks, disputeSettled, paymentLostForGood, paymentReversedAt } from '../payment-movements.js';
import { planOfPrice } from '../subscriptions/plan-change.policy.js';
import { RESTRICTION, TERMINAL_SUBSCRIPTION_STATUSES, initialSubscriptionStatus } from '../subscription-marker.js';
import {
  invoicePeriodEnd,
  invoiceSubscriptionId,
  stripeSubscriptionSnapshot,
  subscriptionStatusFromStripe,
} from '../stripe-subscription-snapshot.js';
import { STRIPE_API_VERSION } from '../stripe-api-version.js';
import { CHECKOUT_NOT_CURRENT, PAYMENT_WITHOUT_SUBSCRIPTION } from './pending-billing-notices.js';

import type { BillingProvisioningService } from '../provisioning/index.js';
import type { StripeSubscriptionSnapshot } from '../stripe-subscription-snapshot.js';
import type { PaymentMovement } from '../payment-movements.js';
import type { BillingCheckoutGateway, CheckoutEventState, ResolvedPaymentSubscription } from '../billing.gateway.js';
import type { PlanChangeService } from '../subscriptions/plan-change.service.js';
import type { BillingEventRecord, BillingRepository, PaymentClosure, PaymentReleaseTrail, SubscriptionTombstone, WebhookEventCompletion, WebhookEventRecord } from '../repositories/index.js';
import type { AnalyticsService } from '../../analytics/index.js';

/** Avisos que o servidor trata; o endpoint da Stripe precisa mandar todos (scripts/verificar-avisos-stripe.ts confere). */
export const STRIPE_WEBHOOK_EVENT_TYPES = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  // A troca que esperava pagamento entrou (paga pelo link, por exemplo) ou perdeu o prazo.
  'customer.subscription.pending_update_applied',
  'customer.subscription.pending_update_expired',
  'invoice.paid',
  'invoice.payment_failed',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'customer.updated',
  'customer.deleted',
  // O dinheiro voltou (ou pode voltar) para o cliente.
  'charge.refunded',
  'refund.failed',
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
  'charge.dispute.funds_withdrawn',
  'charge.dispute.funds_reinstated',
] as const;
const allowedWebhookTypes: ReadonlySet<string> = new Set(STRIPE_WEBHOOK_EVENT_TYPES);

/**
 * Grava tenant e empresa de volta no metadata da assinatura Stripe criada pelo
 * checkout público (D6b). É só conveniência para quem lê a Stripe: o webhook
 * resolve o escopo pelo id da assinatura, nunca pelo metadata.
 */
export type StripeSubscriptionScopeWriter = {
  tagSubscriptionScope(input: { stripeSubscriptionId: string; tenantId: string; companyId: string }): Promise<void>;
};

/** Lê a assinatura na Stripe (F0-D6c): status, preço, fim do teste e período atual. */
export type StripeSubscriptionReader = {
  retrieveSubscriptionSnapshot(stripeSubscriptionId: string, options?: { locked?: boolean }): Promise<StripeSubscriptionSnapshot>;
};

/** De qual assinatura e fatura é um pagamento estornado ou contestado. */
export type StripePaymentResolver = {
  resolvePaymentSubscription(payment: { paymentIntentId?: string; chargeId?: string }): Promise<ResolvedPaymentSubscription | undefined>;
  stopSubscriptionRenewal?(stripeSubscriptionId: string): Promise<void>;
  resumeSubscriptionRenewal?(stripeSubscriptionId: string): Promise<boolean>;
  listMissingReversals?(stripeSubscriptionIds: readonly string[], known: readonly PaymentMovement[]): Promise<string[]>;
};

/** Relê na Stripe um checkout que falhou aqui: o aviso como foi enviado e como o pagamento e a assinatura estão agora. */
export type StripeCheckoutReader = Pick<BillingCheckoutGateway, 'retrieveCheckoutSession'> & {
  retrieveCheckoutEvent(stripeEventId: string, checkoutSessionId?: string): Promise<CheckoutEventState | undefined>;
} & Pick<BillingCheckoutGateway, 'undoCheckout'>;

/** Plano da assinatura conforme a Stripe: releitura, devolução só da diferença e a conferência de que não há outra viva. */
export type SubscriptionPlanKeeper = Pick<PlanChangeService, 'sync' | 'syncOthers' | 'countsPaidTime' | 'expectResume' | 'mayRenew' | 'hasOtherLiveSubscription'>;
/** Lê um aviso na própria Stripe, pelo código dele. undefined = a Stripe não tem mais o aviso. */
export type StripeEventReader = { retrieveEvent(stripeEventId: string): Promise<unknown> };

type WebhookScope = { tenantId: string; companyId: string };
type ReleaseAudit = { requestId?: string; actorId?: string };
export type CheckoutReleaseResult = { released: boolean; reasonCode?: string };

const RELEASE_REFUSALS = {
  BILLING_RELEASE_EVENT_NOT_FOUND: 'Este pagamento não está mais disponível para liberar de novo por aqui. Confira no painel da Stripe.',
  BILLING_RELEASE_NOT_PAID: 'A Stripe não confirma este pagamento. Nada foi liberado.',
  BILLING_RELEASE_SUBSCRIPTION_ENDED: 'A assinatura deste pagamento já terminou na Stripe. Nada foi liberado.',
  BILLING_RELEASE_PAYMENT_REVERSED: 'Este pagamento foi devolvido ou contestado. Nada foi liberado.',
  BILLING_RELEASE_OTHER_SUBSCRIPTION: 'Esta empresa já tem outra assinatura ativa; liberar esta deixaria duas cobrando. Cancele e devolva este pagamento na Stripe e depois encerre o caso aqui.',
  BILLING_RELEASE_ALREADY_CLOSED: 'Este caso já foi encerrado.',
  BILLING_CLOSE_STILL_CHARGING: 'A assinatura deste pagamento ainda cobra o cliente. Cancele na Stripe antes de encerrar o caso.',
  BILLING_CLOSE_NOT_REFUNDED: 'A Stripe não confirma a devolução deste pagamento.',
  BILLING_CLOSE_NOT_FOUND: 'A Stripe não mostra mais este pagamento, então não dá para saber se a assinatura ainda cobra. Confira no painel da Stripe; o caso continua na lista.',
} as const;
const releaseRefusal = (code: keyof typeof RELEASE_REFUSALS) => new StripeWebhookError(code, RELEASE_REFUSALS[code], 409);
const releaseInProgress = () => new StripeWebhookError('BILLING_RELEASE_IN_PROGRESS', 'Este pagamento já está sendo liberado. Aguarde um instante e atualize a página.', 409);

/**
 * F0-D6f: validade da reserva de um evento em processamento. Se o processo cair no meio, o
 * evento volta a poder ser processado depois disso (a Stripe reenvia por até 3 dias).
 */
export const WEBHOOK_CLAIM_STALE_AFTER_SECONDS = 10 * 60;
/**
 * A mesma validade quando é uma pessoa (ou a rotina) liberando um pagamento: outra tentativa assume depois de 1 minuto. Pode ser curta porque a
 * liberação não repete o que já foi criado e grava com a assinatura travada; se a primeira ainda estiver viva, ela perde a reserva e não conclui.
 */
export const RELEASE_CLAIM_STALE_AFTER_SECONDS = 60;

export class StripeWebhookService {
  constructor(
    private readonly repository: BillingRepository,
    private readonly webhookSecret?: string,
    private readonly provisioning?: BillingProvisioningService,
    private analytics?: AnalyticsService,
    private readonly scopeWriter?: StripeSubscriptionScopeWriter,
    private readonly subscriptionReader?: StripeSubscriptionReader,
    private readonly paymentResolver?: StripePaymentResolver,
    private readonly checkoutReader?: StripeCheckoutReader,
    private readonly plans?: SubscriptionPlanKeeper,
    private readonly eventReader?: StripeEventReader,
  ) {}

  setAnalytics(analytics: AnalyticsService): void {
    this.analytics = analytics;
  }

  async process(input: StripeWebhookInput): Promise<StripeWebhookResult> {
    const rawBody = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(input.rawBody);
    const verification = verifyStripeSignature({
      payload: rawBody,
      signatureHeader: input.signatureHeader,
      secret: this.webhookSecret,
    });

    if (!verification.valid) {
      throw new StripeWebhookError(verification.code, 'Stripe webhook signature is invalid.', 400);
    }

    return this.processVerified(rawBody, input.receivedAt);
  }

  /**
   * Processa de novo um aviso que ficou sem conclusão. O aviso é lido na própria Stripe (nada vem de quem pediu além do código) e segue o
   * mesmo caminho e a mesma reserva do recebimento: duas repetições, ou a repetição junto com o reenvio da Stripe, aplicam uma vez só.
   */
  async reprocess(stripeEventId: string): Promise<StripeWebhookResult> {
    if (!this.eventReader) throw new StripeWebhookError('STRIPE_EVENT_READER_UNAVAILABLE', 'Stripe event reader is not configured.', 503);
    const event = await this.eventReader.retrieveEvent(stripeEventId) as { id?: unknown; type?: unknown; api_version?: unknown } | undefined;
    if (!event) throw new StripeWebhookError('STRIPE_EVENT_NOT_AVAILABLE', 'Stripe no longer has this event.', 409);
    if (event.id !== stripeEventId) throw new StripeWebhookError('STRIPE_EVENT_MISMATCH', 'Stripe answered with another event.', 502);
    // O checkout pago sem acesso tem caminho próprio (releaseCheckout), que confere o pagamento, a devolução e a outra assinatura antes de liberar.
    if (event.type === 'checkout.session.completed') throw releaseRefusal('BILLING_RELEASE_EVENT_NOT_FOUND');
    // O aviso lido vem no formato da versão em que nasceu; interpretado no formato errado, ele seria dado como concluído sem efeito.
    if (event.api_version !== STRIPE_API_VERSION) {
      throw new StripeWebhookError('STRIPE_EVENT_OTHER_VERSION', 'Stripe event was created in another API version; resend it from the Stripe dashboard.', 409);
    }
    return this.processVerified(Buffer.from(JSON.stringify(event)));
  }

  private async processVerified(rawBody: Buffer, receivedAt?: Date): Promise<StripeWebhookResult> {
    const parsed = parseWebhookPayload(rawBody);
    // `account` só vem em aviso de conta conectada (Connect), que tem endereço e segredo próprios. Aqui é a
    // assinatura do DZ23: aviso de outra conta não paga, não estorna e não cancela nada.
    const refused = parsed.account
      ? 'STRIPE_WEBHOOK_OTHER_ACCOUNT'
      : allowedWebhookTypes.has(parsed.type) ? undefined : 'STRIPE_WEBHOOK_UNSUPPORTED_EVENT';
    if (refused) {
      await this.recordWebhookFailure(parsed, rawBody, refused, receivedAt);
      return {
        processed: false,
        duplicate: false,
        eventId: parsed.id,
        eventType: parsed.type,
        status: 'failed',
        reasonCode: refused,
      };
    }

    // F0-D6f (MÉDIO, Codex/Qwen da D6e): reserva atômica do evento antes de aplicar. Ler e
    // depois gravar deixava duas entregas simultâneas do mesmo evento processarem as duas
    // (trilha webhook_processed duplicada). Só quem reserva processa; a outra entrega recebe
    // 409 e a Stripe reenvia (aí já é duplicata).
    const payloadHash = createHash('sha256').update(rawBody).digest('hex');
    const claim = await this.repository.claimWebhookEvent({
      stripeEventId: parsed.id,
      eventType: parsed.type,
      payloadHash,
      now: new Date(),
      staleAfterSeconds: WEBHOOK_CLAIM_STALE_AFTER_SECONDS,
      ...checkoutSessionOf(parsed),
    });
    if (!claim.claimed) {
      const existing = claim.existing;
      if (existing && existing.status !== 'received') {
        const processed = existing.status === 'processed' || existing.status === 'duplicate';
        await this.recordTrail(parsed, 'webhook_duplicate', await this.resolveScope(parsed));
        return {
          processed,
          duplicate: true,
          eventId: parsed.id,
          eventType: parsed.type,
          status: processed ? 'duplicate' : 'failed',
          ...(existing.errorCode ? { reasonCode: existing.errorCode } : {}),
        };
      }
      throw new StripeWebhookError('STRIPE_WEBHOOK_EVENT_IN_PROGRESS', 'Stripe webhook event is already being processed; retry later.', 409);
    }

    return this.settleClaimed(parsed, { token: claim.token, payloadHash, receivedAt });
  }

  /**
   * "Liberar de novo" (administração master): o checkout foi pago, mas o acesso não saiu. Relê o aviso, o pagamento e a assinatura na Stripe e
   * reprocessa pelo MESMO caminho do aviso, que não repete o que já foi criado. Só um pedido por vez reserva o evento; o outro recebe 409.
   */
  async releaseCheckout(stripeEventId: string, audit: ReleaseAudit = {}): Promise<CheckoutReleaseResult> {
    const previous = await this.repository.getWebhookEvent(stripeEventId);
    if (previous?.eventType !== 'checkout.session.completed') throw releaseRefusal('BILLING_RELEASE_EVENT_NOT_FOUND');
    if (previous.status === 'processed') return { released: true };
    if (previous.resolution) throw releaseRefusal('BILLING_RELEASE_ALREADY_CLOSED');
    return this.release(previous, () => this.readCheckout(stripeEventId, previous.checkoutSessionId), audit);
  }

  /**
   * O mesmo, partindo da sessão: o cliente (ou a rotina) confere o pagamento e o aviso não chegou ou falhou. O registro leva um id próprio da
   * sessão; se o aviso da Stripe chegar depois, encontra a assinatura já criada.
   */
  async releaseCheckoutSession(checkoutSessionId: string, audit: ReleaseAudit = {}): Promise<CheckoutReleaseResult> {
    const stripeEventId = `evt_dz23_${checkoutSessionId}`;
    const known = await this.repository.getWebhookEvent(stripeEventId);
    if (known?.status === 'processed') return { released: true };
    if (known?.resolution) throw releaseRefusal('BILLING_RELEASE_ALREADY_CLOSED');
    const previous = known ?? {
      id: '', stripeEventId, eventType: 'checkout.session.completed', status: 'received' as const, checkoutSessionId, createdAt: new Date().toISOString(),
      payloadHash: createHash('sha256').update(checkoutSessionId).digest('hex'),
    };
    return this.release(previous, () => this.readCheckoutSession(checkoutSessionId, stripeEventId), audit);
  }

  /**
   * Encerra um pagamento sem acesso que não vai ser liberado: devolvido (a Stripe confirma) ou por outro motivo, escrito. Só quando a assinatura
   * não cobra mais. Sem isto ele continua na lista, sem prazo.
   */
  async closeUnreleasedPayment(stripeEventId: string, input: { outcome: PaymentClosure; reason: string }, audit: Required<ReleaseAudit>): Promise<void> {
    const event = await this.repository.getWebhookEvent(stripeEventId);
    if (event?.eventType !== 'checkout.session.completed' || event.status === 'processed') throw releaseRefusal('BILLING_RELEASE_EVENT_NOT_FOUND');
    if (event.resolution) throw releaseRefusal('BILLING_RELEASE_ALREADY_CLOSED');
    const read = await this.readCheckout(stripeEventId, event.checkoutSessionId);
    if (!read) throw releaseRefusal('BILLING_CLOSE_NOT_FOUND');
    if (read.charging) throw releaseRefusal('BILLING_CLOSE_STILL_CHARGING');
    if (input.outcome === 'refunded' && !read.refunded) throw releaseRefusal('BILLING_CLOSE_NOT_REFUNDED');
    const trail = await this.releaseTrail(stripeEventId, parseWebhookPayload(Buffer.from(read.payload)), audit, input.outcome, input.reason);
    const closed = await this.repository.closeUnreleasedPayment({ stripeEventId, resolution: input.outcome, reason: input.reason, actorId: audit.actorId, trail });
    if (!closed) throw releaseRefusal('BILLING_RELEASE_ALREADY_CLOSED');
  }

  private async release(previous: WebhookEventRecord, reading: () => Promise<CheckoutEventState | undefined>, audit: ReleaseAudit): Promise<CheckoutReleaseResult> {
    const { stripeEventId } = previous;
    let event: ParsedStripeWebhookPayload | undefined;
    try {
      const read = await reading();
      event = read && parseWebhookPayload(Buffer.from(read.payload));
      if (!read || !event || event.id !== stripeEventId || event.type !== previous.eventType || event.account) throw releaseRefusal('BILLING_RELEASE_EVENT_NOT_FOUND');
      if (!read.paid) throw releaseRefusal('BILLING_RELEASE_NOT_PAID');
      if (!read.subscriptionStatus || TERMINAL_SUBSCRIPTION_STATUSES.has(read.subscriptionStatus)) throw releaseRefusal('BILLING_RELEASE_SUBSCRIPTION_ENDED');
      if (read.refunded || (event.stripeSubscriptionId && paymentReversedAt(await this.repository.listPaymentMovements(event.stripeSubscriptionId)))) {
        throw releaseRefusal('BILLING_RELEASE_PAYMENT_REVERSED');
      }
      const scope = attemptedScope(event);
      if (scope && event.stripeSubscriptionId && await this.otherSubscription(scope, event.stripeSubscriptionId)) {
        throw releaseRefusal('BILLING_RELEASE_OTHER_SUBSCRIPTION');
      }
      const claim = await this.repository.claimWebhookEvent({
        stripeEventId, eventType: event.type, payloadHash: previous.payloadHash, now: new Date(),
        staleAfterSeconds: RELEASE_CLAIM_STALE_AFTER_SECONDS, retryFailed: true, ...checkoutSessionOf(event),
        trail: { ...await this.releaseTrail(stripeEventId, event, audit, 'started'), eventType: 'payment_release_started' },
      });
      if (!claim.claimed) {
        if (claim.existing?.status === 'processed') return { released: true };
        if (claim.existing?.resolution) throw releaseRefusal('BILLING_RELEASE_ALREADY_CLOSED');
        throw releaseInProgress();
      }
      const trail = (outcome: string) => this.releaseTrail(stripeEventId, event, audit, outcome);
      const result = await this.settleClaimed(event, { token: claim.token, payloadHash: previous.payloadHash, previous, trail });
      if (result.duplicate) throw releaseInProgress();
      return { released: result.processed, ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}) };
    } catch (error) {
      // Nada foi liberado: o motivo da recusa vale mais que a falha em registrá-la.
      await this.releaseTrail(stripeEventId, event, audit, error instanceof StripeWebhookError ? error.code : 'interrupted')
        .then((trail) => this.repository.recordPaymentRelease(trail)).catch(() => undefined);
      throw error;
    }
  }

  private readCheckout(stripeEventId: string, checkoutSessionId?: string): Promise<CheckoutEventState | undefined> {
    return this.confirmed(this.checkoutReader?.retrieveCheckoutEvent(stripeEventId, checkoutSessionId));
  }

  private readCheckoutSession(checkoutSessionId: string, stripeEventId: string): Promise<CheckoutEventState | undefined> {
    return this.confirmed(this.checkoutReader?.retrieveCheckoutSession?.(checkoutSessionId, stripeEventId));
  }

  private async otherSubscription(scope: WebhookScope, stripeSubscriptionId: string): Promise<boolean> {
    return Boolean(this.plans && await this.confirmed(this.plans.hasOtherLiveSubscription(scope, stripeSubscriptionId)));
  }

  private async confirmed<T>(answer: Promise<T> | undefined): Promise<T> {
    try {
      if (answer) return await answer;
    } catch {
      // A causa fica no 503 abaixo: nada foi feito, e o pedido pode ser repetido.
    }
    throw new StripeWebhookError('BILLING_RELEASE_NOT_CONFIRMED', 'A Stripe não respondeu. Nada foi feito; tente de novo em alguns minutos.', 503);
  }

  /**
   * Quem pediu para liberar ou encerrar e o que aconteceu. Entra na mesma transação do efeito: sem a trilha, não há efeito. O pagamento sem acesso
   * ainda não tem assinatura aqui; a empresa vem da sessão que o próprio servidor criou.
   */
  private async releaseTrail(stripeEventId: string, event: ParsedStripeWebhookPayload | undefined, audit: ReleaseAudit, outcome: string, reason?: string): Promise<PaymentReleaseTrail> {
    const scope = event && (await this.resolveScope(event) ?? attemptedScope(event));
    return {
      id: crypto.randomUUID(),
      tenantId: scope?.tenantId ?? 'unknown',
      ...(scope ? { companyId: scope.companyId } : {}),
      eventType: 'payment_release_requested',
      status: 'recorded',
      metadata: { stripeEventId, outcome, ...(reason ? { reason } : {}), ...(audit.actorId ? { actorId: audit.actorId } : {}), ...(audit.requestId ? { requestId: audit.requestId } : {}) },
      createdAt: new Date().toISOString(),
    };
  }

  /** Aplica o evento já reservado e conclui a reserva. `previous`: numa nova tentativa interrompida, o aviso volta a "falhou" e segue na lista. */
  private async settleClaimed(
    parsed: ParsedStripeWebhookPayload,
    input: { token: string; payloadHash: string; receivedAt?: Date | undefined; previous?: WebhookEventRecord; trail?: (outcome: string) => Promise<PaymentReleaseTrail> },
  ): Promise<StripeWebhookResult> {
    const { token, payloadHash } = input;
    // F0-D6g (auditorias da D6f): a reserva termina sempre aqui. Concluída (processed/failed)
    // só se ainda é deste processo (token); qualquer erro antes de concluir — inclusive ao
    // gravar a conclusão — libera a reserva no finally (sem ficar presa até vencer).
    let settled = false;
    try {
      const applied = await this.applyBillingStateSafely(parsed);
      const record = {
        id: crypto.randomUUID(),
        stripeEventId: parsed.id,
        eventType: parsed.type,
        payloadHash,
        processedAt: new Date().toISOString(),
        createdAt: input.receivedAt?.toISOString() ?? new Date().toISOString(),
      };
      if ('error' in applied) {
        // Estorno sem ligação com assinatura: pode ser de outro produto da mesma conta ou uma ligação que ainda não apareceu. Fica pendente
        // para a administração master conferir, e o reenvio pela Stripe processa de novo (evento 'failed' não seria mais processado).
        const pending = applied.error === PAYMENT_WITHOUT_SUBSCRIPTION;
        const concluded = await this.concludeClaim({
          token, record: { ...record, status: pending ? 'received' : 'failed', errorCode: applied.error }, ...(input.trail ? { trail: await input.trail(applied.error) } : {}),
        });
        settled = true;
        if (!concluded) return claimLostResult(parsed);
        await this.recordFailureTrail(parsed, applied.error);
        return {
          processed: false,
          duplicate: false,
          eventId: parsed.id,
          eventType: parsed.type,
          status: 'failed',
          reasonCode: applied.error,
        };
      }

      const concluded = await this.concludeClaim({ token, record: { ...record, status: 'processed' }, ...(input.trail ? { trail: await input.trail('released') } : {}) });
      settled = true;
      if (!concluded) return claimLostResult(parsed);
      await this.recordTrail(parsed, 'webhook_processed', applied.scope);
      this.captureAnalytics(parsed, applied.scope);

      return {
        processed: true,
        duplicate: false,
        eventId: parsed.id,
        eventType: parsed.type,
        status: 'processed',
      };
    } finally {
      // 503, erro inesperado ou falha ao concluir: libera para o reenvio da Stripe processar.
      if (!settled) await this.releaseClaim(parsed.id, token, input.previous);
    }
  }

  /**
   * F0-D6g: grava o resultado só se a reserva ainda é deste processo. false = a reserva venceu
   * (processo lento) e outro processo retomou o evento: não conclui de novo nem duplica a trilha.
   */
  private concludeClaim(input: WebhookEventCompletion): Promise<boolean> {
    return this.repository.completeWebhookEvent(input);
  }

  /** Liberar a reserva não pode esconder o erro original; se falhar, a reserva vence sozinha. */
  private async releaseClaim(stripeEventId: string, token: string, previous?: WebhookEventRecord): Promise<void> {
    try {
      if (previous?.status === 'failed' && await this.concludeClaim({ token, record: { ...previous, status: 'failed' } })) return;
      await this.repository.releaseWebhookEventClaim(stripeEventId, token);
    } catch {
      // Sem liberar, o evento volta a ser processável quando a reserva vencer.
    }
  }

  /**
   * F0-D6c (Qwen D6b): a trilha vai para o escopo da assinatura achada pelo id
   * Stripe, nunca para o tenant do metadata (que pode faltar ou ser forjado).
   */
  private async recordTrail(
    event: ParsedStripeWebhookPayload,
    eventType: 'webhook_processed' | 'webhook_duplicate',
    scope: WebhookScope | undefined,
  ): Promise<void> {
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: scope?.tenantId ?? 'unknown',
      ...(scope ? { companyId: scope.companyId } : {}),
      eventType,
      status: 'processed',
      metadata: webhookEventMetadata(event),
      createdAt: new Date().toISOString(),
    });
  }

  /** Escopo do evento pelo id da assinatura Stripe (sem aplicar nada). */
  private async resolveScope(event: ParsedStripeWebhookPayload): Promise<WebhookScope | undefined> {
    if (!event.stripeSubscriptionId) return undefined;
    try {
      const subscription = await this.repository.getSubscriptionByStripeId(event.stripeSubscriptionId);
      return subscription ? { tenantId: subscription.tenantId, companyId: subscription.companyId } : undefined;
    } catch {
      // Só para a trilha: sem escopo, o registro vai como 'unknown'.
      return undefined;
    }
  }

  /**
   * Emite analytics só daqui: este ponto só é alcançado depois da assinatura
   * verificada, do evento não ser duplicata e do estado de cobrança ter sido
   * aplicado com sucesso. É o que autoriza chamar o pagamento de confirmado.
   *
   * O `dedupeKey` é o id do evento Stripe. Se a Stripe reentregar o mesmo
   * evento e ele escapar da checagem de duplicata, o PostHog ainda colapsa os
   * dois pelo `$insert_id` — retry não infla receita medida.
   *
   * F0-D6c: a identidade é o escopo resolvido pelo id da assinatura, não o metadata.
   */
  private captureAnalytics(event: ParsedStripeWebhookPayload, scope: WebhookScope | undefined): void {
    if (!this.analytics || !scope) {
      return;
    }

    const identity = { tenantId: scope.tenantId, companyId: scope.companyId };
    const common = {
      ...(event.planCode ? { plan_code: event.planCode } : {}),
      ...(event.checkoutSessionId ? { checkout_session_id: event.checkoutSessionId } : {}),
      billing_provider: 'stripe',
    };
    const emit = (name: 'tenant_provisioned' | 'payment_confirmed' | 'subscription_activated' | 'subscription_cancelled'): void => {
      this.analytics?.capture({
        name,
        identity,
        properties: common,
        dedupeKey: `stripe:${event.id}:${name}`,
      });
    };

    if (event.type === 'checkout.session.completed' && event.checkoutType === 'tenant_provisioning') {
      emit('tenant_provisioned');
      return;
    }

    if (event.type === 'invoice.paid') {
      // Renovação também passa por aqui, e é pagamento de verdade. Ativação não:
      // marcar ativação a cada fatura contaria o mesmo cliente todo mês.
      // F0-D6c: a fatura de R$ 0 do teste não é pagamento. F0-D6d (Qwen A): a
      // primeira cobrança paga (subscription_create com valor) é pagamento, sim.
      if (isPaidInvoice(event)) emit('payment_confirmed');
      return;
    }

    if (event.type === 'customer.subscription.created' && subscriptionStatusFromStripe(event.stripeStatus) === 'active') {
      emit('subscription_activated');
      return;
    }

    if (event.type === 'customer.subscription.deleted') {
      emit('subscription_cancelled');
    }
  }

  private async applyBillingState(event: ParsedStripeWebhookPayload): Promise<WebhookScope | undefined> {
    if (event.type === 'checkout.session.completed' && event.checkoutType === 'tenant_provisioning') {
      return this.provisionTenantSubscription(event);
    }

    if (event.type.startsWith('charge.') || event.type === 'refund.failed') return this.applyReversal(event);
    // Todo pagamento real fica registrado com o instante em que foi pago, mesmo fora de ordem; é o que permite dizer
    // se ele veio antes ou depois de um estorno.
    if (event.type === 'invoice.paid' && event.stripeSubscriptionId && event.checkoutSessionId && (event.amountPaid ?? 0) > 0) {
      const amount = event.amountPaid ?? 0;
      await this.repository.recordPaymentMovement({
        stripeSubscriptionId: event.stripeSubscriptionId,
        kind: 'payment',
        reference: event.checkoutSessionId, // o id do objeto do aviso: a fatura
        blocks: false,
        amountCents: amount,
        chargeAmountCents: amount,
        ...(event.invoicePeriodEnd ? { periodEnd: event.invoicePeriodEnd } : {}),
        ...(event.billingReason ? { billingReason: event.billingReason } : {}),
        // Sem o instante do pagamento não dá para provar que veio depois do estorno: conta como antigo.
        occurredAt: event.invoicePaidAt ?? event.createdAt ?? new Date(0).toISOString(),
        stripeEventId: event.id,
      });
      await this.resumeRenewal(event.stripeSubscriptionId);
    }

    // D6b: o id da assinatura Stripe é quem diz de quem é a assinatura. O
    // metadata pode faltar (o teste grátis do checkout público nasce antes do
    // tenant) ou apontar para outra empresa; nenhum dos dois vence o id.
    if (!event.stripeSubscriptionId) {
      // F0-D6c: sem id de assinatura, o metadata sozinho não muda o estado de ninguém.
      return undefined;
    }

    const stripeSubscriptionId = event.stripeSubscriptionId;
    const known = await this.repository.getSubscriptionByStripeId(stripeSubscriptionId);
    if (known) {
      // F0-B7 (Ruling da D6h): checkout autenticado de uma empresa com o id Stripe que já é de
      // OUTRA empresa (fora de corrida). Nada muda nem se concede acesso; a tentativa fica na
      // trilha, no escopo de quem tentou (sem dados da outra empresa).
      const attempted = event.type === 'checkout.session.completed' ? attemptedScope(event) : undefined;
      if (attempted && (attempted.tenantId !== known.tenantId || attempted.companyId !== known.companyId)) {
        await this.recordCheckoutStripeIdConflict(event, attempted);
        return attempted;
      }
      const scope = { tenantId: known.tenantId, companyId: known.companyId };
      // F0-D6e (MÉDIO, Codex/Qwen/DeepSeek da D6d): ler, comparar a ordem e gravar sob a
      // trava da assinatura. Sem ela, deleted e um updated antigo simultâneos liam o mesmo
      // estado e o último a gravar vencia (podia reabrir a cancelada).
      await this.repository.withSubscriptionLock({ ...scope, stripeSubscriptionId }, async () => {
        const current = await this.repository.getSubscriptionByStripeId(stripeSubscriptionId);
        if (current) {
          await this.applyToKnownSubscription(event, current);
          return;
        }
        // F0-D6f (BAIXO): a assinatura sumiu entre a primeira leitura e a trava; o evento
        // não é aplicado, mas fica na trilha (só ids e tipo).
        await this.recordIgnoredByOrder(event, known, 'STRIPE_SUBSCRIPTION_VANISHED_UNDER_LOCK');
      });
      await this.settleCompany(scope);
      return scope;
    }

    // Assinatura que o DZ23 não conhece só nasce pelo checkout autenticado da
    // própria empresa (checkout.session.completed com o metadata da sessão que o
    // servidor criou). Criação, atualização, cancelamento ou fatura de uma
    // assinatura desconhecida não criam nem mudam nada (auditoria DeepSeek D6c O4).
    if (event.type === 'checkout.session.completed' && event.tenantId && event.companyId) {
      const scope = await this.createFromAuthenticatedCheckout(event);
      if (scope) await this.settleCompany(scope);
      return scope;
    }
    // F0-D6f (MÉDIO): encerramento de assinatura ainda desconhecida. O provisionamento dela
    // pode estar em curso (leu 'trialing' na Stripe e ainda não gravou). Sob a mesma trava
    // do provisionamento, relê; se continua desconhecida, grava o marcador que quem criar a
    // assinatura local respeita. Assim o deleted não some calado.
    // F0-D6g: o mesmo para o status que restringe o acesso (past_due, unpaid, paused,
    // incomplete); active/trialing só atualizam um marcador que já existe (regras no repositório).
    const markerStatus = markerStatusOfEvent(event);
    if (!markerStatus) return undefined;
    return this.repository.withSubscriptionLock({ stripeSubscriptionId }, async () => {
      const current = await this.repository.getSubscriptionByStripeId(stripeSubscriptionId);
      if (current) {
        await this.applyToKnownSubscription(event, current);
        return { tenantId: current.tenantId, companyId: current.companyId };
      }
      await this.repository.recordSubscriptionTombstone({
        stripeSubscriptionId,
        status: markerStatus,
        stripeEventId: event.id,
        ...(event.createdAt ? { stripeEventCreatedAt: event.createdAt } : {}),
        createdAt: new Date().toISOString(),
      });
      return undefined;
    });
  }

  /** Mudou uma assinatura de empresa que já teve pagamento devolvido ou contestado: o tempo pago e quem renova são calculados de novo em todas. */
  private async settleCompany(scope: WebhookScope, except?: string): Promise<void> {
    const { plans } = this;
    if (plans && await plans.countsPaidTime(scope)) await this.readAgain(() => plans.syncOthers(scope, except));
  }

  /**
   * Avisos de devolução e contestação que se perderam: pergunta à Stripe e aplica o que falta pelo mesmo caminho do aviso. Devolve se faltava algum.
   */
  async applyMissingReversals(scope: WebhookScope): Promise<boolean> {
    const list = this.paymentResolver?.listMissingReversals?.bind(this.paymentResolver);
    const subscriptions = (await this.repository.listSubscriptions(scope)).flatMap(({ stripeSubscriptionId }) => (stripeSubscriptionId ? [stripeSubscriptionId] : []));
    if (!list || !subscriptions.length) return false;
    const known: PaymentMovement[] = [];
    for (const id of subscriptions) known.push(...await this.repository.listPaymentMovements(id));
    let missing: string[];
    try {
      missing = await list(subscriptions, known);
    } catch {
      throw new StripeWebhookError('BILLING_PAYMENT_CHECK_UNAVAILABLE', 'O provedor de pagamento não respondeu. Tente de novo em alguns minutos.', 503);
    }
    for (const notice of missing) await this.applyReversal(parseWebhookPayload(Buffer.from(notice)));
    return missing.length > 0;
  }

  /**
   * Aplica o evento à assinatura local achada pelo id Stripe. Tenant e empresa
   * ficam os da assinatura local; o metadata do evento é ignorado. O plano segue o
   * preço da assinatura, conferido na Stripe (changedPlan).
   *
   * F0-D6c: só pagamento real (amount_paid > 0, fora da fatura de abertura)
   * promove a 'active'; status desconhecido não muda nada; 'active' da Stripe
   * com o teste ainda correndo lá não encerra o teste aqui; fatura paga não
   * reabre assinatura cancelada ou pausada.
   */
  private async applyToKnownSubscription(
    event: ParsedStripeWebhookPayload,
    subscription: BillingSubscription,
  ): Promise<void> {
    const now = new Date();
    // F0-D6e (item 2): incomplete_expired também é fechada para faturas.
    const closed = subscription.status === 'canceled' || subscription.status === 'paused' || subscription.status === 'incomplete_expired';
    const subscriptionEvent = event.type.startsWith('customer.subscription.');
    const invoiceEvent = event.type.startsWith('invoice.');
    const order = eventOrder(event.createdAt, subscription.lastStripeEventAt);
    // A diferença foi paga, ou a troca que esperava pagamento entrou ou venceu: vale o que a Stripe diz agora, em qualquer ordem de chegada.
    // Não mexe na situação: quem tira do atraso é o aviso da própria assinatura.
    if (event.type.startsWith('customer.subscription.pending_update_') || (event.type === 'invoice.paid' && event.billingReason === PLAN_DIFFERENCE)) {
      const { plans } = this;
      if (plans && (!TERMINAL_SUBSCRIPTION_STATUSES.has(subscription.status) || subscription.paidUntil)) await this.readAgain(() => plans.sync(event.stripeSubscriptionId!));
      return;
    }
    // F0-D6d (Codex D6c): a Stripe não garante a ordem de entrega. Evento de
    // assinatura mais antigo que o último aplicado não muda nada, e criação ou
    // atualização não tiram a assinatura de um estado final (cancelada,
    // incompleta vencida): na Stripe esses estados não voltam. O cancelamento
    // (deleted) vale sempre: na dúvida, fecha.
    // F0-D6e - empate no mesmo segundo (event.created tem resolução de 1 s), regra fixa:
    //   * deleted vence sempre (aplica; o estado final não sai mais);
    //   * created empatado com um evento já aplicado é ignorado (created é sempre o
    //     primeiro da vida da assinatura; chegar depois é atraso);
    //   * updated empatado aplica, salvo sobre estado final (que vence).
    if (subscriptionEvent && event.type !== 'customer.subscription.deleted') {
      if (TERMINAL_SUBSCRIPTION_STATUSES.has(subscription.status)) {
        await this.recordIgnoredByOrder(event, subscription, 'STRIPE_SUBSCRIPTION_ALREADY_FINAL');
        return;
      }
      if (order === 'older') {
        await this.recordIgnoredByOrder(event, subscription, 'STRIPE_EVENT_OLDER_THAN_LAST_APPLIED');
        return;
      }
      if (order === 'tie' && event.type === 'customer.subscription.created') {
        await this.recordIgnoredByOrder(event, subscription, 'STRIPE_EVENT_CREATED_TIED_WITH_APPLIED');
        return;
      }
    }
    // F0-D6e (item 2): fatura mais antiga que o último evento de assinatura aplicado não
    // muda o estado (fatura paga atrasada não promove past_due -> active).
    if (invoiceEvent && !closed && order === 'older') {
      await this.recordIgnoredByOrder(event, subscription, 'STRIPE_EVENT_OLDER_THAN_LAST_APPLIED');
      return;
    }
    let status: SubscriptionStatus | undefined;
    let periodEndFromInvoice: string | undefined;

    // Diferença de uma troca recusada: não muda a situação da assinatura.
    if (invoiceEvent && event.billingReason === PLAN_DIFFERENCE) return;
    if (event.type === 'invoice.paid') {
      if (closed || !isRealPayment(event)) return;
      status = 'active';
      periodEndFromInvoice = event.invoicePeriodEnd;
    } else if (event.type === 'invoice.payment_failed') {
      if (closed) return;
      status = 'past_due';
    } else if (event.type === 'customer.subscription.deleted') {
      status = 'canceled';
    } else if (event.type === 'customer.subscription.created' || event.type === 'customer.subscription.updated') {
      status = subscriptionStatusFromStripe(event.stripeStatus);
      if (status === 'active' && subscription.status === 'trialing' && event.trialEndsAt && new Date(event.trialEndsAt) > now) {
        status = 'trialing';
      }
      if (event.trialEndsAt && trialLongerThanPlan(event.trialEndsAt, new Date(subscription.createdAt))) {
        await this.recordTrialLongerThanPlan(subscription, event.trialEndsAt, event.stripeSubscriptionId);
      }
      // F0-B7 (auditoria Qwen da D6h): a mesma regra do marcador — no empate de segundo vence o
      // mais restritivo (escala RESTRICTION); restrição igual aplica; encerrado já saiu acima.
      // Sem isto, um updated 'active' no mesmo segundo de um past_due/unpaid/paused aplicado
      // devolvia o acesso.
      if (order === 'tie' && status && RESTRICTION[status] < RESTRICTION[subscription.status]) {
        await this.recordIgnoredByOrder(event, subscription, 'STRIPE_EVENT_TIED_LESS_RESTRICTIVE');
        return;
      }
    }
    // checkout.session.completed de assinatura conhecida: o status da sessão
    // ('complete') não é status de assinatura; nada muda.
    if (!status) return;

    const plan = subscriptionEvent && status !== 'canceled' ? await this.currentPlan(event, subscription) : undefined;
    // A leitura acima pode ter gravado outro tempo pago.
    const paidUntil = (await this.repository.getSubscriptionByStripeId(event.stripeSubscriptionId!))?.paidUntil;
    const { paidUntil: _before, ...kept } = subscription;
    const fromSubscriptionObject = subscriptionEvent;
    const lastStripeEventAt = fromSubscriptionObject ? latest(subscription.lastStripeEventAt, event.createdAt) : subscription.lastStripeEventAt;
    const currentPeriodEnd = fromSubscriptionObject
      ? plan?.currentPeriodEnd ?? event.currentPeriodEnd
      : latest(subscription.currentPeriodEnd, periodEndFromInvoice);
    const nowIso = now.toISOString();
    await this.repository.saveSubscription({
      ...kept,
      ...(paidUntil ? { paidUntil } : {}),
      ...(fromSubscriptionObject && event.currentPeriodStart ? { currentPeriodStart: event.currentPeriodStart } : {}),
      ...(plan ?? {}),
      status,
      ...(currentPeriodEnd ? { currentPeriodEnd } : {}),
      ...(fromSubscriptionObject && event.trialEndsAt ? { trialEndsAt: event.trialEndsAt } : {}),
      ...(fromSubscriptionObject && typeof event.cancelAtPeriodEnd === 'boolean' ? { cancelAtPeriodEnd: event.cancelAtPeriodEnd } : {}),
      ...(status === 'canceled' ? { canceledAt: subscription.canceledAt ?? nowIso } : {}),
      ...(status === 'past_due' ? { gracePeriodEndsAt: pastDueGracePeriodEndsAt(subscription, now) } : {}),
      ...(lastStripeEventAt ? { lastStripeEventAt } : {}),
      updatedAt: nowIso,
    });
  }

  /**
   * O preço do aviso é de outro plano ou ciclo, ou o período termina antes do gravado: a troca foi feita na Stripe (fim do período, pagamento da
   * diferença, portal) ou o aviso é antigo. Vale o plano e o período que a Stripe diz agora; sem resposta, 503 e o reenvio confere de novo.
   * Preço que não é de plano nenhum mantém o plano daqui.
   */
  private async currentPlan(event: ParsedStripeWebhookPayload, subscription: BillingSubscription): Promise<PlanAndPeriod | undefined> {
    const { stripeSubscriptionId } = subscription;
    if (!stripeSubscriptionId) return undefined;
    const plans = await this.repository.listPlans();
    const differs = (priceId: string | undefined) => {
      const plan = planOfPrice(plans, priceId);
      return plan && (plan.planId !== subscription.planId || plan.interval !== subscription.interval) ? { planId: plan.planId, interval: plan.interval } : undefined;
    };
    const announced = differs(event.priceId);
    const shorter = Boolean(event.currentPeriodEnd && subscription.currentPeriodEnd && Date.parse(event.currentPeriodEnd) < Date.parse(subscription.currentPeriodEnd));
    const { plans: keeper } = this;
    if (keeper && (announced || shorter || (await this.repository.getPlanIntent(stripeSubscriptionId))?.open)) {
      const state = (await this.readAgain(() => keeper.sync(stripeSubscriptionId)))?.state;
      if (state) return periodAndPlan(state, differs);
    }
    if ((!announced && !shorter) || !this.subscriptionReader) return announced;
    const reader = this.subscriptionReader;
    const now = await this.readAgain(() => reader.retrieveSubscriptionSnapshot(stripeSubscriptionId, { locked: true }));
    return periodAndPlan(now, differs);
  }

  /** Sem resposta da Stripe, 503: o aviso é reenviado e a leitura se repete. */
  private async readAgain<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch {
      throw new StripeWebhookError('STRIPE_SUBSCRIPTION_SNAPSHOT_UNAVAILABLE', 'Stripe subscription could not be read; retry later.', 503);
    }
  }

  /**
   * Estorno, contestação e estorno devolvido pelo banco. A assinatura vem da Stripe (pagamento → fatura →
   * assinatura), nunca do metadata do aviso. Vale também para assinatura que o DZ23 ainda não conhece: o fato fica guardado
   * e conta quando ela nascer.
   */
  private async applyReversal(event: ParsedStripeWebhookPayload): Promise<WebhookScope | undefined> {
    const payment = event.reversal;
    if (!payment || !event.createdAt) {
      throw new StripeWebhookError('STRIPE_WEBHOOK_INVALID_PAYLOAD', 'Stripe reversal payload is invalid.', 400);
    }
    const found = await this.findPaymentSubscription(payment);
    if (!found) {
      throw new StripeWebhookError(PAYMENT_WITHOUT_SUBSCRIPTION, 'Payment does not belong to a subscription.', 422);
    }
    const base = {
      stripeSubscriptionId: found.stripeSubscriptionId,
      invoiceId: found.invoiceId,
      ...(found.periodEnd ? { periodEnd: found.periodEnd } : {}),
      ...(found.previousPeriodEnd ? { billingReason: PLAN_DIFFERENCE, previousPeriodEnd: found.previousPeriodEnd } : {}),
      occurredAt: event.createdAt,
      stripeEventId: event.id,
    };
    const movement = await this.repository.withSubscriptionLock({ stripeSubscriptionId: found.stripeSubscriptionId }, async () => {
      const next = event.type === 'refund.failed'
        ? await this.failedRefund(payment, base)
        : { ...base, kind: payment.kind, reference: payment.reference, blocks: payment.blocks, ...(payment.settled ? { settled: true } : {}),
          ...(payment.openedAt ? { openedAt: payment.openedAt } : {}), amountCents: payment.amountCents, chargeAmountCents: payment.chargeAmountCents };
      const { plans } = this;
      const current = await this.repository.getSubscriptionByStripeId(found.stripeSubscriptionId);
      // O tempo pago gravado contava com este dinheiro: sai antes, e volta calculado de novo. Sem resposta da Stripe, na dúvida fica fora.
      if (plans && next.blocks && current?.paidUntil) {
        const { paidUntil: _before, ...rest } = current;
        await this.repository.saveSubscription(rest);
      }
      await this.repository.recordPaymentMovement(next);
      // O plano, o tempo pago e a renovação são recalculados. Sem resposta da Stripe, 503; o reenvio termina.
      if (plans && current) await this.readAgain(() => plans.sync(found.stripeSubscriptionId));
      return next;
    });

    const known = await this.repository.getSubscriptionByStripeId(found.stripeSubscriptionId);
    const scope = known ? { tenantId: known.tenantId, companyId: known.companyId } : undefined;
    // O acesso já caiu acima. Só assinatura que o DZ23 conhece: a mesma conta da Stripe pode cobrar outros produtos.
    const renewalStopped = known && movement.blocks ? await this.stopRenewal(found.stripeSubscriptionId) : false;
    if (known && !movement.blocks) await this.resumeRenewal(found.stripeSubscriptionId);
    // O dinheiro desta pode ser de tempo que soma na assinatura que a empresa usa agora.
    if (scope) await this.settleCompany(scope, found.stripeSubscriptionId);
    // Assinatura que o DZ23 não conhece não tem empresa: o movimento está guardado e a trilha do aviso basta.
    if (scope) await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      ...scope,
      eventType: 'payment_movement_recorded',
      status: 'recorded',
      reasonCode: movement.blocks ? 'STRIPE_PAYMENT_REVERSED' : 'STRIPE_PAYMENT_NOT_REVERSED',
      metadata: {
        ...webhookEventMetadata(event), kind: movement.kind, stripeSubscriptionId: found.stripeSubscriptionId,
        amountCents: movement.amountCents, chargeAmountCents: movement.chargeAmountCents, renewalStopped,
      },
      createdAt: new Date().toISOString(),
    });
    return scope;
  }

  /**
   * Dinheiro devolvido de vez (estorno total ou contestação perdida, neste aviso ou em outro) do pagamento que sustenta o período: a Stripe
   * continuaria cobrando o próximo ciclo de quem ficou sem acesso. Contestação ainda aberta não para a renovação. Se a Stripe não responder, 503: o acesso continua fora e o reenvio tenta de novo.
   * Decide e avisa a Stripe com a assinatura travada: um pagamento que chega no meio espera e religa depois, nunca antes.
   * Já pago de novo quando o aviso é reenviado: em vez de parar, confere a retomada. A Stripe pode ter feito com atraso a parada que
   * ficou sem resposta, depois de o pagamento já ter conferido.
   */
  private async stopRenewal(stripeSubscriptionId: string): Promise<boolean> {
    const stop = this.paymentResolver?.stopSubscriptionRenewal?.bind(this.paymentResolver);
    if (!stop) return false;
    const stopped = await this.repository.withSubscriptionLock({ stripeSubscriptionId }, async () => {
      if (!paymentLostForGood(await this.repository.listPaymentMovements(stripeSubscriptionId))) return false;
      await this.plans?.expectResume(stripeSubscriptionId);
      try {
        await stop(stripeSubscriptionId);
        return true;
      } catch {
        throw new StripeWebhookError('STRIPE_RENEWAL_STOP_UNAVAILABLE', 'Stripe subscription renewal could not be stopped; retry later.', 503);
      }
    });
    if (!stopped) await this.resumeRenewal(stripeSubscriptionId);
    return stopped;
  }

  /**
   * O dinheiro entrou de novo (pagamento novo, estorno devolvido pelo banco, contestação ganha) na MESMA assinatura: quem parou a
   * renovação foi o servidor, então ele desfaz. A marca que o próprio cliente pediu fica (o gateway confere de quem é).
   * Também com a assinatura travada, pelo mesmo motivo de stopRenewal.
   */
  private async resumeRenewal(stripeSubscriptionId: string): Promise<void> {
    const resume = this.paymentResolver?.resumeSubscriptionRenewal?.bind(this.paymentResolver);
    if (!resume) return;
    await this.repository.withSubscriptionLock({ stripeSubscriptionId }, async () => {
      const movements = await this.repository.listPaymentMovements(stripeSubscriptionId);
      if (!movements.some((item) => item.kind !== 'payment') || paymentLostForGood(movements)) return;
      if (!await this.repository.getSubscriptionByStripeId(stripeSubscriptionId)) return;
      try {
        // Quem cobra agora pode ser outra assinatura da empresa.
        if (this.plans && !await this.plans.mayRenew(stripeSubscriptionId)) return;
        await resume(stripeSubscriptionId);
        // A descida que estava marcada volta a ficar, também se a tentativa anterior caiu antes disto.
        if (this.plans && (await this.repository.getPlanIntent(stripeSubscriptionId))?.open) await this.plans.sync(stripeSubscriptionId);
      } catch {
        throw new StripeWebhookError('STRIPE_RENEWAL_RESUME_UNAVAILABLE', 'Stripe subscription renewal could not be resumed; retry later.', 503);
      }
    });
  }

  /**
   * O banco devolveu um estorno (refund.failed): o valor sai do total estornado daquela cobrança. Chegou antes do próprio
   * estorno? 503: a Stripe reenvia depois. Aceitar aqui perderia o aviso, e o estorno que vem atrás tiraria o acesso.
   */
  private async failedRefund(
    payment: ParsedReversal,
    base: Pick<PaymentMovement, 'stripeSubscriptionId' | 'occurredAt' | 'stripeEventId'>,
  ): Promise<PaymentMovement> {
    const current = (await this.repository.listPaymentMovements(base.stripeSubscriptionId))
      .find((item) => item.kind === 'refund' && item.reference === payment.reference);
    if (!current) {
      throw new StripeWebhookError('STRIPE_REFUND_NOT_YET_KNOWN', 'The refund that failed is not known yet; retry later.', 503);
    }
    const amountCents = Math.max(0, current.amountCents - payment.amountCents);
    return { ...current, ...base, amountCents, blocks: amountCents >= current.chargeAmountCents };
  }

  /** Sem conseguir perguntar à Stripe, 503: o aviso não se perde (ela reenvia por até 3 dias). */
  private async findPaymentSubscription(payment: ParsedReversal): Promise<ResolvedPaymentSubscription | undefined> {
    if (this.paymentResolver) {
      try {
        return await this.paymentResolver.resolvePaymentSubscription({
          ...(payment.paymentIntentId ? { paymentIntentId: payment.paymentIntentId } : {}),
          ...(payment.chargeId ? { chargeId: payment.chargeId } : {}),
        });
      } catch {
        // Cai no 503 abaixo
      }
    }
    throw new StripeWebhookError('STRIPE_PAYMENT_LOOKUP_UNAVAILABLE', 'Stripe payment could not be read; retry later.', 503);
  }

  /** F0-B7 (Ruling da D6h): tentativa de checkout com id Stripe de outra empresa (só ids e tipo). */
  private async recordCheckoutStripeIdConflict(event: ParsedStripeWebhookPayload, attempted: WebhookScope): Promise<void> {
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: attempted.tenantId,
      companyId: attempted.companyId,
      eventType: 'checkout_stripe_id_conflict',
      status: 'failed',
      reasonCode: BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT,
      metadata: webhookEventMetadata(event),
      createdAt: new Date().toISOString(),
    });
  }

  /** F0-D6e: evento ignorado por ordem fica na trilha (só ids e tipo, sem payload). */
  private async recordIgnoredByOrder(event: ParsedStripeWebhookPayload, subscription: BillingSubscription, reasonCode: string): Promise<void> {
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: subscription.tenantId,
      companyId: subscription.companyId,
      eventType: 'webhook_out_of_order_ignored',
      status: 'recorded',
      reasonCode,
      metadata: {
        stripeEventId: event.id,
        eventType: event.type,
        ...(event.stripeSubscriptionId ? { stripeSubscriptionId: event.stripeSubscriptionId } : {}),
      },
      createdAt: new Date().toISOString(),
    });
  }

  private async recordTrialLongerThanPlan(scope: WebhookScope, trialEndsAt: string, stripeSubscriptionId?: string): Promise<void> {
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      eventType: 'trial_longer_than_plan',
      status: 'recorded',
      reasonCode: 'STRIPE_TRIAL_LONGER_THAN_PLAN',
      metadata: { trialEndsAt, trialDays: TRIAL_DAYS, ...(stripeSubscriptionId ? { stripeSubscriptionId } : {}) },
      createdAt: new Date().toISOString(),
    });
  }

  private async applyBillingStateSafely(
    event: ParsedStripeWebhookPayload,
  ): Promise<{ scope: WebhookScope | undefined } | { error: string }> {
    try {
      return { scope: await this.applyBillingState(event) };
    } catch (error) {
      if (isExpectedWebhookApplicationError(error)) {
        return { error: error.code };
      }
      throw error;
    }
  }

  private async recordWebhookFailure(
    event: ParsedStripeWebhookPayload,
    rawBody: Buffer,
    reasonCode: string,
    receivedAt?: Date,
  ): Promise<void> {
    await this.repository.recordWebhookEvent({
      id: crypto.randomUUID(),
      stripeEventId: event.id,
      eventType: event.type,
      status: 'failed',
      payloadHash: createHash('sha256').update(rawBody).digest('hex'),
      errorCode: reasonCode,
      processedAt: new Date().toISOString(),
      createdAt: receivedAt?.toISOString() ?? new Date().toISOString(),
    });
    await this.recordFailureTrail(event, reasonCode);
  }

  /**
   * Trilha webhook_failed (só ids, tipo e código). F0-D6g: no conflito de id Stripe a
   * assinatura achada é de outra empresa; a trilha não vai para o escopo dela.
   * F0-D6h: vai para o escopo de quem tentou — o tenant/empresa do metadata da sessão
   * (checkout autenticado); sem metadata de escopo (checkout público), 'unknown'.
   */
  private async recordFailureTrail(event: ParsedStripeWebhookPayload, reasonCode: string): Promise<void> {
    const scope = reasonCode === BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT
      ? attemptedScope(event)
      : await this.resolveScope(event);
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: scope?.tenantId ?? 'unknown',
      ...(scope ? { companyId: scope.companyId } : {}),
      eventType: 'webhook_failed',
      status: 'failed',
      reasonCode,
      metadata: webhookEventMetadata(event),
      createdAt: new Date().toISOString(),
    });
  }

  /**
   * Checkout autenticado de empresa existente (sem teste grátis): cria a assinatura dela.
   *
   * F0-D6f (MÉDIO): a Stripe é lida ANTES da trava. Ler dentro dela prendia uma conexão do
   * pool e uma vaga do portão de travas durante a chamada de rede. Sob a trava, só relê o
   * banco (reentrega simultânea do mesmo checkout cria uma assinatura só) e grava.
   */
  private async createFromAuthenticatedCheckout(event: ParsedStripeWebhookPayload): Promise<WebhookScope | undefined> {
    if (!event.tenantId || !event.companyId || !event.planCode || !event.stripeSubscriptionId) {
      return undefined;
    }

    const plan = await this.repository.getPlanByCode(event.planCode);
    if (!plan) {
      return undefined;
    }

    const stripeSubscriptionId = event.stripeSubscriptionId;
    const scope = { tenantId: event.tenantId, companyId: event.companyId };
    const already = await this.repository.getSubscriptionByStripeId(stripeSubscriptionId);
    if (already) return sameScopeOrConflict(already, scope);
    await this.requireCurrentCheckout(event, stripeSubscriptionId, {
      current: async () => (await this.repository.getLatestCheckoutEvent(scope.tenantId, scope.companyId))?.metadata.checkoutSessionId,
      event: { ...scope, eventType: 'checkout_session_created', metadata: { planCode: event.planCode, checkoutType: 'authenticated' } },
    });
    const { snapshot, readAt, failure } = await this.readSubscription(stripeSubscriptionId);
    if (failure) {
      // F0-D6d (Codex D6c, ALTO; Qwen H): sem a assinatura da Stripe não há período,
      // e 'active' sem período seria acesso sem prazo. Nada é gravado: o erro 503 faz
      // a Stripe reenviar o evento (por até 3 dias) e a falha fica registrada.
      await this.repository.recordBillingEvent({
        id: crypto.randomUUID(),
        ...scope,
        eventType: 'subscription_snapshot_failed',
        status: 'failed',
        reasonCode: 'STRIPE_SUBSCRIPTION_SNAPSHOT_FAILED',
        metadata: { stripeSubscriptionId: event.stripeSubscriptionId, ...failure },
        createdAt: new Date().toISOString(),
      });
      throw new StripeWebhookError(
        'STRIPE_SUBSCRIPTION_SNAPSHOT_UNAVAILABLE',
        'Stripe subscription could not be read; retry later.',
        503,
      );
    }

    return this.repository.withSubscriptionLock({ ...scope, stripeSubscriptionId }, async () => {
      const created = await this.repository.getSubscriptionByStripeId(stripeSubscriptionId);
      if (created) return sameScopeOrConflict(created, scope);
      // F0-D6f: o deleted que chegou antes (marcador) vence o snapshot lido fora da trava.
      // F0-D6g: marcador de status que restringe o acesso: vale o mais recente (no empate, o
      // mais restritivo) entre ele e a leitura da Stripe.
      const marker = await this.repository.getSubscriptionTombstone(stripeSubscriptionId);
      return this.saveAuthenticatedCheckout({ ...event, ...scope }, plan.id, stripeSubscriptionId, snapshot, readAt, marker);
    });
  }

  /**
   * Só o pagamento da sessão vigente cria assinatura. Uma sessão que perdeu a vez e não pôde ser encerrada ainda pode ser paga: a assinatura dela
   * é cancelada na hora, o dinheiro é devolvido, e o caso entra nos pagamentos sem acesso da administração master, para uma pessoa conferir. Sem
   * nenhuma sessão gravada, a paga vira a vigente, e um pedido ainda em curso perde a vez.
   */
  private async requireCurrentCheckout(
    event: ParsedStripeWebhookPayload,
    stripeSubscriptionId: string,
    known: { current: () => Promise<unknown>; event: Pick<BillingEventRecord, 'tenantId' | 'companyId' | 'eventType' | 'metadata'> },
  ): Promise<void> {
    const { checkoutSessionId } = event;
    if (!checkoutSessionId) return;
    let current = await known.current();
    if (current === undefined) {
      const { metadata } = known.event;
      if (await this.repository.recordCurrentCheckout({
        ...known.event, id: crypto.randomUUID(), status: 'recorded', metadata: { ...metadata, checkoutSessionId, provider: 'stripe' }, createdAt: new Date().toISOString(),
      }, undefined)) return;
      current = await known.current();
    }
    if (current === checkoutSessionId) return;
    try {
      await this.checkoutReader?.undoCheckout?.({ checkoutSessionId, stripeSubscriptionId });
    } catch {
      throw new StripeWebhookError('BILLING_CHECKOUT_UNDO_UNAVAILABLE', 'The replaced checkout could not be canceled and refunded; retry later.', 503);
    }
    throw new StripeWebhookError(CHECKOUT_NOT_CURRENT, 'This checkout had been replaced by another one; its subscription was canceled and refunded.', 409);
  }

  private async saveAuthenticatedCheckout(
    event: ParsedStripeWebhookPayload & { tenantId: string; companyId: string },
    planId: string,
    stripeSubscriptionId: string,
    snapshot: StripeSubscriptionSnapshot | undefined,
    snapshotReadAt: string | undefined,
    marker: SubscriptionTombstone | undefined,
  ): Promise<WebhookScope> {
    const scope = { tenantId: event.tenantId, companyId: event.companyId };
    // Sem leitor (ambiente sem Stripe) ou status desconhecido: 'incomplete' até o
    // customer.subscription.* trazer status e período. Nunca 'active' pela sessão paga.
    const status: SubscriptionStatus = initialSubscriptionStatus({
      marker,
      snapshotStatus: snapshot?.status,
      snapshotReadAt,
      fallback: 'incomplete',
    });
    if (!event.interval) {
      // Qwen H: intervalo ausente ou fora do catálogo não some calado.
      await this.repository.recordBillingEvent({
        id: crypto.randomUUID(),
        ...scope,
        eventType: 'checkout_interval_unknown',
        status: 'recorded',
        reasonCode: 'STRIPE_CHECKOUT_INTERVAL_UNKNOWN',
        metadata: { stripeSubscriptionId, interval: (event.intervalRaw ?? 'missing').slice(0, 40), assumed: 'monthly' },
        createdAt: new Date().toISOString(),
      });
    }

    const existingCustomer = await this.repository.getCustomerByCompany(event.tenantId, event.companyId);
    const customer = await this.repository.saveCustomer({
      id: existingCustomer?.id ?? crypto.randomUUID(),
      tenantId: event.tenantId,
      companyId: event.companyId,
      ...(event.stripeCustomerId ? { stripeCustomerId: event.stripeCustomerId } : {}),
      status: 'active',
      metadata: {},
      createdAt: existingCustomer?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const now = new Date().toISOString();
    await this.repository.saveSubscription({
      id: crypto.randomUUID(),
      tenantId: event.tenantId,
      companyId: event.companyId,
      billingCustomerId: customer.id,
      planId,
      stripeSubscriptionId,
      status,
      interval: event.interval ?? 'monthly',
      ...(snapshot?.currentPeriodStart ? { currentPeriodStart: snapshot.currentPeriodStart } : {}),
      ...(snapshot?.currentPeriodEnd ? { currentPeriodEnd: snapshot.currentPeriodEnd } : {}),
      ...(snapshot?.trialEndsAt ? { trialEndsAt: snapshot.trialEndsAt } : {}),
      ...(status === 'canceled' ? { canceledAt: now } : {}),
      cancelAtPeriodEnd: snapshot?.cancelAtPeriodEnd ?? false,
      ...(status === 'past_due' ? { gracePeriodEndsAt: gracePeriodEndsAt() } : {}),
      // F0-D6g: evento mais antigo que o marcador não muda mais a assinatura.
      ...(marker?.stripeEventCreatedAt ? { lastStripeEventAt: marker.stripeEventCreatedAt } : {}),
      createdAt: now,
      updatedAt: now,
    });
    return { tenantId: event.tenantId, companyId: event.companyId };
  }

  /**
   * Lê a assinatura na Stripe; a falha volta como diagnóstico, sem derrubar o webhook.
   * F0-D6g: `readAt` é o instante de antes da chamada (o estado lido é ao menos desse instante),
   * comparado ao event.created do marcador.
   */
  private async readSubscription(stripeSubscriptionId: string): Promise<{ snapshot?: StripeSubscriptionSnapshot; readAt?: string; failure?: Record<string, string> }> {
    if (!this.subscriptionReader) return {};
    const readAt = new Date().toISOString();
    try {
      return { snapshot: await this.subscriptionReader.retrieveSubscriptionSnapshot(stripeSubscriptionId), readAt };
    } catch (error) {
      return { failure: errorDiagnostics(error) };
    }
  }

  private async provisionTenantSubscription(event: ParsedStripeWebhookPayload): Promise<WebhookScope> {
    if (!this.provisioning) {
      throw new StripeWebhookError('BILLING_PROVISIONING_UNAVAILABLE', 'Billing provisioning is unavailable.', 500);
    }
    if (
      !event.checkoutSessionId
      || !event.ownerEmail
      || !event.ownerName
      || !event.companyName
      || !event.tenantSlug
      || !event.companySlug
      || !event.planCode
      || !event.interval
      || !event.termsAcceptedAt
      || !event.termsVersion
      || !event.privacyAcceptedAt
      || !event.privacyVersion
    ) {
      throw new StripeWebhookError('BILLING_PROVISIONING_METADATA_INVALID', 'Billing provisioning metadata is invalid.', 400);
    }
    const { ownerEmail } = event;
    if (event.stripeSubscriptionId && !await this.repository.getSubscriptionByStripeId(event.stripeSubscriptionId)) {
      await this.requireCurrentCheckout(event, event.stripeSubscriptionId, {
        current: async () => (await this.repository.getLatestPublicCheckout(ownerEmail))?.checkoutSessionId,
        event: { tenantId: 'public_checkout', eventType: 'public_checkout_session_created', metadata: { planCode: event.planCode, ownerEmail, checkoutType: 'tenant_provisioning' } },
      });
    }
    // F0-D6c: status, fim do teste e período vêm da assinatura na Stripe.
    const read = event.stripeSubscriptionId ? await this.readSubscription(event.stripeSubscriptionId) : {};
    const provisioned = await this.provisioning.provisionFromCheckout({
      checkoutSessionId: event.checkoutSessionId,
      ...(event.stripeCustomerId ? { stripeCustomerId: event.stripeCustomerId } : {}),
      ...(event.stripeSubscriptionId ? { stripeSubscriptionId: event.stripeSubscriptionId } : {}),
      ...(read.snapshot ? { stripeSubscription: read.snapshot } : {}),
      ...(read.snapshot && read.readAt ? { stripeSubscriptionReadAt: read.readAt } : {}),
      ownerEmail: event.ownerEmail,
      ownerName: event.ownerName,
      companyName: event.companyName,
      tenantSlug: event.tenantSlug,
      companySlug: event.companySlug,
      planCode: event.planCode,
      interval: event.interval,
      termsAcceptedAt: event.termsAcceptedAt,
      termsVersion: event.termsVersion,
      privacyAcceptedAt: event.privacyAcceptedAt,
      privacyVersion: event.privacyVersion,
      ...(event.consentReceivedAt ? { consentReceivedAt: event.consentReceivedAt } : {}),
      ...(event.trialClaimId ? { trialClaimId: event.trialClaimId } : {}),
      ...(event.withoutTrial ? { withoutTrial: true } : {}),
    });

    if (read.failure && event.stripeSubscriptionId) {
      await this.repository.recordBillingEvent({
        id: crypto.randomUUID(),
        tenantId: provisioned.tenantId,
        companyId: provisioned.companyId,
        eventType: 'subscription_snapshot_failed',
        status: 'failed',
        reasonCode: 'STRIPE_SUBSCRIPTION_SNAPSHOT_FAILED',
        metadata: { stripeSubscriptionId: event.stripeSubscriptionId, ...read.failure },
        createdAt: new Date().toISOString(),
      });
    }
    if (event.stripeSubscriptionId) {
      await this.tagSubscriptionScope(event.stripeSubscriptionId, provisioned.tenantId, provisioned.companyId);
    }
    // O cadastro está gravado, mas ninguém entra sem o e-mail: o aviso não fecha, e a próxima entrega só envia de novo.
    if (provisioned.emailStatus === 'failed') {
      throw new StripeWebhookError('BILLING_FIRST_ACCESS_EMAIL_FAILED', 'O cadastro foi criado, mas o e-mail de primeiro acesso não saiu. Tente de novo em instantes.', 503);
    }
    return { tenantId: provisioned.tenantId, companyId: provisioned.companyId };
  }

  /**
   * Idempotente e sem derrubar o provisionamento: se a Stripe falhar, fica
   * registrado (com o nome e o tipo do erro, sem a mensagem) e segue — o
   * webhook resolve o escopo pelo id da assinatura.
   */
  private async tagSubscriptionScope(stripeSubscriptionId: string, tenantId: string, companyId: string): Promise<void> {
    if (!this.scopeWriter) return;
    try {
      await this.scopeWriter.tagSubscriptionScope({ stripeSubscriptionId, tenantId, companyId });
    } catch (error) {
      await this.repository.recordBillingEvent({
        id: crypto.randomUUID(),
        tenantId,
        companyId,
        eventType: 'subscription_scope_tag_failed',
        status: 'failed',
        reasonCode: 'STRIPE_SUBSCRIPTION_METADATA_UPDATE_FAILED',
        metadata: { stripeSubscriptionId, ...errorDiagnostics(error) },
        createdAt: new Date().toISOString(),
      });
    }
  }
}

type PlanAndPeriod = Partial<Pick<BillingSubscription, 'planId' | 'interval' | 'currentPeriodStart' | 'currentPeriodEnd'>>;

/** Plano, ciclo e período lidos na Stripe agora. Preço que não é de plano nenhum mantém o plano daqui. */
function periodAndPlan(read: StripeSubscriptionSnapshot, planOf: (priceId: string | undefined) => PlanAndPeriod | undefined): PlanAndPeriod {
  return {
    ...(planOf(read.priceId) ?? {}),
    ...(read.currentPeriodStart ? { currentPeriodStart: read.currentPeriodStart } : {}),
    ...(read.currentPeriodEnd ? { currentPeriodEnd: read.currentPeriodEnd } : {}),
  };
}

/**
 * F0-D6f/D6g: status que o evento de assinatura deixa no marcador de assinatura ainda
 * desconhecida (deleted = canceled; created/updated = o status da Stripe).
 */
function markerStatusOfEvent(event: ParsedStripeWebhookPayload): SubscriptionStatus | undefined {
  if (event.type === 'customer.subscription.deleted') return 'canceled';
  if (event.type !== 'customer.subscription.created' && event.type !== 'customer.subscription.updated') return undefined;
  return subscriptionStatusFromStripe(event.stripeStatus);
}

/**
 * F0-D6h: escopo de quem tentou — o tenant/empresa que o metadata da sessão declara (checkout
 * autenticado), sem consultar o banco. Sem os dois (checkout público), undefined: a trilha vai
 * para 'unknown'. F0-B7: usado também para registrar a tentativa fora de corrida.
 */
function attemptedScope(event: ParsedStripeWebhookPayload): WebhookScope | undefined {
  return event.tenantId && event.companyId ? { tenantId: event.tenantId, companyId: event.companyId } : undefined;
}

/** F0-D6g: assinatura do id Stripe já existe; se for de outra empresa, é conflito (409 próprio). */
function sameScopeOrConflict(subscription: BillingSubscription, scope: WebhookScope): WebhookScope {
  if (subscription.tenantId !== scope.tenantId || subscription.companyId !== scope.companyId) {
    throw new BillingSubscriptionStripeIdConflictError();
  }
  return scope;
}

/** F0-D6g: a reserva venceu e outro processo retomou o evento; este não conclui nem registra. */
function claimLostResult(event: ParsedStripeWebhookPayload): StripeWebhookResult {
  return {
    processed: false,
    duplicate: true,
    eventId: event.id,
    eventType: event.type,
    status: 'duplicate',
    reasonCode: 'STRIPE_WEBHOOK_CLAIM_LOST',
  };
}

/** Fatura com valor pago (analytics de pagamento confirmado, inclusive a primeira cobrança). */
function isPaidInvoice(event: ParsedStripeWebhookPayload): boolean {
  return typeof event.amountPaid === 'number' && event.amountPaid > 0;
}

/**
 * Pagamento que promove a assinatura a 'active': valor pago e fora da fatura de
 * abertura (a do teste é R$ 0; a abertura com valor vem junto do status da assinatura).
 */
function isRealPayment(event: ParsedStripeWebhookPayload): boolean {
  return typeof event.amountPaid === 'number' && event.amountPaid > 0 && event.billingReason !== 'subscription_create';
}

/** Ordem do evento frente ao último aplicado; sem um dos instantes, não há como ordenar. */
function eventOrder(eventAt: string | undefined, lastAppliedAt: string | undefined): 'older' | 'tie' | 'newer' | 'unknown' {
  if (!eventAt || !lastAppliedAt) return 'unknown';
  const event = Date.parse(eventAt);
  const last = Date.parse(lastAppliedAt);
  if (Number.isNaN(event) || Number.isNaN(last)) return 'unknown';
  if (event < last) return 'older';
  return event === last ? 'tie' : 'newer';
}

function latest(left: string | undefined, right: string | undefined): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return new Date(right) > new Date(left) ? right : left;
}

/** Causa do erro para o registro: nome, tipo e código (Stripe), sem mensagem nem segredo. */
function errorDiagnostics(error: unknown): Record<string, string> {
  const record = typeof error === 'object' && error !== null ? error as Record<string, unknown> : {};
  const short = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : undefined);
  const name = error instanceof Error ? error.name : typeof error;
  const type = short(record.type);
  const code = short(record.code);
  return { errorName: name.slice(0, 80), ...(type ? { errorType: type } : {}), ...(code ? { errorCode: code } : {}) };
}

function isExpectedWebhookApplicationError(error: unknown): error is { code: string; statusCode: number } {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && typeof error.code === 'string'
    && 'statusCode' in error
    && typeof error.statusCode === 'number'
    && error.statusCode >= 400
    && error.statusCode < 500;
}

export type StripeSignatureVerificationResult =
  | { valid: true }
  | { valid: false; code: 'STRIPE_WEBHOOK_SECRET_MISSING' | 'STRIPE_SIGNATURE_MISSING' | 'STRIPE_SIGNATURE_INVALID' };

export function verifyStripeSignature(input: {
  payload: Buffer;
  signatureHeader: string | undefined;
  secret: string | undefined;
  toleranceSeconds?: number;
}): StripeSignatureVerificationResult {
  if (!input.secret) {
    return { valid: false, code: 'STRIPE_WEBHOOK_SECRET_MISSING' };
  }

  const parsed = parseSignatureHeader(input.signatureHeader);
  if (!parsed) {
    return { valid: false, code: 'STRIPE_SIGNATURE_MISSING' };
  }

  const toleranceSeconds = input.toleranceSeconds ?? 300;
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) {
    return { valid: false, code: 'STRIPE_SIGNATURE_INVALID' };
  }

  const expected = createHmac('sha256', input.secret)
    .update(`${parsed.timestamp}.${input.payload.toString('utf8')}`)
    .digest('hex');

  const expectedBuffer = Buffer.from(expected, 'hex');
  return parsed.signatures.some((signature) => {
    const actualBuffer = Buffer.from(signature, 'hex');
    return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
  })
    ? { valid: true }
    : { valid: false, code: 'STRIPE_SIGNATURE_INVALID' };
}

function parseSignatureHeader(header: string | undefined): { timestamp: number; signatures: string[] } | undefined {
  if (!header) {
    return undefined;
  }

  const parts = Object.fromEntries(header.split(',').map((part) => {
    const [key, value] = part.split('=');
    return [key, value];
  }));
  const timestamp = Number(parts.t);
  const signatures = header
    .split(',')
    .filter((part) => part.startsWith('v1='))
    .map((part) => part.slice(3))
    .filter((value) => /^[a-f0-9]+$/iu.test(value));

  return Number.isFinite(timestamp) && signatures.length > 0 ? { timestamp, signatures } : undefined;
}

type ParsedReversal = {
  kind: 'refund' | 'dispute';
  reference: string;
  blocks: boolean;
  settled?: boolean;
  openedAt?: string;
  amountCents: number;
  chargeAmountCents: number;
  chargeId?: string;
  paymentIntentId?: string;
};

type ParsedStripeWebhookPayload = {
  id: string;
  type: string;
  /** Conta conectada (Connect) de onde veio o aviso; o da assinatura do DZ23 nunca traz. */
  account?: string;
  /** Estorno ou contestação (charge.refunded, refund.failed, charge.dispute.*). */
  reversal?: ParsedReversal;
  /** Fatura: instante em que foi paga (status_transitions.paid_at). */
  invoicePaidAt?: string;
  /** event.created da Stripe (ISO): ordem dos eventos de assinatura (F0-D6d). */
  createdAt?: string;
  /** metadata.interval como veio (para registrar intervalo desconhecido). */
  intervalRaw?: string;
  tenantId?: string;
  companyId?: string;
  planCode?: BillingPlanCode;
  interval?: BillingInterval;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  stripeStatus?: string;
  checkoutSessionId?: string;
  checkoutType?: string;
  ownerEmail?: string;
  ownerName?: string;
  companyName?: string;
  tenantSlug?: string;
  companySlug?: string;
  termsAcceptedAt?: string;
  termsVersion?: string;
  privacyAcceptedAt?: string;
  privacyVersion?: string;
  consentReceivedAt?: string;
  trialClaimId?: string;
  withoutTrial?: boolean;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  trialEndsAt?: string;
  cancelAtPeriodEnd?: boolean;
  /** Preço da assinatura (customer.subscription.*). */
  priceId?: string;
  /** Fatura (invoice.*): valor pago em centavos, motivo e fim do período cobrado. */
  amountPaid?: number;
  billingReason?: string;
  invoicePeriodEnd?: string;
  /** Checkout Session: 'paid', 'unpaid' ou 'no_payment_required'. */
  paymentStatus?: string;
};

// O evento de cobrança guarda o id da Checkout Session só quando o objeto do webhook é uma sessão
// (checkout.session.*); assim a evidência de go-live liga o webhook à sessão sem guardar o payload.
const checkoutSessionOf = (event: ParsedStripeWebhookPayload) => (
  event.type.startsWith('checkout.session.') && event.checkoutSessionId ? { checkoutSessionId: event.checkoutSessionId } : {});

function webhookEventMetadata(event: ParsedStripeWebhookPayload): Record<string, string> {
  return {
    stripeEventId: event.id,
    eventType: event.type,
    ...checkoutSessionOf(event),
  };
}

function parseWebhookPayload(payload: Buffer): ParsedStripeWebhookPayload {
  const parsed = JSON.parse(payload.toString('utf8')) as {
    id?: unknown;
    type?: unknown;
    created?: unknown;
    account?: unknown;
    data?: { object?: Record<string, unknown> & { metadata?: Record<string, unknown> } };
  };

  if (typeof parsed.id !== 'string' || typeof parsed.type !== 'string') {
    throw new StripeWebhookError('STRIPE_WEBHOOK_INVALID_PAYLOAD', 'Stripe webhook payload is invalid.', 400);
  }

  const object = parsed.data?.object;
  const metadata = object?.metadata;
  const customer = stripeObjectId(object?.customer);
  const subscription = stripeSubscriptionId(parsed.type, object);
  const isSubscription = parsed.type.startsWith('customer.subscription.');
  const isInvoice = parsed.type.startsWith('invoice.');
  const snapshot = isSubscription ? stripeSubscriptionSnapshot(object) : {};
  const periodEnd = isInvoice ? invoicePeriodEnd(object) : undefined;
  const created = typeof parsed.created === 'number' && Number.isFinite(parsed.created)
    ? new Date(parsed.created * 1000).toISOString()
    : undefined;
  const reversal = parseReversal(parsed.type, object);
  const paidAt = isInvoice ? (object?.status_transitions as { paid_at?: unknown } | undefined)?.paid_at : undefined;
  return {
    id: parsed.id,
    type: parsed.type,
    ...(stringValue(parsed.account) ? { account: stringValue(parsed.account)! } : {}),
    ...(reversal ? { reversal } : {}),
    ...(typeof paidAt === 'number' && Number.isFinite(paidAt) ? { invoicePaidAt: new Date(paidAt * 1000).toISOString() } : {}),
    ...(created ? { createdAt: created } : {}),
    ...(stringValue(metadata?.interval) ? { intervalRaw: stringValue(metadata?.interval)! } : {}),
    ...(stringValue(object?.id) ? { checkoutSessionId: stringValue(object?.id)! } : {}),
    ...(stringValue(metadata?.checkoutType) ? { checkoutType: stringValue(metadata?.checkoutType)! } : {}),
    ...(stringValue(metadata?.ownerEmail) ? { ownerEmail: stringValue(metadata?.ownerEmail)! } : {}),
    ...(stringValue(metadata?.ownerName) ? { ownerName: stringValue(metadata?.ownerName)! } : {}),
    ...(stringValue(metadata?.companyName) ? { companyName: stringValue(metadata?.companyName)! } : {}),
    ...(stringValue(metadata?.tenantSlug) ? { tenantSlug: stringValue(metadata?.tenantSlug)! } : {}),
    ...(stringValue(metadata?.companySlug) ? { companySlug: stringValue(metadata?.companySlug)! } : {}),
    ...(stringValue(metadata?.termsAcceptedAt) ? { termsAcceptedAt: stringValue(metadata?.termsAcceptedAt)! } : {}),
    ...(stringValue(metadata?.termsVersion) ? { termsVersion: stringValue(metadata?.termsVersion)! } : {}),
    ...(stringValue(metadata?.privacyAcceptedAt) ? { privacyAcceptedAt: stringValue(metadata?.privacyAcceptedAt)! } : {}),
    ...(stringValue(metadata?.privacyVersion) ? { privacyVersion: stringValue(metadata?.privacyVersion)! } : {}),
    ...(stringValue(metadata?.consentReceivedAt) ? { consentReceivedAt: stringValue(metadata?.consentReceivedAt)! } : {}),
    ...(stringValue(metadata?.trialClaimId) ? { trialClaimId: stringValue(metadata?.trialClaimId)! } : {}),
    ...(metadata?.trial === 'none' ? { withoutTrial: true } : {}),
    ...(typeof metadata?.tenantId === 'string' ? { tenantId: metadata.tenantId } : {}),
    ...(typeof metadata?.companyId === 'string' ? { companyId: metadata.companyId } : {}),
    ...(planCodeValue(metadata?.planCode) ? { planCode: planCodeValue(metadata?.planCode)! } : {}),
    ...(intervalValue(metadata?.interval) ? { interval: intervalValue(metadata?.interval)! } : {}),
    ...(customer ? { stripeCustomerId: customer } : {}),
    ...(subscription ? { stripeSubscriptionId: subscription } : {}),
    // Na assinatura, a situação da leitura: o período já pago que a Stripe mostra como teste é assinatura em dia.
    ...(snapshot.status ?? stringValue(object?.status) ? { stripeStatus: snapshot.status ?? stringValue(object?.status)! } : {}),
    ...(snapshot.currentPeriodStart ? { currentPeriodStart: snapshot.currentPeriodStart } : {}),
    ...(snapshot.currentPeriodEnd ? { currentPeriodEnd: snapshot.currentPeriodEnd } : {}),
    ...(snapshot.trialEndsAt ? { trialEndsAt: snapshot.trialEndsAt } : {}),
    ...(snapshot.priceId ? { priceId: snapshot.priceId } : {}),
    ...(typeof object?.cancel_at_period_end === 'boolean' ? { cancelAtPeriodEnd: object.cancel_at_period_end } : {}),
    ...(isInvoice && typeof object?.amount_paid === 'number' ? { amountPaid: object.amount_paid } : {}),
    ...(isInvoice && stringValue(object?.billing_reason) ? { billingReason: stringValue(object?.billing_reason)! } : {}),
    ...(periodEnd ? { invoicePeriodEnd: periodEnd } : {}),
    ...(stringValue(object?.payment_status) ? { paymentStatus: stringValue(object?.payment_status)! } : {}),
  };
}

/** Valores em centavos inteiros, como a Stripe manda; valor que não é inteiro invalida o aviso. */
function parseReversal(type: string, object: Record<string, unknown> | undefined): ParsedReversal | undefined {
  const id = stringValue(object?.id);
  const amount = object?.amount;
  if (!object || !id || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) return undefined;
  const paymentIntentId = stripeObjectId(object.payment_intent);
  const intent = paymentIntentId ? { paymentIntentId } : {};
  if (type === 'charge.refunded') {
    const refunded = object.amount_refunded;
    if (typeof refunded !== 'number' || !Number.isSafeInteger(refunded)) return undefined;
    const full = object.refunded === true || refunded >= amount;
    return { kind: 'refund', reference: id, chargeId: id, ...intent, amountCents: refunded, chargeAmountCents: amount, blocks: full };
  }
  const chargeId = stripeObjectId(object.charge);
  if (type === 'refund.failed') {
    return chargeId ? { kind: 'refund', reference: chargeId, chargeId, ...intent, amountCents: amount, chargeAmountCents: amount, blocks: false } : undefined;
  }
  if (!type.startsWith('charge.dispute.')) return undefined;
  const status = stringValue(object.status);
  const openedAt = moneyTakenAt(object, status);
  return {
    kind: 'dispute', reference: id, ...(chargeId ? { chargeId } : {}), ...intent, ...(openedAt ? { openedAt } : {}),
    amountCents: amount, chargeAmountCents: amount, blocks: disputeBlocks(status), settled: disputeSettled(status),
  };
}

/** Quando a contestação tirou o dinheiro: a primeira retirada do saldo ou, sem ela, a abertura. Só um aviso prévio do banco não tira. */
function moneyTakenAt(dispute: Record<string, unknown>, status: string | undefined): string | undefined {
  if (status === 'prevented' || status?.startsWith('warning_')) return undefined;
  const taken = (Array.isArray(dispute.balance_transactions) ? dispute.balance_transactions as Array<{ amount?: unknown; created?: unknown } | null> : [])
    .flatMap((item) => (typeof item?.amount === 'number' && item.amount < 0 && typeof item.created === 'number' ? [item.created] : []));
  const seconds = taken.length ? Math.min(...taken) : dispute.created;
  return typeof seconds === 'number' && Number.isSafeInteger(seconds) ? new Date(seconds * 1000).toISOString() : undefined;
}

const GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;

function gracePeriodEndsAt(now: Date = new Date()): string {
  return new Date(now.getTime() + GRACE_PERIOD_MS).toISOString();
}

/** Status em que a assinatura já está inadimplente (a carência já está correndo). */
const DELINQUENT_STATUSES = new Set<SubscriptionStatus>(['past_due', 'unpaid', 'paused']);

/**
 * F0-G (M2 da revisão focada): a carência de 7 dias conta do PRIMEIRO past_due do período de
 * inadimplência. Evento repetido (outro invoice.payment_failed, ou um
 * customer.subscription.updated ainda past_due — o cliente provoca isso no Portal, por
 * exemplo alternando "cancelar no fim do período") NÃO estende: o fim já gravado é mantido.
 * O prazo só recomeça depois que a assinatura volta a um estado saudável (active/trialing),
 * o que a Stripe só reporta com a fatura paga e o invoice.paid só aplica com pagamento real.
 */
function pastDueGracePeriodEndsAt(previous: BillingSubscription, now: Date): string {
  if (DELINQUENT_STATUSES.has(previous.status) && previous.gracePeriodEndsAt) return previous.gracePeriodEndsAt;
  return gracePeriodEndsAt(now);
}

function planCodeValue(value: unknown): BillingPlanCode | undefined {
  return value === 'starter' || value === 'professional' || value === 'business' || value === 'enterprise'
    ? value
    : undefined;
}

function intervalValue(value: unknown): BillingInterval | undefined {
  return value === 'monthly' || value === 'sixMonth' || value === 'yearly' ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function stripeObjectId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return stringValue(value);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return stringValue((value as { id?: unknown }).id);
  }
  return undefined;
}

function stripeSubscriptionId(
  eventType: string,
  object: (Record<string, unknown> & { metadata?: Record<string, unknown> }) | undefined,
): string | undefined {
  if (eventType.startsWith('customer.subscription.')) return stringValue(object?.id);
  if (eventType.startsWith('invoice.')) return invoiceSubscriptionId(object);
  return stripeObjectId(object?.subscription);
}

export class StripeWebhookError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'StripeWebhookError';
  }
}
