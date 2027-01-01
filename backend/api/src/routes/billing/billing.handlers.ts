import { successResponse } from '../../core/responses.js';
import { createTenantContextFromRequest } from '../../composition/index.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { countUsersTowardLimit } from '../../billing/index.js';
import { stripeProviderEnvironment } from '../../billing/provider-environment.js';
import { PLAN_PRICES_CENTS } from '../../../../shared/src/plan-matrix.js';
import {
  cancelSubscriptionSchema,
  changePlanSchema,
  createCheckoutSessionSchema,
  createPublicCheckoutSessionSchema,
  createPortalSessionSchema,
  normalizeCheckoutBody,
  planChangePreviewSchema,
  planChangeUndoSchema,
  reconcilePaymentSchema,
  requireCheckoutConsent,
  subscriptionActionSchema,
  trialVerificationSchema,
} from './billing.schemas.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type {
  BillingPlan,
  CancelSubscriptionResult,
  CheckoutSessionResult,
  PlanChangeQuote,
  PlanChangeResult,
  PlanChangeStatus,
  PortalSessionResult,
  StripeConnectWebhookResult,
  StripeWebhookResult,
} from '../../billing/index.js';

export async function handleListBillingPlans(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ plans: BillingPlanResponse[] }>> {
  let plans: BillingPlan[];
  try {
    plans = await app.billing.listPlans();
  } catch (cause) {
    // A causa (banco, rede) fica no log do servidor; o cliente recebe um 503
    // estável para mostrar "Contratação online indisponível agora" (A05).
    // No log vai só o código e o tipo do erro — nada do corpo nem de segredo.
    request.log?.error(
      { code: 'BILLING_PLANS_UNAVAILABLE', errorName: cause instanceof Error ? cause.name : typeof cause },
      'billing plans unavailable',
    );
    throw new BillingRouteValidationError(
      'BILLING_PLANS_UNAVAILABLE',
      'Os planos estão fora do ar no momento. Tente de novo em instantes.',
      503,
      { cause },
    );
  }
  return successResponse({ plans: plans.map((plan) => withCheckoutAvailability(plan, app)) }, request.id);
}

