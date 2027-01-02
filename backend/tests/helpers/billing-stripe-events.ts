import { createHmac, randomUUID } from 'node:crypto';

import type { BillingRepository, BillingSubscription, SubscriptionStatus } from '../../api/src/billing/index.js';
import type { BillingCheckoutGateway } from '../../api/src/billing/billing.gateway.js';
import type { FastifyInstance } from 'fastify';

import { BillingService, InMemoryBillingRepository, createBillingPlansFromEnv } from '../../api/src/billing/index.js';
import { ConfigService } from '../../api/src/config/config.service.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT } from './access-members.js';
import { validEnv } from './env.js';

/** Assinatura do PRÓPRIO DZ23 em memória e avisos da Stripe entregues pela rota HTTP real. Só dado de teste. */
export const STRIPE_TEST_SECRET = 'whsec_teste';
export const HORA = 3_600_000;
export const DIA = 24 * HORA;

/** O que a Stripe responderia a "este pagamento é de qual assinatura?" (InvoicePayments da versão dahlia). */
export type SegPayment = { stripeSubscriptionId: string; invoiceId: string; periodEnd?: string };

export function segBilling(input: {
  scope?: { tenantId: string; companyId: string };
  status?: SubscriptionStatus;
  stripeSubscriptionId?: string;
  semAssinatura?: boolean;
  extra?: Partial<BillingSubscription>;
  payments?: Record<string, SegPayment>;
  leitorFora?: () => boolean;
  /** Assinaturas cuja renovação foi parada na Stripe; `paradaFora` simula a Stripe sem responder a esse pedido. */
  paradas?: string[];
  retomadas?: string[];
  paradaFora?: () => boolean;
  /** O que acontece enquanto o pedido de parar está a caminho da Stripe. */
  aoParar?: () => Promise<void>;
  /** Parada e retomada do gateway de verdade no lugar das simuladas. */
  renovacao?: { stopSubscriptionRenewal(id: string): Promise<void>; resumeSubscriptionRenewal(id: string): Promise<boolean> }
    & Pick<BillingCheckoutGateway, 'cancelSubscription'>;
  /** O gateway inteiro (o de verdade, com a Stripe simulada) no lugar do simulado. */
  gateway?: (repository: BillingRepository) => BillingCheckoutGateway;
  /** STRIPE_PRICE_* que ligam planos a preços. */
  precos?: NodeJS.ProcessEnv;
  /** O que a Stripe devolve ao ler um aviso pelo código. */
  avisos?: (id: string) => Promise<unknown>;
  /** Outro repositório (Postgres) no lugar do de memória. */
  repository?: BillingRepository;
} = {}): { billing: BillingService; repository: BillingRepository; subscription: BillingSubscription } {
  const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv(input.precos)).env);
  const scope = input.scope ?? { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
  const now = Date.now();
  const subscription: BillingSubscription = {
    id: randomUUID(), ...scope, billingCustomerId: randomUUID(), planId: plans.find((plan) => plan.code === 'business')!.id,
    stripeSubscriptionId: input.stripeSubscriptionId ?? 'sub_seg_1', status: input.status ?? 'active', interval: 'monthly',
    currentPeriodStart: new Date(now - 5 * DIA).toISOString(), currentPeriodEnd: new Date(now + 25 * DIA).toISOString(),
    cancelAtPeriodEnd: false, createdAt: new Date(now - 5 * DIA).toISOString(), updatedAt: new Date(now - 5 * DIA).toISOString(),
    ...(input.extra ?? {}),
  };
  const repository = input.repository ?? new InMemoryBillingRepository({ plans, subscriptions: input.semAssinatura ? [] : [subscription] });
  const indisponivel = async (): Promise<never> => { throw new Error('não usado no teste'); };
  const gateway = {
    createCheckoutSession: indisponivel, createPublicCheckoutSession: indisponivel, createPortalSession: indisponivel,
    resolvePaymentSubscription: async (payment: { paymentIntentId?: string; chargeId?: string }) => {
      if (input.leitorFora?.()) throw Object.assign(new Error('rede'), { type: 'StripeConnectionError' });
      return input.payments?.[payment.paymentIntentId ?? ''];
    },
    stopSubscriptionRenewal: async (id: string) => {
      if (input.renovacao) return input.renovacao.stopSubscriptionRenewal(id);
      if (input.paradaFora?.()) throw Object.assign(new Error('rede'), { type: 'StripeConnectionError' });
      await input.aoParar?.();
      input.paradas?.push(id);
    },
    resumeSubscriptionRenewal: async (id: string) => {
      if (input.renovacao) return input.renovacao.resumeSubscriptionRenewal(id);
      input.retomadas?.push(id);
      return true;
    },
    ...(input.avisos ? { retrieveEvent: input.avisos } : {}),
    ...(input.renovacao?.cancelSubscription ? { cancelSubscription: input.renovacao.cancelSubscription.bind(input.renovacao) } : {}),
  };
  return { billing: new BillingService(repository, { stripeWebhookSecret: STRIPE_TEST_SECRET, checkoutGateway: input.gateway?.(repository) ?? gateway }), repository, subscription };
}

