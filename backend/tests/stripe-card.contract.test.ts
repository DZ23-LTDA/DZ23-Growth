import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_CHARGE_TERMS } from '../shared/src/finance.js';
import { PaymentProviderError, type CreateChargeInput } from '../api/src/payments/payment-provider.port.js';
import {
  STRIPE_CARD_MAX_INSTALLMENTS,
  StripeCardLinkAdapter,
  createStripeCardLinkAdapter,
  type StripeCardLinkAdapterOptions,
} from '../api/src/payments/stripe-card/index.js';
import { startStripeCheckoutSimulator, type StripeCheckoutSimulator } from '../scripts/simuladores/stripe-checkout-simulador.js';

/*
 * F3-E4: teste de CONTRATO do link de cartão em até 12x (Stripe Checkout em conta conectada).
 * Roda contra o simulador local (HTTP de verdade em 127.0.0.1; nada sai da máquina), que responde
 * nos MESMOS caminhos e formatos da API do Stripe usados pelo adaptador:
 *   POST /v1/checkout/sessions            (form-urlencoded; cabeçalhos Stripe-Account e Idempotency-Key)
 *   GET  /v1/checkout/sessions/{id}
 *   POST /v1/checkout/sessions/{id}/expire
 *   GET  /v1/accounts/{id}                (teste de saúde: não lê cliente nem gera custo)
 * e assina os eventos como o Stripe (`Stripe-Signature: t=…,v1=…`). Os valores de chave, conta e
 * segredo abaixo são SINTÉTICOS do teste. O bloco "sandbox" só roda com STRIPE_CARD_SANDBOX_KEY e
 * STRIPE_CARD_SANDBOX_ACCOUNT (modo de teste do Stripe); sem elas, `skip` ("aguardando credencial").
 */

const API_KEY = 'sk_test_sintetico_e4';
const ACCOUNT = 'acct_1SinteticoEmpresaA';
const OTHER_ACCOUNT = 'acct_1SinteticoEmpresaB';
const WEBHOOK_SECRET = 'whsec_sintetico_connect_e4';
const OTHER_SECRET = 'whsec_outro_segredo';

let simulator: StripeCheckoutSimulator;
let receiver: Server;
let receiverUrl: string;
const delivered: Array<{ body: string; signature: string | undefined }> = [];

