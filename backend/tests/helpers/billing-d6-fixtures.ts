import { createHmac } from 'node:crypto';

import { LEGAL_DOCUMENT_VERSIONS } from '../../shared/src/legal-versions.js';

import type { StripeSubscriptionSnapshot, StripeWebhookService, SubscriptionStatus } from '../../api/src/billing/index.js';

/*
 * F0-D6h (auditoria da D6g, item 6): montagem de eventos Stripe que as suítes de cobrança
 * D6g/D6h (unitária e contra o Postgres) repetiam. Só dados de teste; nada de segredo real.
 */
export const DAY = 24 * 60 * 60 * 1000;
export const unix = (date: Date) => Math.floor(date.getTime() / 1000);

/** Assina e entrega o evento ao serviço, como a Stripe faria. */
export function signedDelivery(service: StripeWebhookService, secret: string, event: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', secret).update(`${timestamp}.${payload.toString('utf8')}`).digest('hex');
  return service.process({ rawBody: payload, signatureHeader: `t=${timestamp},v1=${signature}` });
}

export function snapshot(status: SubscriptionStatus): StripeSubscriptionSnapshot {
  const now = Date.now();
  return {
    status,
    ...(status === 'trialing' ? { trialEndsAt: new Date(now + 14 * DAY).toISOString() } : {}),
    currentPeriodStart: new Date(now).toISOString(),
    currentPeriodEnd: new Date(now + 30 * DAY).toISOString(),
  };
}

export function subscriptionEvent(id: string, type: string, stripeSubscriptionId: string, status: string, created: Date) {
  return {
    id, type, created: unix(created),
    data: { object: { id: stripeSubscriptionId, object: 'subscription', status, metadata: {}, items: { object: 'list', data: [{ current_period_start: unix(created), current_period_end: unix(new Date(created.getTime() + 30 * DAY)) }] } } },
  };
}

export function invoiceEvent(id: string, stripeSubscriptionId: string) {
  return {
    id, type: 'invoice.paid', created: unix(new Date()),
    data: { object: { id: `in_${id}`, object: 'invoice', amount_paid: 7990, billing_reason: 'subscription_cycle', subscription: stripeSubscriptionId, lines: { data: [] }, metadata: {} } },
  };
}

/** checkout.session.completed do cadastro público (provisiona empresa nova com teste grátis). */
export function publicCheckout(sessionId: string, subscriptionId: string, acceptedAt: string) {
  return {
    id: `evt_checkout_${sessionId}`,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId, object: 'checkout.session', customer: `cus_${sessionId}`, subscription: subscriptionId,
        status: 'complete', payment_status: 'no_payment_required',
        metadata: {
          checkoutType: 'tenant_provisioning', ownerEmail: `${sessionId}@example.com`, ownerName: 'Dona Teste',
          companyName: `Empresa ${sessionId}`, tenantSlug: `empresa-${sessionId}`, companySlug: `empresa-${sessionId}`,
          planCode: 'starter', interval: 'monthly',
          termsAcceptedAt: acceptedAt, termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
          privacyAcceptedAt: acceptedAt, privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
        },
      },
    },
  };
}

/** checkout.session.completed de empresa existente (sessão autenticada, metadata com o escopo). */
export function authenticatedCheckout(sessionId: string, subscriptionId: string, owner: { tenantId: string; companyId: string }) {
  return {
    id: `evt_auth_${sessionId}`,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId, object: 'checkout.session', customer: `cus_${sessionId}`, subscription: subscriptionId,
        status: 'complete', payment_status: 'paid',
        metadata: { ...owner, planCode: 'business', interval: 'monthly' },
      },
    },
  };
}