/** Entrega o aviso em POST /api/webhooks/stripe, assinado como a Stripe assina. `secret` errado = aviso que não veio da Stripe. */
/** O aviso como a Stripe o manda: o corpo e a assinatura dele. */
export function assinado(event: Record<string, unknown>, secret = STRIPE_TEST_SECRET): { payload: string; signature: string } {
  const payload = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  return { payload, signature: `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex')}` };
}

export async function avisar(app: FastifyInstance, event: Record<string, unknown>, secret = STRIPE_TEST_SECRET) {
  const { payload, signature } = assinado(event, secret);
  return app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, payload });
}

const s = (at: number) => Math.floor(at / 1000);

export function estorno(input: { id?: string; at?: number; amount?: number; refunded?: number; charge?: string; intent?: string }) {
  const amount = input.amount ?? 7_990;
  const refunded = input.refunded ?? amount;
  return {
    id: input.id ?? `evt_${randomUUID()}`, type: 'charge.refunded', created: s(input.at ?? Date.now()), livemode: false,
    data: { object: { id: input.charge ?? 'ch_1', object: 'charge', amount, amount_captured: amount, amount_refunded: refunded, refunded: refunded >= amount, currency: 'brl', payment_intent: input.intent ?? 'pi_1', metadata: {} } },
  };
}

export function contestacao(input: { type?: string; status?: string; at?: number; id?: string }) {
  return {
    id: input.id ?? `evt_${randomUUID()}`, type: input.type ?? 'charge.dispute.created', created: s(input.at ?? Date.now()), livemode: false,
    data: { object: { id: 'dp_1', object: 'dispute', amount: 7_990, currency: 'brl', charge: 'ch_1', payment_intent: 'pi_1', status: input.status ?? 'needs_response', metadata: {} } },
  };
}

export function faturaPaga(input: { id?: string; invoice?: string; at?: number; paidAt?: number; amount?: number; reason?: string; stripeSubscriptionId?: string; periodEnd?: number }) {
  const at = input.at ?? Date.now();
  return {
    id: input.id ?? `evt_${randomUUID()}`, type: 'invoice.paid', created: s(at), livemode: false,
    data: { object: {
      id: input.invoice ?? 'in_1', object: 'invoice', amount_paid: input.amount ?? 7_990, currency: 'brl', billing_reason: input.reason ?? 'subscription_cycle',
      status_transitions: { paid_at: s(input.paidAt ?? at) },
      parent: { subscription_details: { subscription: input.stripeSubscriptionId ?? 'sub_seg_1' } },
      lines: { data: [{ period: { start: s(at), end: s(input.periodEnd ?? at + 30 * DIA) } }] }, metadata: {},
    } },
  };
}

export function assinaturaEvento(input: { type?: string; status?: string; at?: number; stripeSubscriptionId?: string }) {
  const at = input.at ?? Date.now();
  return {
    id: `evt_${randomUUID()}`, type: input.type ?? 'customer.subscription.updated', created: s(at), livemode: false,
    data: { object: {
      id: input.stripeSubscriptionId ?? 'sub_seg_1', object: 'subscription', status: input.status ?? 'active', metadata: {},
      items: { object: 'list', data: [{ current_period_start: s(at), current_period_end: s(at + 30 * DIA) }] },
    } },
  };
}
