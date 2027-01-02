import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BillingProvisioningService, BillingService, InMemoryBillingProvisioningRepository, InMemoryBillingRepository, NullProvisioningEmailSender, createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { STRIPE_TEST_SECRET, assinado } from './helpers/billing-stripe-events.js';
import { validEnv } from './helpers/env.js';
import { PRECOS_ENV, StripePlanFake } from './helpers/stripe-plan-fake.js';

/*
 * Um endereço de pagamento vigente por empresa (ou por e-mail, no site), garantido na gravação, e não pela trava: aqui a trava não existe, e os
 * pedidos se cruzam em qualquer ordem. Quem paga uma sessão que não é a vigente recebe o dinheiro de volta. Stripe simulada.
 */
const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));

const ORIGEM = 'https://app.dz23.com.br';
const empresa = { tenantId: 't-1', companyId: 'c-1' };
let stripe: StripePlanFake;
beforeEach(() => { stripe = new StripePlanFake(); lugar.client = stripe.client; });

/** Números que parecem sorteados e se repetem a cada rodada. */
const sorteio = (semente: number) => () => { semente = (semente * 1_103_515_245 + 12_345) % 2_147_483_648; return semente / 2_147_483_648; };

function abrir(onde: 'empresa' | 'site') {
  const repository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(ConfigService.fromEnv(validEnv(PRECOS_ENV)).env), subscriptions: [] });
  repository.withUsageLock = (_key, work) => work();
  const provisioning = new BillingProvisioningService({
    repository: new InMemoryBillingProvisioningRepository(), billingRepository: repository, passwordVerifier: {} as never, emailSender: new NullProvisioningEmailSender(), appPublicUrl: ORIGEM,
  });
  const billing = new BillingService(repository, { stripeWebhookSecret: STRIPE_TEST_SECRET, provisioning, checkoutGateway: new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository }) });
  const plano = { planCode: 'business', interval: 'monthly', successUrl: `${ORIGEM}/ok`, cancelUrl: `${ORIGEM}/nao` } as const;
  const quando = new Date().toISOString();
  const entregues: string[] = [];
  const pedir = async () => {
    const { checkoutSessionId } = onde === 'empresa' ? await billing.createCheckoutSession({ ...empresa, ...plano })
      : await billing.createPublicCheckoutSession({
        ...plano, ownerEmail: 'dona@loja.com.br', ownerName: 'Pessoa Teste', companyName: 'Empresa Teste', tenantSlug: 'empresa-teste', companySlug: 'empresa-teste',
        termsAcceptedAt: quando, termsVersion: LEGAL_DOCUMENT_VERSIONS.terms, privacyAcceptedAt: quando, privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
      });
    entregues.push(checkoutSessionId);
    return checkoutSessionId;
  };
  return { repository, pedir, entregues, avisar: (event: Record<string, unknown>) => {
    const { payload, signature } = assinado(event);
    return billing.webhooks.process({ rawBody: payload, signatureHeader: signature });
  } };
}
const abertas = () => [...stripe.sessoes.values()].filter((item) => item.status === 'open').map((item) => String(item.id));
const codigo = (pedido: Promise<string>) => pedido.then(() => 'entregue', (error: { code?: string }) => error.code);
const pagar = (id: string) => stripe.pagarCheckout(id);
/** Só as assinaturas que nasceram de um checkout e continuam cobrando, e o dinheiro que ficou com o DZ23. */
const ficou = () => [...stripe.faturas.values()].filter((item) => item.amount_paid > 0 && !item.estornada).length;

