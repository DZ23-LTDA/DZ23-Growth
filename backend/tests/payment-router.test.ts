import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CHARGE_TERMS } from '../shared/src/finance.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';
import { createPaymentProviderRouter, type PaymentRouterEnv } from '../api/src/payments/payment-router.js';
import { startStripeCheckoutSimulator, type StripeCheckoutSimulator } from '../scripts/simuladores/stripe-checkout-simulador.js';

import type { PaymentConnections } from '../api/src/payments/payment-connections.js';
import type * as PixBcbModule from '../api/src/payments/pix-bcb/index.js';

/** F3-FIX2: conta cada adaptador do Pix criado e fechado (o agente mTLS só é liberado no close). */
const pixLife = vi.hoisted(() => ({ created: 0, closed: 0 }));
vi.mock('../api/src/payments/pix-bcb/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof PixBcbModule>();
  return {
    ...original,
    createPixProvider: (...args: Parameters<typeof original.createPixProvider>) => {
      const adapter = original.createPixProvider(...args);
      pixLife.created += 1;
      const close = adapter.close.bind(adapter);
      adapter.close = async () => {
        pixLife.closed += 1;
        await close();
      };
      return adapter;
    },
  };
});

/*
 * F3-E1: roteador de provedores de cobrança. Escolhe o adaptador pelo tipo da cobrança e pela empresa:
 *   boleto_pix → parceiro (Asaas); pix → Pix do BCB (PSP da empresa) ou, sem ele, o parceiro;
 *   cartao_link → Stripe na conta conectada da empresa; pix_automatico → Pix do BCB.
 * Sem configuração → PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503) com "Pronto, aguardando
 * credencial". O roteador devolve também a CHAVE lógica (pix_bcb | parceiro_asaas | stripe) que a cobrança
 * grava — o simulador fala o mesmo contrato e guarda a mesma chave, com `simulated: true`.
 */
const scope = { tenantId: 'tenant-e1', companyId: 'company-a' };
const base: PaymentRouterEnv = {
  NODE_ENV: 'test',
  APP_PUBLIC_URL: 'https://app.dz23.test',
  PAYMENT_PIX_PROVIDER: 'none',
  PIX_SIMULATOR_URL: 'http://127.0.0.1:4630',
  PAYMENT_BOLETO_PROVIDER: 'none',
  PARTNER_SIMULATOR_URL: 'http://127.0.0.1:4640',
  PAYMENT_CARD_PROVIDER: 'none',
};

async function errorOf(promise: Promise<unknown>): Promise<PaymentProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PaymentProviderError) return error;
    throw error;
  }
  throw new Error('esperava erro');
}

let stripe: StripeCheckoutSimulator;
beforeAll(async () => {
  stripe = await startStripeCheckoutSimulator({ apiKey: 'sk_test_roteador', webhookSecret: 'whsec_roteador' });
});
afterAll(async () => {
  await stripe.close();
});