beforeAll(async () => {
  receiver = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      delivered.push({ body: Buffer.concat(chunks).toString('utf8'), signature: request.headers['stripe-signature'] as string | undefined });
      response.writeHead(200).end('{}');
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/webhook`;
  simulator = await startStripeCheckoutSimulator({ apiKey: API_KEY, webhookSecret: WEBHOOK_SECRET, webhookUrl: receiverUrl });
});

afterAll(async () => {
  await simulator.close();
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
});

function adapter(overrides: Partial<StripeCardLinkAdapterOptions> = {}): StripeCardLinkAdapter {
  return new StripeCardLinkAdapter({
    mode: 'simulador',
    baseUrl: simulator.url,
    secretKey: API_KEY,
    connectedAccountId: ACCOUNT,
    webhookSecret: WEBHOOK_SECRET,
    successUrl: 'http://127.0.0.1:5173/cobranca/obrigado',
    cancelUrl: 'http://127.0.0.1:5173/cobranca/voltar',
    ...overrides,
  });
}

let sequence = 0;
function input(overrides: Partial<CreateChargeInput> = {}): CreateChargeInput {
  sequence += 1;
  return {
    chargeId: `0193e4a0-0000-8000-8000-${String(sequence).padStart(12, '0')}`,
    kind: 'cartao_link',
    amountCents: 123_456,
    dueDate: '2027-03-15',
    payer: { name: 'Cliente Sintético', document: null, email: 'cliente@exemplo.test', phone: null, address: null },
    description: 'Parcela 1/3 do pedido 42',
    terms: DEFAULT_CHARGE_TERMS,
    maxInstallments: 12,
    ...overrides,
  };
}

async function errorOf(promise: Promise<unknown> | (() => unknown)): Promise<PaymentProviderError> {
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (error) {
    if (error instanceof PaymentProviderError) return error;
    throw error;
  }
  throw new Error('esperava PaymentProviderError');
}

function sign(body: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

function eventBody(type: string, object: Record<string, unknown>, account: string | undefined = ACCOUNT): string {
  return JSON.stringify({ id: `evt_${type.replace(/\W/gu, '_')}_${sequence}`, object: 'event', type, ...(account ? { account } : {}), created: 1_800_000_000, data: { object } });
}

async function pay(sessionId: string): Promise<{ eventId: string; body: string; signature: string }> {
  const response = await fetch(`${simulator.url}/__sim/sessions/${sessionId}/pagar`, { method: 'POST' });
  expect(response.status).toBe(200);
  return (await response.json()) as { eventId: string; body: string; signature: string };
}

describe('contrato do link de cartão (Stripe Checkout em conta conectada, simulador local)', () => {
  it('provedor stripe que só atende cartao_link; teto de 12 parcelas', () => {
    const provider = adapter();
    expect(provider.id).toBe('stripe');
    expect(provider.supports).toEqual(['cartao_link']);
    expect(STRIPE_CARD_MAX_INSTALLMENTS).toBe(12);
  });

  it('cria a sessão em BRL, modo pagamento, só cartão, parcelas ligadas, na conta conectada e com chave de idempotência = chargeId', async () => {
    const before = simulator.requests.length;
    const charge = input();
    const created = await adapter().createCharge(charge);

    expect(created.status).toBe('ativa');
    expect(created.providerChargeId).toMatch(/^cs_test_/u);
    expect(created.checkoutUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/c\/pay\/cs_test_/u);
    expect(created.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);

    const request = simulator.requests[before]!;
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/v1/checkout/sessions');
    expect(request.headers['stripe-account']).toBe(ACCOUNT);
    expect(request.headers['idempotency-key']).toBe(charge.chargeId);
    expect(request.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(request.form).toMatchObject({
      mode: 'payment',
      'payment_method_types[0]': 'card',
      'payment_method_options[card][installments][enabled]': 'true',
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': 'brl',
      'line_items[0][price_data][unit_amount]': '123456',
      'line_items[0][price_data][product_data][name]': 'Parcela 1/3 do pedido 42',
      client_reference_id: charge.chargeId,
      'metadata[chargeId]': charge.chargeId,
      'metadata[maxInstallments]': '12',
      'payment_intent_data[metadata][chargeId]': charge.chargeId,
      'payment_intent_data[metadata][dz23Surface]': 'checkout',
      customer_email: 'cliente@exemplo.test',
      locale: 'pt-BR',
    });
  });

  it('à vista (maxInstallments 1) não liga as parcelas', async () => {
    const before = simulator.requests.length;
    await adapter().createCharge(input({ maxInstallments: 1 }));
    expect(simulator.requests[before]!.form['payment_method_options[card][installments][enabled]']).toBe('false');
  });

  it('mesmo chargeId duas vezes devolve a MESMA sessão (idempotência no Stripe)', async () => {
    const charge = input();
    const first = await adapter().createCharge(charge);
    const second = await adapter().createCharge(charge);
    expect(second.providerChargeId).toBe(first.providerChargeId);
    expect(simulator.sessionCount(charge.chargeId)).toBe(1);
  });

  it('expiresAt dado por quem chama: duas chamadas iguais com o relógio andando mandam corpo IDÊNTICO (sem idempotency_error)', async () => {
    const real = Date.now();
    let clock = real;
    const provider = adapter({ now: () => new Date(clock) });
    const expiresAt = new Date(Math.floor((real + 2 * 3600_000) / 1000) * 1000).toISOString();
    const charge = input({ expiresAt });
    const before = simulator.requests.length;
    const first = await provider.createCharge(charge);
    clock = real + 50 * 60_000;
    const second = await provider.createCharge(charge);
    const posts = simulator.requests.slice(before).filter((request) => request.method === 'POST' && request.path === '/v1/checkout/sessions');
    expect(posts).toHaveLength(2);
    expect(posts[1]!.form).toEqual(posts[0]!.form);
    expect(posts[0]!.form.expires_at).toBe(String(Date.parse(expiresAt) / 1000));
    expect(second.providerChargeId).toBe(first.providerChargeId);
    expect(simulator.sessionCount(charge.chargeId)).toBe(1);
  });

  it('sem expiresAt, a expiração é arredondada para a hora cheia: repetir na mesma hora manda corpo IDÊNTICO', async () => {
    const real = Date.now();
    const hourStart = real - (real % 3600_000);
    let clock = hourStart + 1_000;
    const provider = adapter({ now: () => new Date(clock) });
    const charge = input();
    const before = simulator.requests.length;
    const first = await provider.createCharge(charge);
    clock = hourStart + 50 * 60_000;
    const second = await provider.createCharge(charge);
    const posts = simulator.requests.slice(before).filter((request) => request.method === 'POST' && request.path === '/v1/checkout/sessions');
    expect(posts[1]!.form).toEqual(posts[0]!.form);
    expect(Number(posts[0]!.form.expires_at) % 3600).toBe(0);
    expect(second.providerChargeId).toBe(first.providerChargeId);
  });

  it('expiresAt inválido, já vencido ou além de 24 h → 422 sem chamar o Stripe', async () => {
    const before = simulator.requests.length;
    const now = Date.now();
    for (const expiresAt of ['amanhã', new Date(now - 1_000).toISOString(), new Date(now + 25 * 3600_000).toISOString()]) {
      const error = await errorOf(adapter().createCharge(input({ expiresAt })));
      expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
    }
    expect(simulator.requests.length).toBe(before);
  });

  it('expiresAt a menos de 30 minutos → 422 sem chamar o Stripe (o Stripe recusa link com menos de 30 min; auditoria da onda 2)', async () => {
    const before = simulator.requests.length;
    const now = Date.now();
    for (const minutes of [1, 29]) {
      const error = await errorOf(adapter().createCharge(input({ expiresAt: new Date(now + minutes * 60_000).toISOString() })));
      expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(error.statusCode).toBe(422);
    }
    expect(simulator.requests.length).toBe(before);
  });

  it.each([13, 0, 2.5])('maxInstallments %s → 422 sem chamar o Stripe', async (maxInstallments) => {
    const before = simulator.requests.length;
    const error = await errorOf(adapter().createCharge(input({ maxInstallments })));
    expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
    expect(error.statusCode).toBe(422);
    expect(simulator.requests.length).toBe(before);
  });

  it('tipo diferente de cartao_link, valor abaixo do mínimo do Stripe (R$ 0,50) ou prazo fora de 30 min–24 h → 422 sem chamada', async () => {
    const before = simulator.requests.length;
    for (const bad of [input({ kind: 'pix' }), input({ amountCents: 49 }), input({ amountCents: 1.5 }), input({ expiresInSeconds: 60 }), input({ expiresInSeconds: 25 * 3600 })]) {
      const error = await errorOf(adapter().createCharge(bad));
      expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(error.statusCode).toBe(422);
    }
    expect(simulator.requests.length).toBe(before);
  });

  it('pagamento simulado gera charge.paid assinado com o valor pago, entregue no webhook configurado', async () => {
    const provider = adapter();
    const created = await provider.createCharge(input({ amountCents: 98_765 }));
    const paid = await pay(created.providerChargeId);

    const delivery = delivered.find((item) => item.body === paid.body);
    expect(delivery?.signature).toBe(paid.signature);
    expect(paid.signature).toMatch(/^t=\d+,v1=[a-f0-9]{64}$/u);

    const events = provider.verifyWebhook(Buffer.from(paid.body), { 'stripe-signature': paid.signature });
    expect(events).toEqual([
      { eventId: paid.eventId, type: 'charge.paid', providerChargeId: created.providerChargeId, paidCents: 98_765, paidAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u) },
    ]);

    const fetched = await provider.getCharge(created.providerChargeId);
    expect(fetched).toMatchObject({ providerChargeId: created.providerChargeId, status: 'paga', paidCents: 98_765 });
  });

  it('assinatura de outro segredo, carimbo de 6 minutos atrás, cabeçalho ausente ou corpo trocado → 400 PAYMENT_WEBHOOK_SIGNATURE_INVALID', async () => {
    const provider = adapter();
    const body = eventBody('checkout.session.completed', { id: 'cs_test_x', object: 'checkout.session', payment_status: 'paid', status: 'complete', amount_total: 100, currency: 'brl', metadata: {} });
    const cases: Array<Record<string, string | undefined>> = [
      { 'stripe-signature': sign(body, OTHER_SECRET) },
      { 'stripe-signature': sign(body, WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 6 * 60) },
      {},
    ];
    for (const headers of cases) {
      const error = await errorOf(() => provider.verifyWebhook(Buffer.from(body), headers));
      expect(error.code).toBe('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
      expect(error.statusCode).toBe(400);
    }
    const tampered = body.replace('"amount_total":100', '"amount_total":999999');
    const error = await errorOf(() => provider.verifyWebhook(Buffer.from(tampered), { 'stripe-signature': sign(body, WEBHOOK_SECRET) }));
    expect(error.code).toBe('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
  });

  it('sem segredo de webhook configurado, nenhum evento é aceito', async () => {
    const body = eventBody('checkout.session.expired', { id: 'cs_test_y', object: 'checkout.session' });
    const error = await errorOf(() => adapter({ webhookSecret: undefined }).verifyWebhook(Buffer.from(body), { 'stripe-signature': sign(body, WEBHOOK_SECRET) }));
    expect(error.code).toBe('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
  });

  it('evento assinado de OUTRA conta conectada é recusado pelo adaptador da empresa', async () => {
    const body = eventBody('checkout.session.completed', { id: 'cs_test_z', object: 'checkout.session', payment_status: 'paid', status: 'complete', amount_total: 100, currency: 'brl' }, OTHER_ACCOUNT);
    const error = await errorOf(() => adapter().verifyWebhook(Buffer.from(body), { 'stripe-signature': sign(body, WEBHOOK_SECRET) }));
    expect(error.code).toBe('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
  });

  it('mapeia expirada, reembolso, pagamento assíncrono e ignora sessão concluída sem pagamento e eventos fora do escopo', () => {
    const provider = adapter();
    const check = (body: string) => provider.verifyWebhook(Buffer.from(body), { 'stripe-signature': sign(body, WEBHOOK_SECRET) });

    expect(check(eventBody('checkout.session.expired', { id: 'cs_test_exp', object: 'checkout.session', status: 'expired' }))).toEqual([
      { eventId: expect.any(String), type: 'charge.expired', providerChargeId: 'cs_test_exp', occurredAt: '2027-01-15T08:00:00.000Z' },
    ]);
    expect(check(eventBody('checkout.session.async_payment_succeeded', { id: 'cs_test_async', object: 'checkout.session', status: 'complete', payment_status: 'paid', amount_total: 5000, currency: 'brl' }))).toEqual([
      { eventId: expect.any(String), type: 'charge.paid', providerChargeId: 'cs_test_async', paidCents: 5000, paidAt: '2027-01-15T08:00:00.000Z' },
    ]);
    // Estorno: o chargeId do DZ23 vem do metadata da cobrança (herdado do PaymentIntent) ou do PaymentIntent expandido.
    expect(check(eventBody('charge.refunded', { id: 'ch_1', object: 'charge', payment_intent: 'pi_1', metadata: { chargeId: 'dz23-charge-1', dz23Surface: 'checkout' } }))).toEqual([
      { eventId: expect.any(String), type: 'charge.refunded', providerChargeId: 'pi_1', chargeId: 'dz23-charge-1', occurredAt: '2027-01-15T08:00:00.000Z' },
    ]);
    expect(check(eventBody('charge.refunded', { id: 'ch_2', object: 'charge', payment_intent: { id: 'pi_2r', object: 'payment_intent', metadata: { chargeId: 'dz23-charge-2' } }, metadata: {} }))).toEqual([
      { eventId: expect.any(String), type: 'charge.refunded', providerChargeId: 'pi_2r', chargeId: 'dz23-charge-2', occurredAt: '2027-01-15T08:00:00.000Z' },
    ]);
    // Sem chargeId em lugar nenhum: só os fallbacks (sessão gravada no metadata, depois o PaymentIntent).
    expect(check(eventBody('charge.refunded', { id: 'ch_3', object: 'charge', payment_intent: 'pi_3r', metadata: { dz23CheckoutSessionId: 'cs_test_ref' } }))).toEqual([
      { eventId: expect.any(String), type: 'charge.refunded', providerChargeId: 'cs_test_ref', occurredAt: '2027-01-15T08:00:00.000Z' },
    ]);
    // REQ-F3-020: o total já estornado vem junto; parcial sem o total fica marcado como desconhecido.
    for (const [fields, refundedTotalCents] of [[{ amount_refunded: 1_500, refunded: false }, 1_500], [{ amount_refunded: 9_000, refunded: true }, 9_000], [{ refunded: false }, null]] as const) {
      expect(check(eventBody('charge.refunded', { id: 'ch_p', object: 'charge', payment_intent: 'pi_p', metadata: {}, ...fields }))).toMatchObject([{ type: 'charge.refunded', refundedTotalCents }]);
    }
    expect(check(eventBody('charge.refunded', { id: 'ch_4', object: 'charge', payment_intent: 'pi_4r', metadata: {} }))).toEqual([
      { eventId: expect.any(String), type: 'charge.refunded', providerChargeId: 'pi_4r', occurredAt: '2027-01-15T08:00:00.000Z' },
    ]);
    // Sessão concluída ainda sem pagamento (método assíncrono): nada a baixar.
    expect(check(eventBody('checkout.session.completed', { id: 'cs_test_unpaid', object: 'checkout.session', status: 'complete', payment_status: 'unpaid', amount_total: 5000, currency: 'brl' }))).toEqual([]);
    // PaymentIntent nascido do Checkout: a baixa vem do evento da sessão (nunca duas baixas).
    expect(check(eventBody('payment_intent.succeeded', { id: 'pi_2', object: 'payment_intent', amount_received: 5000, currency: 'brl', metadata: { dz23Surface: 'checkout' } }))).toEqual([]);
    expect(check(eventBody('payment_intent.succeeded', { id: 'pi_3', object: 'payment_intent', amount_received: 7000, currency: 'brl', metadata: { dz23Surface: 'payment_intent' } }))).toEqual([
      { eventId: expect.any(String), type: 'charge.paid', providerChargeId: 'pi_3', paidCents: 7000, paidAt: '2027-01-15T08:00:00.000Z' },
    ]);
    expect(check(eventBody('account.updated', { id: ACCOUNT, object: 'account' }))).toEqual([]);
  });

  it('estorno no simulador (como no Stripe real, sem id da sessão no metadata) casa com a cobrança pelo chargeId do DZ23', async () => {
    const provider = adapter();
    const charge = input({ amountCents: 4_321 });
    const created = await provider.createCharge(charge);
    await pay(created.providerChargeId);
    const response = await fetch(`${simulator.url}/__sim/sessions/${created.providerChargeId}/reembolsar`, { method: 'POST' });
    expect(response.status).toBe(200);
    const refund = (await response.json()) as { eventId: string; body: string; signature: string };
    expect(refund.body).not.toContain('dz23CheckoutSessionId');
    expect(refund.body).not.toContain(created.providerChargeId);
    expect(provider.verifyWebhook(Buffer.from(refund.body), { 'stripe-signature': refund.signature })).toEqual([
      { eventId: refund.eventId, type: 'charge.refunded', providerChargeId: expect.stringMatching(/^pi_/u), chargeId: charge.chargeId, occurredAt: expect.any(String), refundedTotalCents: expect.any(Number) },
    ]);
  });

  it('pagamento em moeda diferente de BRL é recusado como resposta inválida (nunca baixa valor convertido)', async () => {
    const body = eventBody('checkout.session.completed', { id: 'cs_test_usd', object: 'checkout.session', status: 'complete', payment_status: 'paid', amount_total: 100, currency: 'usd' });
    const error = await errorOf(() => adapter().verifyWebhook(Buffer.from(body), { 'stripe-signature': sign(body, WEBHOOK_SECRET) }));
    expect(error.code).toBe('PAYMENT_PROVIDER_INVALID_RESPONSE');
  });

  it('cancelar expira a sessão aberta; cancelar sessão já paga → 422', async () => {
    const provider = adapter();
    const open = await provider.createCharge(input());
    await provider.cancelCharge(open.providerChargeId);
    expect((await provider.getCharge(open.providerChargeId)).status).toBe('expirada');

    const paidCharge = await provider.createCharge(input());
    await pay(paidCharge.providerChargeId);
    const error = await errorOf(provider.cancelCharge(paidCharge.providerChargeId));
    expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
    expect(error.statusCode).toBe(422);
  });

  it('sessão de outra conta conectada não é encontrada (404 do Stripe → 422 rejeitada)', async () => {
    const created = await adapter().createCharge(input());
    const error = await errorOf(adapter({ connectedAccountId: OTHER_ACCOUNT }).getCharge(created.providerChargeId));
    expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
  });

  it('sem chave da plataforma ou sem conta conectada da empresa → 503 PAYMENT_PROVIDER_NOT_CONFIGURED sem chamada; saúde "nao_configurado"', async () => {
    const before = simulator.requests.length;
    for (const provider of [adapter({ secretKey: undefined }), adapter({ connectedAccountId: undefined })]) {
      const error = await errorOf(provider.createCharge(input()));
      expect(error.code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
      expect(error.statusCode).toBe(503);
      expect((await provider.healthCheck()).status).toBe('nao_configurado');
    }
    expect(simulator.requests.length).toBe(before);
  });

  it('erros mapeados: 401 → AUTH, 503 → UNAVAILABLE, lento → TIMEOUT, corpo inválido → INVALID_RESPONSE', async () => {
    const wrongKey = await errorOf(adapter({ secretKey: 'sk_test_errada' }).createCharge(input()));
    expect(wrongKey.code).toBe('PAYMENT_PROVIDER_AUTH');

    simulator.failNext(503);
    const down = await errorOf(adapter().createCharge(input()));
    expect(down.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    expect(down.statusCode).toBe(503);

    simulator.setDelay(1_000);
    try {
      const slow = await errorOf(adapter({ timeoutMs: 150 }).createCharge(input()));
      expect(slow.code).toBe('PAYMENT_PROVIDER_TIMEOUT');
      expect(slow.statusCode).toBe(504);
    } finally {
      simulator.setDelay(0);
    }

    simulator.breakNextBody();
    const broken = await errorOf(adapter().createCharge(input()));
    expect(broken.code).toBe('PAYMENT_PROVIDER_INVALID_RESPONSE');
  });

  it('descrição terminando em "falha" → 503 do simulador; em "lento" → atraso de 12 s (prazo do adaptador vence antes)', async () => {
    const failed = await errorOf(adapter().createCharge(input({ description: 'Teste falha' })));
    expect(failed.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    const slow = await errorOf(adapter({ timeoutMs: 200 }).createCharge(input({ description: 'Teste lento' })));
    expect(slow.code).toBe('PAYMENT_PROVIDER_TIMEOUT');
  });

  it('saúde: lê só a conta conectada (sem cliente, sem custo) e diz ok quando ela aceita cobranças', async () => {
    const before = simulator.requests.length;
    const health = await adapter().healthCheck();
    expect(health.status).toBe('ok');
    expect(health.latencyMs).toEqual(expect.any(Number));
    const request = simulator.requests[before]!;
    expect(request).toMatchObject({ method: 'GET', path: `/v1/accounts/${ACCOUNT}` });

    simulator.failNext(503);
    expect((await adapter().healthCheck()).status).toBe('falha');
  });

  it('modo simulador só fala com loopback; modo stripe só com https://api.stripe.com', () => {
    expect(() => adapter({ baseUrl: 'http://exemplo.test' })).toThrow('STRIPE_CARD_SIMULATOR_REQUIRES_LOOPBACK');
    expect(() => adapter({ mode: 'stripe', baseUrl: 'http://api.stripe.com' })).toThrow('STRIPE_CARD_BASE_URL_NOT_ALLOWED');
    expect(() => adapter({ mode: 'stripe', baseUrl: 'https://evil.test' })).toThrow('STRIPE_CARD_BASE_URL_NOT_ALLOWED');
    expect(() => adapter({ mode: 'stripe', baseUrl: undefined })).not.toThrow();
  });
});

describe('fábrica do adaptador pelo ambiente', () => {
  const base = { APP_PUBLIC_URL: 'http://127.0.0.1:5173', STRIPE_SECRET_KEY: API_KEY, STRIPE_CONNECT_WEBHOOK_SECRET: WEBHOOK_SECRET };

  it('none (padrão) ou simulador sem URL → sem provedor', () => {
    expect(createStripeCardLinkAdapter(base, { connectedAccountId: ACCOUNT })).toBeNull();
    expect(createStripeCardLinkAdapter({ ...base, PAYMENT_CARD_PROVIDER: 'simulador' }, { connectedAccountId: ACCOUNT })).toBeNull();
  });

  it('simulador usa a URL local, a chave da plataforma, a conta da empresa e volta para a página pública da cobrança', async () => {
    const provider = createStripeCardLinkAdapter({ ...base, PAYMENT_CARD_PROVIDER: 'simulador', STRIPE_CARD_SIMULATOR_URL: simulator.url }, { connectedAccountId: ACCOUNT, chargePublicUrl: 'http://127.0.0.1:5173/c/abc' });
    const before = simulator.requests.length;
    await provider!.createCharge(input());
    expect(simulator.requests[before]!.form).toMatchObject({ success_url: 'http://127.0.0.1:5173/c/abc?cartao=pago', cancel_url: 'http://127.0.0.1:5173/c/abc?cartao=voltou' });
    expect(simulator.requests[before]!.headers['stripe-account']).toBe(ACCOUNT);
  });

  it('stripe aponta para https://api.stripe.com; empresa sem conta conectada → NOT_CONFIGURED', async () => {
    const provider = createStripeCardLinkAdapter({ ...base, PAYMENT_CARD_PROVIDER: 'stripe' }, { connectedAccountId: undefined });
    expect(provider).toBeInstanceOf(StripeCardLinkAdapter);
    expect((await errorOf(provider!.createCharge(input()))).code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
  });
});

const sandboxKey = process.env.STRIPE_CARD_SANDBOX_KEY;
const sandboxAccount = process.env.STRIPE_CARD_SANDBOX_ACCOUNT;

describe.skipIf(!sandboxKey || !sandboxAccount)('sandbox do Stripe (modo de teste) — aguardando credencial', () => {
  it('cria sessão com parcelas no modo de teste da conta conectada', async () => {
    expect(sandboxKey?.startsWith('sk_test_')).toBe(true);
    const provider = new StripeCardLinkAdapter({
      mode: 'stripe',
      secretKey: sandboxKey,
      connectedAccountId: sandboxAccount,
      webhookSecret: undefined,
      successUrl: 'https://exemplo.test/obrigado',
      cancelUrl: 'https://exemplo.test/voltar',
    });
    const created = await provider.createCharge(input());
    expect(created.status).toBe('ativa');
    await provider.cancelCharge(created.providerChargeId);
  });
});