export async function handleCreateCheckoutSession(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<CheckoutSessionResult>> {
  const body = createCheckoutSessionSchema.parse(normalizeCheckoutBody(request.body));
  requirePermission(request, 'billing:manage', {
    tenantId: body.tenantId,
    companyId: body.companyId,
    scope: 'company',
  });
  validateReturnUrl(body.successUrl, allowedBillingReturnOrigins(app));
  validateReturnUrl(body.cancelUrl, allowedBillingReturnOrigins(app));
  // `provider` só aceita 'stripe' (D10); não muda o gateway.
  const { provider: _provider, ...checkoutBody } = body;

  return successResponse(await app.billing.createCheckoutSession({
    ...checkoutBody,
    audit: auditFromRequest(request, body.tenantId, body.companyId),
  }), request.id);
}

export async function handleCreatePublicCheckoutSession(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<CheckoutSessionResult>> {
  requireCheckoutConsent(request.body);
  const body = createPublicCheckoutSessionSchema.parse(normalizeCheckoutBody(request.body));
  validateReturnUrl(body.successUrl, allowedBillingReturnOrigins(app));
  validateReturnUrl(body.cancelUrl, allowedBillingReturnOrigins(app));
  // O aceite gravado é o que o cliente enviou (A03): versões em vigor e o
  // momento do aceite. Segue para o Stripe e para o registro de onboarding,
  // que é único por sessão de checkout. Nenhum IP é guardado.
  const consent = {
    termsAcceptedAt: body.consents.acceptedAt,
    termsVersion: body.consents.termsVersion,
    privacyAcceptedAt: body.consents.acceptedAt,
    privacyVersion: body.consents.privacyVersion,
    // D6b: carimbo do servidor junto do aceite do cliente.
    consentReceivedAt: new Date().toISOString(),
  };
  // `provider` só aceita 'stripe' (D10); não muda o gateway.
  const { provider: _provider, consents: _consents, trial, document, trialVerification, ...checkoutBody } = body;
  if (trial === false) {
    await app.billingProvisioning.ensurePublicCheckoutAllowed({ ...checkoutBody, ...consent });
    const paid = app.billingProvisioning.preparePublicCheckout({ ...checkoutBody, ...consent });
    return successResponse(await app.billing.createPublicCheckoutSession(paid), request.id);
  }

  await app.billing.assertPublicCheckoutNotPaid(body.ownerEmail);
  // A identidade é conferida e reservada ANTES de existir sessão de teste na Stripe.
  const claims = app.billingProvisioning.trialClaims;
  const trialClaimId = await claims.reserve({ ownerEmail: body.ownerEmail, document, verification: trialVerification, ip: request.ip });
  try {
    const input = { ...checkoutBody, ...consent, trialClaimId };
    await app.billingProvisioning.ensurePublicCheckoutAllowed(input);
    const session = await app.billing.createPublicCheckoutSession(app.billingProvisioning.preparePublicCheckout(input));
    await claims.bindCheckout(trialClaimId, session.checkoutSessionId);
    return successResponse(session, request.id);
  } catch (error) {
    await claims.release(trialClaimId);
    throw error;
  }
}

/** Manda o código que confirma o e-mail. A resposta não diz se a pessoa já é cliente. */
export async function handleRequestTrialVerification(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ verificationId: string; expiresAt: string }>> {
  const body = trialVerificationSchema.parse(request.body);
  return successResponse(await app.billingProvisioning.trialClaims.requestCode(body), request.id);
}

export async function handleCreateBillingPortal(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PortalSessionResult>> {
  const body = createPortalSessionSchema.parse(request.body);
  requirePermission(request, 'billing:manage', {
    tenantId: body.tenantId,
    companyId: body.companyId,
    scope: 'company',
  });
  validateReturnUrl(body.returnUrl, allowedBillingReturnOrigins(app));

  return successResponse(await app.billing.createPortalSession({
    ...body,
    audit: auditFromRequest(request, body.tenantId, body.companyId),
  }), request.id);
}

/** Plano atual, troca marcada, troca esperando pagamento e se dá para trocar agora. */
export async function handlePlanChangeStatus(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<PlanChangeStatus>> {
  requireAuthentication(request);
  const scope = { tenantId: request.membershipContext?.tenantId ?? '', companyId: request.membershipContext?.companyId ?? '' };
  requirePermission(request, 'billing:manage', { ...scope, scope: 'company' });
  return successResponse(await app.billing.planChanges.status(scope), request.id);
}

/** Quanto paga agora, quanto passa a pagar e o que já passa do limite do plano pedido. Não muda nada. */
export async function handlePreviewPlanChange(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlanChangeQuote & { limits: Awaited<ReturnType<typeof app.billing.limits.overPlan>> }>> {
  const body = planChangePreviewSchema.parse(normalizeCheckoutBody(request.body));
  const scope = { tenantId: body.tenantId, companyId: body.companyId };
  requirePermission(request, 'billing:manage', { ...scope, scope: 'company' });
  const context = createTenantContextFromRequest(request);
  const [quote, members, companies] = await Promise.all([
    app.billing.planChanges.preview(body),
    app.membership.listCompanyMembers(context, scope),
    app.companies.listCompaniesForTenant(context),
  ]);
  const limits = await app.billing.limits.overPlan({ ...scope, planCode: body.planCode }, { users: countUsersTowardLimit(members), companies: companies.length });
  return successResponse({ ...quote, limits }, request.id);
}

export async function handleChangeBillingPlan(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<PlanChangeResult>> {
  const { prorationDate, ...body } = changePlanSchema.parse(normalizeCheckoutBody(request.body));
  requirePermission(request, 'billing:manage', { tenantId: body.tenantId, companyId: body.companyId, scope: 'company' });
  return successResponse(await app.billing.planChanges.change({
    ...body, ...(prorationDate === undefined ? {} : { prorationDate }), audit: auditFromRequest(request, body.tenantId, body.companyId),
  }), request.id);
}

export async function handleUndoPlanChange(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<PlanChangeStatus>> {
  const body = planChangeUndoSchema.parse(request.body);
  requirePermission(request, 'billing:manage', { ...body, scope: 'company' });
  return successResponse(await app.billing.planChanges.undo({ ...body, audit: auditFromRequest(request, body.tenantId, body.companyId) }), request.id);
}
export async function handleCancelSubscription(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<CancelSubscriptionResult>> {
  const body = cancelSubscriptionSchema.parse(request.body);
  requirePermission(request, 'billing:manage', {
    tenantId: body.tenantId,
    companyId: body.companyId,
    scope: 'company',
  });

  return successResponse(await app.billing.subscriptions.cancelSubscription({
    ...body,
    audit: auditFromRequest(request, body.tenantId, body.companyId),
  }), request.id);
}

export async function handleReactivateSubscription(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<never> {
  const body = subscriptionActionSchema.parse(request.body);
  requirePermission(request, 'billing:manage', {
    tenantId: body.tenantId,
    companyId: body.companyId,
    scope: 'company',
  });

  // F0-D6g: a reativação local nunca acontece (DEC-53): 409 sempre, 404 se não for da empresa.
  return app.billing.subscriptions.reactivateSubscription(body);
}

export async function handleReconcileBillingPayment(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{
  reconciled: boolean;
  paymentStatus: 'paid' | 'pending' | 'expired' | 'not_found';
}>> {
  const body = reconcilePaymentSchema.parse(request.body);
  requirePermission(request, 'billing:manage', {
    tenantId: body.tenantId,
    companyId: body.companyId,
    scope: 'company',
  });
  return successResponse(await app.billing.reconcilePayment(body, { requestId: request.id, ...(request.actor?.id ? { actorId: request.actor.id } : {}) }), request.id);
}

export async function handleStripeWebhook(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<StripeWebhookResult>> {
  const requestWithRawBody = request as FastifyRequest & { rawBody?: Buffer };
  const rawBody = requestWithRawBody.rawBody
    ?? (typeof request.body === 'string' || Buffer.isBuffer(request.body)
    ? request.body
    : JSON.stringify(request.body ?? {}));
  const signatureHeader = request.headers['stripe-signature'];

  return successResponse(await app.billing.webhooks.process({
    rawBody,
    signatureHeader: typeof signatureHeader === 'string' ? signatureHeader : undefined,
  }), request.id);
}

export async function handleStripeConnectWebhook(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<StripeConnectWebhookResult>> {
  const requestWithRawBody = request as FastifyRequest & { rawBody?: Buffer };
  const rawBody = requestWithRawBody.rawBody
    ?? (typeof request.body === 'string' || Buffer.isBuffer(request.body)
      ? request.body
      : JSON.stringify(request.body ?? {}));
  const signatureHeader = request.headers['stripe-signature'];

  return successResponse(await app.billing.connectWebhooks.process({
    rawBody,
    signatureHeader: typeof signatureHeader === 'string' ? signatureHeader : undefined,
  }), request.id);
}

function auditFromRequest(request: FastifyRequest, tenantId: string, companyId: string) {
  return {
    requestId: request.id,
    tenantId,
    companyId,
    ...(request.actor?.id ? { actorId: request.actor.id } : {}),
    ...(request.actor?.role ? { actorRole: request.actor.role } : {}),
  };
}

function validateReturnUrl(url: string, allowedOrigins: ReadonlySet<string>): void {
  const actualOrigin = new URL(url).origin;

  if (!allowedOrigins.has(actualOrigin)) {
    throw new BillingRouteValidationError(
      'BILLING_RETURN_URL_NOT_ALLOWED',
      'O endereço de volta do pagamento não é permitido.',
    );
  }
}

function allowedBillingReturnOrigins(app: FastifyInstance): ReadonlySet<string> {
  const origins = originsFromUrls([
    app.config.get('APP_PUBLIC_URL'),
    app.config.get('CORS_ORIGIN'),
    ...app.config.get('BILLING_RETURN_URL_ORIGINS'),
  ]);

  expandDz23AppOrigins(origins);

  return origins;
}

function originsFromUrls(urls: readonly string[]): Set<string> {
  const origins = new Set<string>();

  for (const rawUrl of urls) {
    const entries = rawUrl.split(',').map((url) => url.trim()).filter(Boolean);

    for (const entry of entries) {
      if (entry === '*') {
        continue;
      }

      try {
        origins.add(new URL(entry).origin);
      } catch {
        // Ignore malformed optional origins. Required URLs are validated by config.
      }
    }
  }

  return origins;
}

function expandDz23AppOrigins(origins: Set<string>): void {
  const officialHosts = new Set(['dz23.com.br', 'www.dz23.com.br', 'app.dz23.com.br']);
  const hasOfficialAppOrigin = [...origins].some((origin) => {
    try {
      return officialHosts.has(new URL(origin).hostname);
    } catch {
      return false;
    }
  });

  if (!hasOfficialAppOrigin) {
    return;
  }

  for (const host of officialHosts) {
    origins.add(`https://${host}`);
  }
}

class BillingRouteValidationError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'BillingRouteValidationError';
  }
}

type CheckoutProvider = 'stripe' | 'none';
type CheckoutEnvironment = 'test' | 'live' | 'unknown';
type BillingPlanResponse = BillingPlan & {
  /** Preço em centavos por ciclo, da matriz comercial (fonte única, A01). */
  prices: { monthly: number; sixMonth: number; yearly: number };
  checkout: {
    provider: CheckoutProvider;
    environment: CheckoutEnvironment;
    monthly: boolean;
    sixMonth: boolean;
    yearly: boolean;
    providers: Array<{
      provider: Exclude<CheckoutProvider, 'none'>;
      environment: CheckoutEnvironment;
      monthly: boolean;
      sixMonth: boolean;
      yearly: boolean;
    }>;
  };
};

function withCheckoutAvailability(plan: BillingPlan, app: FastifyInstance): BillingPlanResponse {
  return { ...withCheckout(plan, app), prices: { ...PLAN_PRICES_CENTS[plan.code] } };
}

function withCheckout(plan: BillingPlan, app: FastifyInstance): Omit<BillingPlanResponse, 'prices'> {
  if (plan.code === 'starter') {
    const stripeAvailable = Boolean(app.config.get('STRIPE_SECRET_KEY'));
    const monthly = stripeAvailable && Boolean(plan.stripeMonthlyPriceId);
    const sixMonth = stripeAvailable && Boolean(plan.stripeSixMonthPriceId);
    const yearly = stripeAvailable && Boolean(plan.stripeYearlyPriceId);
    return {
      ...plan,
      checkout: {
        provider: stripeAvailable ? 'stripe' : 'none',
        environment: stripeAvailable ? stripeProviderEnvironment(app.config.get('STRIPE_SECRET_KEY')) : 'unknown',
        monthly,
        sixMonth,
        yearly,
        providers: stripeAvailable
          ? [{
              provider: 'stripe',
              environment: stripeProviderEnvironment(app.config.get('STRIPE_SECRET_KEY')),
              monthly,
              sixMonth,
              yearly,
            }]
          : [],
      },
    };
  }

  const provider = activeCheckoutProvider(app);
  const providers = availableCheckoutProviders(plan, app);
  if (provider === 'stripe') {
    return {
      ...plan,
      checkout: {
        provider,
        environment: stripeProviderEnvironment(app.config.get('STRIPE_SECRET_KEY')),
        monthly: Boolean(plan.stripeMonthlyPriceId),
        sixMonth: Boolean(plan.stripeSixMonthPriceId),
        yearly: Boolean(plan.stripeYearlyPriceId),
        providers,
      },
    };
  }

  return {
    ...plan,
    checkout: { provider: 'none', environment: 'unknown', monthly: false, sixMonth: false, yearly: false, providers },
  };
}

function availableCheckoutProviders(
  plan: BillingPlan,
  app: FastifyInstance,
): BillingPlanResponse['checkout']['providers'] {
  const providers: BillingPlanResponse['checkout']['providers'] = [];
  if (app.config.get('STRIPE_SECRET_KEY')) {
    providers.push({
      provider: 'stripe',
      environment: stripeProviderEnvironment(app.config.get('STRIPE_SECRET_KEY')),
      monthly: Boolean(plan.stripeMonthlyPriceId),
      sixMonth: Boolean(plan.stripeSixMonthPriceId),
      yearly: Boolean(plan.stripeYearlyPriceId),
    });
  }
  return providers;
}

function activeCheckoutProvider(app: FastifyInstance): CheckoutProvider {
  // BILLING_CHECKOUT_PROVIDER só aceita 'stripe' (D10).
  return app.config.get('STRIPE_SECRET_KEY') ? 'stripe' : 'none';
}