describe('roteador de provedores de cobrança (F3-E1)', () => {
  it.each(['boleto_pix', 'pix', 'cartao_link', 'pix_automatico'] as const)('sem provedor no ambiente: %s → 503 "Pronto, aguardando credencial"', async (kind) => {
    const router = createPaymentProviderRouter({ env: base, connections: NO_PAYMENT_CONNECTIONS });
    const error = await errorOf(router.resolve(scope, kind));
    expect(error.code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
    expect(error.statusCode).toBe(503);
    expect(error.message).toMatch(/Pronto, aguardando credencial/u);
  });

  it('boleto híbrido vai ao parceiro; no simulador a chave continua parceiro_asaas', async () => {
    const router = createPaymentProviderRouter({ env: { ...base, PAYMENT_BOLETO_PROVIDER: 'simulador' }, connections: NO_PAYMENT_CONNECTIONS });
    const resolved = await router.resolve(scope, 'boleto_pix');
    expect(resolved).toMatchObject({ key: 'parceiro_asaas', simulated: true });
    expect(resolved.provider.supports).toContain('boleto_pix');
    expect((await router.forKind(scope, 'boleto_pix')).supports).toContain('boleto_pix');
    expect((await router.partner(scope)).supports).toContain('boleto_pix');
  });

  it('parceiro real sem a chave da subconta da empresa → 503; com a chave → adaptador real', async () => {
    const env = { ...base, PAYMENT_BOLETO_PROVIDER: 'asaas' as const };
    expect((await errorOf(createPaymentProviderRouter({ env, connections: NO_PAYMENT_CONNECTIONS }).resolve(scope, 'boleto_pix'))).code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
    const connections: PaymentConnections = { ...NO_PAYMENT_CONNECTIONS, partner: async (asked) => (asked.companyId === 'company-a' ? { apiKey: '$aact_subconta_a_123' } : undefined) };
    const resolved = await createPaymentProviderRouter({ env, connections }).resolve(scope, 'boleto_pix');
    expect(resolved).toMatchObject({ key: 'parceiro_asaas', simulated: false });
    // A credencial é da empresa: a B não herda a da A.
    expect((await errorOf(createPaymentProviderRouter({ env, connections }).resolve({ ...scope, companyId: 'company-b' }, 'boleto_pix'))).code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
  });

  it('Pix vai ao Pix do BCB quando ligado; sem ele, ao parceiro', async () => {
    const pix = await createPaymentProviderRouter({ env: { ...base, PAYMENT_PIX_PROVIDER: 'simulador', PAYMENT_BOLETO_PROVIDER: 'simulador' }, connections: NO_PAYMENT_CONNECTIONS }).resolve(scope, 'pix');
    expect(pix).toMatchObject({ key: 'pix_bcb', simulated: true });
    await pix.release();
    const partner = await createPaymentProviderRouter({ env: { ...base, PAYMENT_BOLETO_PROVIDER: 'simulador' }, connections: NO_PAYMENT_CONNECTIONS }).resolve(scope, 'pix');
    expect(partner).toMatchObject({ key: 'parceiro_asaas', simulated: true });
    // pix_bcb ligado mas a empresa sem PSP e sem parceiro → aguardando credencial.
    const error = await errorOf(createPaymentProviderRouter({ env: { ...base, PAYMENT_PIX_PROVIDER: 'pix_bcb' }, connections: NO_PAYMENT_CONNECTIONS }).resolve(scope, 'pix'));
    expect(error.code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
  });

  it('Pix Automático só pelo Pix do BCB', async () => {
    const router = createPaymentProviderRouter({ env: { ...base, PAYMENT_PIX_PROVIDER: 'simulador' }, connections: NO_PAYMENT_CONNECTIONS });
    const automatico = await router.pixAutomatico(scope);
    expect(typeof automatico.createMandate).toBe('function');
    expect((await errorOf(createPaymentProviderRouter({ env: { ...base, PAYMENT_BOLETO_PROVIDER: 'simulador' }, connections: NO_PAYMENT_CONNECTIONS }).pixAutomatico(scope))).code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
  });

  it('cartão: Stripe real exige a conta conectada da empresa (stripe_connect); sem ela → 503', async () => {
    const env = { ...base, PAYMENT_CARD_PROVIDER: 'stripe' as const, STRIPE_SECRET_KEY: 'sk_test_plataforma' };
    expect((await errorOf(createPaymentProviderRouter({ env, connections: NO_PAYMENT_CONNECTIONS }).resolve(scope, 'cartao_link'))).code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
    const connections: PaymentConnections = { ...NO_PAYMENT_CONNECTIONS, stripeAccount: async () => 'acct_1EmpresaA2026' };
    expect(await createPaymentProviderRouter({ env, connections }).resolve(scope, 'cartao_link')).toMatchObject({ key: 'stripe', simulated: false });
  });

  it('cartão no simulador leva chargePublicUrl ao retorno do Checkout (success_url/cancel_url)', async () => {
    const env = { ...base, PAYMENT_CARD_PROVIDER: 'simulador' as const, STRIPE_SECRET_KEY: 'sk_test_roteador', STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_roteador', STRIPE_CARD_SIMULATOR_URL: stripe.url };
    const router = createPaymentProviderRouter({ env, connections: NO_PAYMENT_CONNECTIONS });
    const resolved = await router.resolve(scope, 'cartao_link', { chargePublicUrl: 'https://app.dz23.test/cobranca/token-publico' });
    expect(resolved).toMatchObject({ key: 'stripe', simulated: true });
    const chargeId = '6f1f0e1e-1111-4111-8111-000000000001';
    await resolved.provider.createCharge({
      chargeId, kind: 'cartao_link', amountCents: 12_345, dueDate: null, expiresAt: new Date(Date.now() + 23 * 3600_000).toISOString(),
      payer: { name: 'Cliente', document: null, email: null, phone: null, address: null }, description: 'Parcela 1/1', terms: DEFAULT_CHARGE_TERMS, maxInstallments: 3,
    });
    const post = stripe.requests.find((request) => request.method === 'POST' && request.path === '/v1/checkout/sessions');
    expect(post?.form?.success_url).toBe('https://app.dz23.test/cobranca/token-publico?cartao=pago');
    expect(post?.form?.cancel_url).toBe('https://app.dz23.test/cobranca/token-publico?cartao=voltou');
    expect(post?.headers?.['stripe-account']).toBe('acct_simulador');
  });

  it('FIX2: os atalhos forKind/byId/pixAutomatico liberam o recurso do Pix (agente mTLS) a cada uso, até quando a chamada falha', async () => {
    const router = createPaymentProviderRouter({ env: { ...base, PAYMENT_PIX_PROVIDER: 'simulador' }, connections: NO_PAYMENT_CONNECTIONS });
    const before = { ...pixLife };
    const viaKind = await router.forKind(scope, 'pix');
    expect(viaKind.supports).toContain('pix');
    const viaId = await router.byId(scope, 'pix_bcb');
    const automatico = await router.pixAutomatico(scope);
    expect(typeof automatico.createMandate).toBe('function');
    // Sem simulador do Pix no ar: a chamada falha (127.0.0.1), mas o recurso é liberado do mesmo jeito.
    await viaKind.getCharge('txid-inexistente-0000000000001').catch(() => undefined);
    await viaId.cancelCharge('txid-inexistente-0000000000002').catch(() => undefined);
    await automatico.cancelMandate('mandato-inexistente').catch(() => undefined);
    const created = pixLife.created - before.created;
    expect(created).toBeGreaterThan(0);
    expect(pixLife.closed - before.closed).toBe(created);
  });

  it('byId acha pelo id lógico gravado na cobrança; "simulador" sozinho é ambíguo e é recusado', async () => {
    const router = createPaymentProviderRouter({ env: { ...base, PAYMENT_BOLETO_PROVIDER: 'simulador', PAYMENT_PIX_PROVIDER: 'simulador' }, connections: NO_PAYMENT_CONNECTIONS });
    expect((await router.byId(scope, 'parceiro_asaas')).supports).toContain('boleto_pix');
    expect((await router.resolveByKey(scope, 'pix_bcb')).key).toBe('pix_bcb');
    expect((await errorOf(router.byId(scope, 'simulador'))).code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
    expect((await errorOf(router.byId(scope, 'parceiro_outro'))).code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
  });
});
