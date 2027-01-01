import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BillingProvisioningService,
  BillingService,
  InMemoryBillingProvisioningRepository,
  InMemoryBillingRepository,
  InMemoryTrialClaimRepository,
  NullProvisioningEmailSender,
  TrialClaimService,
  TrialHasher,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { buildTestApp } from './helpers/app.js';
import { STRIPE_TEST_SECRET, avisar } from './helpers/billing-stripe-events.js';
import { validEnv } from './helpers/env.js';
import { PRECOS_ENV, StripePlanFake } from './helpers/stripe-plan-fake.js';

/** Contratação pelo site, antes de existir conta: um checkout vivo por e-mail. Stripe simulada; nenhuma chamada externa. */
const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));

const ORIGEM = 'https://app.dz23.com.br';
const CNPJ = '11.222.333/0001-81';
let stripe: StripePlanFake;
let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
beforeEach(() => { stripe = new StripePlanFake(); lugar.client = stripe.client; });
afterEach(async () => { await context?.close(); context = undefined; vi.restoreAllMocks(); });

async function abrir() {
  const repository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(ConfigService.fromEnv(validEnv(PRECOS_ENV)).env), subscriptions: [] });
  const contas = new InMemoryBillingProvisioningRepository();
  let codigo = '';
  const provisioning = new BillingProvisioningService({
    repository: contas, billingRepository: repository, passwordVerifier: {} as never, emailSender: new NullProvisioningEmailSender(), appPublicUrl: ORIGEM,
    trialClaims: new TrialClaimService({
      repository: new InMemoryTrialClaimRepository(), hasher: new TrialHasher('chave-de-teste-com-mais-de-32-caracteres'),
      sender: { sendTrialCode: async (carta) => { codigo = carta.code; return { status: 'sent' }; } },
    }),
  });
  const billing = new BillingService(repository, {
    stripeWebhookSecret: STRIPE_TEST_SECRET, provisioning, checkoutGateway: new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository }),
  });
  context = await buildTestApp({ ...PRECOS_ENV, APP_PUBLIC_URL: ORIGEM, RATE_LIMIT_MAX: '5000' }, { billing, billingProvisioning: provisioning });
  const { app } = context;
  const contratar = async (ownerEmail: string, extra: Record<string, unknown> = { trial: false }) => {
    const response = await app.inject({
      method: 'POST', url: '/api/billing/checkout/public-session',
      payload: {
        ownerEmail, ownerName: 'Pessoa Teste', companyName: 'Empresa Teste', planCode: 'business', interval: 'monthly',
        successUrl: `${ORIGEM}/checkout/success`, cancelUrl: `${ORIGEM}/checkout/cancel`,
        consents: { termsVersion: LEGAL_DOCUMENT_VERSIONS.terms, privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy, acceptedAt: new Date(Date.now() - 60_000).toISOString() },
        ...extra,
      },
    });
    const body = response.json() as { data?: { checkoutSessionId: string }; error?: { code: string } };
    return { status: response.statusCode, id: body.data?.checkoutSessionId ?? '', code: body.error?.code };
  };
  return {
    contratar,
    /** O caminho do teste grátis: pede o código, lê a carta e começa. */
    testar: async (ownerEmail: string) => {
      const pedido = await app.inject({ method: 'POST', url: '/api/billing/checkout/trial-verification', payload: { ownerEmail, document: CNPJ } });
      const { data } = pedido.json() as { data: { verificationId: string } };
      return contratar(ownerEmail, { document: CNPJ, trialVerification: { id: data.verificationId, code: codigo } });
    },
    avisar: async (event: Record<string, unknown>) => (await avisar(app, event)).statusCode,
    conta: (email: string) => contas.findUserByEmail(email),
    abertas: () => [...stripe.sessoes.values()].filter((sessao) => sessao.status === 'open').map((sessao) => sessao.id),
  };
}