describe.each(['empresa', 'site'] as const)('uma sessão de pagamento vigente (%s)', (onde) => {
  it('pedidos cruzados em qualquer ordem: no máximo um endereço entregue pode ser pago, e é o gravado', async () => {
    const numero = sorteio(onde === 'empresa' ? 7 : 11);
    for (let rodada = 0; rodada < 60; rodada += 1) {
      stripe = new StripePlanFake(rodada * 100); lugar.client = stripe.client;
      const t = abrir(onde);
      const { create, expire, retrieve } = stripe.client.checkout.sessions;
      const atrasar = <A extends unknown[], R>(real: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
        for (let volta = Math.floor(numero() * 12); volta > 0; volta -= 1) await Promise.resolve();
        const feito = await real(...args);
        for (let volta = Math.floor(numero() * 12); volta > 0; volta -= 1) await Promise.resolve();
        return feito;
      };
      Object.assign(stripe.client.checkout.sessions, { create: atrasar(create), expire: atrasar(expire), retrieve: atrasar(retrieve) });
      const fins = await Promise.all(Array.from({ length: 2 + Math.floor(numero() * 3) }, () => codigo(t.pedir())));
      for (const fim of fins) expect(['entregue', 'BILLING_CHECKOUT_REPLACED', 'BILLING_CHECKOUT_NOT_CONFIRMED']).toContain(fim);
      expect(abertas().length, `rodada ${rodada}`).toBeLessThanOrEqual(1);
      for (const id of abertas()) expect(t.entregues).toContain(id);
      const ultima = await t.pedir();
      expect(abertas(), `rodada ${rodada}`).toEqual([ultima]);
    }
  });

  it.each([2, 3])('%i pedidos juntos e nenhum encerramento funciona: pagas todas as sessões, fica uma assinatura cobrando', async (quantos) => {
    const t = abrir(onde);
    stripe.client.checkout.sessions.expire = async () => { throw Object.assign(new Error('sem resposta'), { type: 'StripeConnectionError' }); };
    const fins = await Promise.all(Array.from({ length: quantos }, () => codigo(t.pedir())));
    expect(fins.filter((fim) => fim === 'entregue')).toHaveLength(1);
    expect(abertas()).toHaveLength(quantos);
    const avisos = abertas().map((id) => pagar(id));
    const respostas = [];
    for (const aviso of avisos) respostas.push(await t.avisar(aviso));
    expect(respostas.filter((item) => item.status === 'processed')).toHaveLength(1);
    // Os outros ficam na lista de pagamentos sem acesso, com o motivo.
    expect(respostas.filter((item) => item.status === 'failed').map((item) => item.reasonCode)).toEqual(Array.from({ length: quantos - 1 }, () => 'BILLING_CHECKOUT_NOT_CURRENT'));
    expect(stripe.cobrando()).toEqual(['price_business_monthly']);
    expect(stripe.assinaturas.get(`sub_${t.entregues[0]}`)?.status).toBe('active');
    expect(ficou()).toBe(1);
    // O mesmo aviso de novo não devolve outra vez.
    for (const aviso of avisos) expect((await t.avisar(aviso)).duplicate).toBe(true);
    expect(stripe.de('refunds.create')).toHaveLength(quantos - 1);
  });

  it.each(['subscriptions.cancel', 'refunds.create'].flatMap((metodo) => (['antes', 'depois'] as const).map((quando) => [metodo, quando] as const)))(
    'desfazer o pagamento com a Stripe caindo em %s (%s): o aviso volta e termina, com uma devolução só', async (metodo, quando) => {
      const t = abrir(onde);
      const { expire } = stripe.client.checkout.sessions;
      stripe.client.checkout.sessions.expire = async () => { throw Object.assign(new Error('sem resposta'), { type: 'StripeConnectionError' }); };
      await Promise.all([codigo(t.pedir()), codigo(t.pedir())]);
      stripe.client.checkout.sessions.expire = expire;
      const perdida = abertas().find((id) => !t.entregues.includes(id))!;
      const aviso = pagar(perdida);
      stripe.falha = { metodo, quando };
      await expect(t.avisar(aviso)).rejects.toMatchObject({ statusCode: 503 });
      expect(await t.avisar(aviso)).toMatchObject({ status: 'failed', reasonCode: 'BILLING_CHECKOUT_NOT_CURRENT' });
      expect([stripe.cobrando(), ficou()]).toEqual([[], 0]);
      expect([...stripe.faturas.values()].map((item) => item.devolucao?.cents)).toEqual([[...stripe.faturas.values()][0]!.amount_paid]);
      // A vigente continua podendo ser paga.
      expect(await t.avisar(pagar(t.entregues[0]!))).toMatchObject({ status: 'processed' });
      expect(stripe.cobrando()).toHaveLength(1);
    });

  it.each(['antes', 'depois'] as const)('o banco não confirma a gravação (%s): a sessão é encerrada e o endereço não sai', async (quando) => {
    const t = abrir(onde);
    const real = t.repository.recordCurrentCheckout.bind(t.repository);
    vi.spyOn(t.repository, 'recordCurrentCheckout').mockImplementationOnce(async (...args) => { if (quando === 'depois') await real(...args); throw new Error('sem resposta do banco'); });
    await expect(t.pedir()).rejects.toThrow();
    expect(abertas()).toEqual([]);
    const id = await t.pedir();
    expect(abertas()).toEqual([id]);
  });

  it('paga antes de qualquer sessão ficar gravada: ela vira a vigente, e o pedido em curso perde a vez', async () => {
    const t = abrir(onde);
    const solta = abrir(onde);
    const id = await solta.pedir();
    expect(await t.avisar(pagar(id))).toMatchObject({ status: 'processed' });
    const atrasada = { id: randomUUID(), status: 'recorded' as const, createdAt: new Date().toISOString(), ...(onde === 'empresa'
      ? { ...empresa, eventType: 'checkout_session_created' as const, metadata: { checkoutSessionId: 'cs_atrasada' } }
      : { tenantId: 'public_checkout', eventType: 'public_checkout_session_created' as const, metadata: { checkoutSessionId: 'cs_atrasada', ownerEmail: 'dona@loja.com.br' } }) };
    expect(await t.repository.recordCurrentCheckout(atrasada, undefined)).toBe(false);
    expect(stripe.cobrando()).toHaveLength(1);
  });
});

it('a sessão anterior é paga, e o aviso dela termina, entre a conferência e o encerramento: o novo pedido é recusado e nada mais cobra', async () => {
  const t = abrir('empresa');
  const primeira = await t.pedir();
  const { retrieve } = stripe.client.checkout.sessions;
  let paga = false;
  Object.assign(stripe.client.checkout.sessions, { retrieve: async (...args: Parameters<typeof retrieve>) => {
    if (!paga) { paga = true; expect((await t.avisar(pagar(primeira))).status).toBe('processed'); }
    return retrieve(...args);
  } });
  expect(await codigo(t.pedir())).toBe('BILLING_SUBSCRIPTION_ALREADY_LIVE');
  expect(abertas()).toEqual([]);
  expect(stripe.cobrando()).toHaveLength(1);
  expect(ficou()).toBe(1);
});
