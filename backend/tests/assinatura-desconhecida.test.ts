import { randomUUID } from 'node:crypto';

import { expect, it, vi } from 'vitest';

import { BillingService, InMemoryBillingRepository, createBillingPlansFromEnv } from '../api/src/billing/index.js';
import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DIA, STRIPE_TEST_SECRET, assinado } from './helpers/billing-stripe-events.js';
import { validEnv } from './helpers/env.js';
import { PRECOS_ENV, StripePlanFake } from './helpers/stripe-plan-fake.js';

/*
 * Empresa com uma assinatura que a Stripe não conhece ao lado de outra que ela conhece: os avisos da conhecida terminam, e a desconhecida fica
 * registrada para uma pessoa (lista "O que parou"). Stripe sem resposta é outra coisa: 503, e o aviso volta. Stripe simulada.
 */
const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));
const scope = { tenantId: 't-1', companyId: 'c-1' };
const DESCONHECIDA = 'sub_desconhecida';

async function empresaCom(ordem: string[]) {
  const stripe = new StripePlanFake();
  lugar.client = stripe.client;
  const repository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(ConfigService.fromEnv(validEnv(PRECOS_ENV)).env), subscriptions: [] });
  const billing = new BillingService(repository, { stripeWebhookSecret: STRIPE_TEST_SECRET, checkoutGateway: new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository }) });
  const inicio = Date.now() - 5 * DIA;
  const now = new Date(inicio).toISOString();
  const planId = (await repository.getPlanByCode('starter'))!.id;
  for (const stripeSubscriptionId of ordem) {
    if (stripeSubscriptionId !== DESCONHECIDA) stripe.criar({ id: stripeSubscriptionId, price: 'price_starter_monthly', inicio: Math.floor(inicio / 1000) });
    const { id: billingCustomerId } = await repository.saveCustomer({ id: randomUUID(), ...scope, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
    await repository.saveSubscription({
      id: randomUUID(), ...scope, billingCustomerId, planId, stripeSubscriptionId, status: 'active', interval: 'monthly', currentPeriodStart: now,
      currentPeriodEnd: new Date(inicio + 30 * DIA).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    });
  }
  const registros: unknown[] = [];
  const gravar = repository.recordBillingEvent.bind(repository);
  repository.recordBillingEvent = async (event) => { if (event.eventType === 'subscription_unknown_at_provider') registros.push(event); return gravar(event); };
  const avisar = (aviso: Record<string, unknown>) => {
    const { payload, signature } = assinado(aviso);
    return billing.webhooks.process({ rawBody: payload, signatureHeader: signature }).then(({ status }) => status, (error: { statusCode?: number }) => error.statusCode);
  };
  return { stripe, repository, registros, avisar };
}

it.each([['antes', [DESCONHECIDA, 'sub_boa']], ['depois', ['sub_boa', DESCONHECIDA]], ['entre', ['sub_outra', DESCONHECIDA, 'sub_boa']]])(
  'a desconhecida gravada %s: o aviso da conhecida termina e vale, e a desconhecida vai para uma pessoa', async (_onde, ordem) => {
    const { stripe, repository, registros, avisar } = await empresaCom(ordem);
    const fatura = [...stripe.faturas.keys()].at(-1)!;
    expect(await avisar(stripe.devolver(fatura))).toBe('processed');
    const daFatura = ordem.filter((id) => id !== DESCONHECIDA);
    const movimentos = (await Promise.all(daFatura.map((id) => repository.listPaymentMovements(id)))).flat();
    expect(movimentos).toHaveLength(1);
    expect(registros.length).toBeGreaterThan(0);
    for (const registro of registros) {
      expect(registro).toMatchObject({ ...scope, reasonCode: 'STRIPE_SUBSCRIPTION_UNKNOWN', metadata: { stripeSubscriptionId: DESCONHECIDA } });
    }
  });

it('a Stripe sem resposta não é assinatura desconhecida: 503, nada vai para a lista, e o reenvio termina', async () => {
  const { stripe, registros, avisar } = await empresaCom(['sub_outra', 'sub_boa']);
  const { retrieve } = stripe.client.subscriptions;
  const aviso = stripe.devolver([...stripe.faturas.keys()].at(-1)!);
  Object.assign(stripe.client.subscriptions, { retrieve: async (...args: Parameters<typeof retrieve>) => {
    if (args[0] === 'sub_outra') throw Object.assign(new Error('sem resposta'), { type: 'StripeConnectionError' });
    return retrieve(...args);
  } });
  expect(await avisar(aviso)).toBe(503);
  Object.assign(stripe.client.subscriptions, { retrieve });
  expect(await avisar(aviso)).toBe('processed');
  expect(registros).toEqual([]);
});