describe('contratar pelo site: um checkout vivo por e-mail', () => {
  it('recomeçar encerra o anterior: só o último pode ser pago, e a conta nasce com uma assinatura', async () => {
    const t = await abrir();
    const primeira = await t.contratar('dona@loja.com.br');
    const segunda = await t.contratar(' Dona@Loja.com.br ');
    expect([primeira.status, segunda.status]).toEqual([200, 200]);
    expect(t.abertas()).toEqual([segunda.id]);
    expect(() => stripe.pagarCheckout(primeira.id)).toThrow();
    expect(await t.avisar(stripe.pagarCheckout(segunda.id))).toBe(200);
    expect(await t.conta('dona@loja.com.br')).toBeDefined();
    expect(stripe.cobrando()).toEqual(['price_business_monthly']);
  });

  it('dois cliques ao mesmo tempo: sobra uma sessão aberta', async () => {
    const t = await abrir();
    await Promise.all([t.contratar('dona@loja.com.br'), t.contratar('dona@loja.com.br'), t.contratar('dona@loja.com.br')]);
    expect(t.abertas()).toHaveLength(1);
  });

  it('o checkout de outro e-mail continua aberto', async () => {
    const t = await abrir();
    const [uma, outra] = [await t.contratar('dona@loja.com.br'), await t.contratar('dono@oficina.com.br')];
    expect(t.abertas()).toEqual([uma.id, outra.id]);
  });

  it('já pago, com a conta ainda por nascer: não abre outro, e o aviso da Stripe cria a conta', async () => {
    const t = await abrir();
    const primeira = await t.contratar('dona@loja.com.br');
    const aviso = stripe.pagarCheckout(primeira.id);
    expect(await t.contratar('dona@loja.com.br')).toMatchObject({ status: 409, code: 'BILLING_CHECKOUT_ALREADY_PAID' });
    expect(t.abertas()).toEqual([]);
    expect(await t.avisar(aviso)).toBe(200);
    expect(await t.conta('dona@loja.com.br')).toBeDefined();
    expect(stripe.cobrando()).toHaveLength(1);
  });

  it('teste grátis já confirmado: pedir outro não tira a reserva de quem confirmou', async () => {
    const t = await abrir();
    const aviso = stripe.pagarCheckout((await t.testar('dona@loja.com.br')).id);
    expect(await t.testar('dona@loja.com.br')).toMatchObject({ status: 409, code: 'BILLING_CHECKOUT_ALREADY_PAID' });
    expect(await t.avisar(aviso)).toBe(200);
    expect(await t.conta('dona@loja.com.br')).toBeDefined();
  });

  it('pago no instante em que ia ser encerrado: vale o pagamento', async () => {
    const t = await abrir();
    const primeira = await t.contratar('dona@loja.com.br');
    const { expire } = stripe.client.checkout.sessions;
    stripe.client.checkout.sessions.expire = (async (...args: Parameters<typeof expire>) => { stripe.pagarCheckout(primeira.id); return expire(...args); }) as typeof expire;
    expect(await t.contratar('dona@loja.com.br')).toMatchObject({ status: 409, code: 'BILLING_CHECKOUT_ALREADY_PAID' });
    expect(t.abertas()).toEqual([]);
  });

  it.each(['checkout.sessions.retrieve', 'checkout.sessions.expire'])('Stripe sem resposta em %s: 503, e nenhuma outra sessão abre', async (metodo) => {
    const t = await abrir();
    const primeira = await t.contratar('dona@loja.com.br');
    stripe.falha = { metodo, quando: 'antes' };
    expect(await t.contratar('dona@loja.com.br')).toMatchObject({ status: 503, code: 'BILLING_CHECKOUT_NOT_CONFIRMED' });
    expect(t.abertas()).toEqual([primeira.id]);
    expect((await t.contratar('dona@loja.com.br')).status).toBe(200);
    expect(t.abertas()).toHaveLength(1);
  });

  it('abrir o checkout tem prazo e não repete sozinho; sem resposta, diz que nada foi cobrado', async () => {
    const t = await abrir();
    stripe.falha = { metodo: 'checkout.sessions.create', quando: 'antes' };
    expect(await t.contratar('dona@loja.com.br')).toMatchObject({ status: 503, code: 'BILLING_CHECKOUT_NOT_CONFIRMED' });
    const criar = stripe.chamadas.find((chamada) => chamada.metodo === 'checkout.sessions.create')!;
    expect(criar.options?.maxNetworkRetries).toBe(0);
    expect(criar.options?.timeout).toBeGreaterThan(0);
    expect(criar.options?.timeout).toBeLessThanOrEqual(10_000);
  });
});
