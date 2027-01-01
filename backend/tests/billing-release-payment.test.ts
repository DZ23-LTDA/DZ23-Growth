import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { HORA, avisar, segBilling } from './helpers/billing-stripe-events.js';
import { PRECOS_ENV, StripePlanFake } from './helpers/stripe-plan-fake.js';

/** PEND-274: checkout pago cujo acesso falhou; a administração master libera de novo. Stripe simulada; nenhuma chamada externa. */
const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));

const escopo = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const EVENTO = 'evt_pago1';
let stripe: StripePlanFake;
let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
beforeEach(() => { stripe = new StripePlanFake(); lugar.client = stripe.client; });
afterEach(async () => { await context?.close(); context = undefined; vi.restoreAllMocks(); });

const master = (amr: string[] = ['webauthn'], role = 'platform_owner') => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: 'tenant_1', role, allowedRoles: [role], allowedCompanyIds: [], isPlatformActor: true, amr, auth_time: now })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('platform_owner-1').setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
};

/** Uma empresa pagou, e gravar a assinatura falhou de vez. `causa.ligada` diz se a falha continua. */
async function abrir() {
  const { billing, repository } = segBilling({ precos: PRECOS_ENV, semAssinatura: true, gateway: (repo) => new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: repo }) });
  context = await buildTestApp({ ...PRECOS_ENV, STRIPE_SECRET_KEY: 'sk_test_redacted' }, { billing, licenseGate: 'real' });
  const { app } = context;
  const causa = { ligada: true, codigo: 409 };
  const gravar = repository.saveSubscription.bind(repository);
  const gravacoes = vi.spyOn(repository, 'saveSubscription').mockImplementation(async (sub) => {
    if (causa.ligada) throw Object.assign(new Error('falha de teste'), { code: 'FALHA_DE_TESTE', statusCode: causa.codigo });
    return gravar(sub);
  });
  const trilha = vi.spyOn(repository, 'recordBillingEvent');
  await billing.createCheckoutSession({ ...escopo, planCode: 'business', interval: 'monthly', successUrl: 'http://localhost:5173/ok', cancelUrl: 'http://localhost:5173/nao' });
  const sessaoId = [...stripe.sessoes.keys()][0]!;
  const pago = stripe.pagarCheckout(sessaoId) as { data: { object: Record<string, unknown> } };
  const aviso = stripe.evento('checkout.session.completed', pago.data.object, Date.now() - HORA, EVENTO);
  const entregue = await avisar(app, aviso);
  expect([entregue.statusCode, entregue.json().data]).toMatchObject([200, { processed: false, reasonCode: 'FALHA_DE_TESTE' }]);
  const assinaturaId = `sub_${sessaoId}`;
  return {
    app, billing, repository, causa, gravacoes, aviso, assinaturaId, sessaoId,
    liberar: async (id = EVENTO, token?: string) => {
      const response = await app.inject({ method: 'POST', url: `/api/platform/webhooks/${id}/retry`, headers: { authorization: `Bearer ${token ?? await master()}` }, payload: {} });
      const body = response.json() as { data?: Record<string, unknown>; error?: { code: string } };
      return { status: response.statusCode, data: body.data, code: body.error?.code };
    },
    encerrar: async (payload: Record<string, unknown>, token?: string, id = EVENTO) => {
      const response = await app.inject({ method: 'POST', url: `/api/platform/unreleased-payments/${id}/close`, headers: { authorization: `Bearer ${token ?? await master()}` }, payload });
      const body = response.json() as { data?: Record<string, unknown>; error?: { code: string } };
      return { status: response.statusCode, data: body.data, code: body.error?.code };
    },
    evento: async () => (await repository.getWebhookEvent(EVENTO))!,
    pedidos: () => trilha.mock.calls.map(([event]) => event).filter((event) => event.eventType === 'payment_release_requested').map((event) => event.metadata),
  };
}

describe('liberar de novo um pagamento sem acesso', () => {
  it('causa resolvida: libera o acesso pago, sem cobrar nem duplicar, e registra quem pediu', async () => {
    const t = await abrir();
    expect(await t.repository.getActiveSubscription(escopo)).toBeUndefined();
    t.causa.ligada = false;
    expect(await t.liberar()).toMatchObject({ status: 200, data: { id: EVENTO, ok: true, retried: true } });
    expect(await t.repository.getActiveSubscription(escopo)).toMatchObject({ stripeSubscriptionId: t.assinaturaId, status: 'active' });
    expect((await t.evento()).status).toBe('processed');
    expect(t.pedidos()).toMatchObject([{ stripeEventId: EVENTO, actorId: 'platform_owner-1', outcome: 'released' }]);
    const gravou = t.gravacoes.mock.calls.length;
    expect(await t.liberar()).toMatchObject({ status: 200, data: { ok: true } });
    expect((await avisar(t.app, t.aviso)).json().data).toMatchObject({ duplicate: true });
    expect(t.gravacoes.mock.calls.length).toBe(gravou);
    expect(stripe.cobrando()).toHaveLength(1);
  });

  it('dois cliques juntos: um acesso só', async () => {
    const t = await abrir();
    t.causa.ligada = false;
    const antes = t.gravacoes.mock.calls.length;
    const respostas = await Promise.all([t.liberar(), t.liberar()]);
    expect(respostas.filter((r) => r.status === 200 && r.data?.ok === true).length).toBeGreaterThanOrEqual(1);
    expect(respostas.every((r) => r.status === 200 || (r.status === 409 && r.code === 'BILLING_RELEASE_IN_PROGRESS'))).toBe(true);
    expect(t.gravacoes.mock.calls.length).toBe(antes + 1);
  });

  it.each(['liberar', 'conferir'] as const)('%s que caiu no meio: outra tentativa assume depois de 1 minuto', async (caminho) => {
    const t = await abrir();
    t.causa.ligada = false;
    const { payloadHash, eventType } = await t.evento();
    // O servidor caiu logo depois de reservar o pagamento.
    expect(await t.repository.claimWebhookEvent({ stripeEventId: caminho === 'liberar' ? EVENTO : `evt_dz23_${t.sessaoId}`, eventType, payloadHash, now: new Date(), staleAfterSeconds: 60, retryFailed: true })).toMatchObject({ claimed: true });
    const tentar = async () => {
      if (caminho === 'liberar') return (await t.liberar()).code ?? 'liberou';
      return t.billing.reconcilePayment(escopo).then((r) => (r.reconciled ? 'liberou' : r.paymentStatus), (error: { code: string }) => error.code);
    };
    expect(await tentar()).toBe('BILLING_RELEASE_IN_PROGRESS');
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ['Date'] });
    expect(await tentar()).toBe('liberou');
    expect(await t.repository.getActiveSubscription(escopo)).toMatchObject({ stripeSubscriptionId: t.assinaturaId, status: 'active' });
    vi.useRealTimers();
  });

  it('a causa continua: diz o motivo, segue pendente e pode tentar de novo', async () => {
    const t = await abrir();
    expect(await t.liberar()).toMatchObject({ status: 200, data: { ok: false, retried: true, reason: 'FALHA_DE_TESTE' } });
    expect(await t.evento()).toMatchObject({ status: 'failed', errorCode: 'FALHA_DE_TESTE' });
    t.causa.ligada = false;
    expect(await t.liberar()).toMatchObject({ status: 200, data: { ok: true } });
  });

  it('interrompido no meio: volta a pendente com o motivo de antes, sem ficar preso', async () => {
    const t = await abrir();
    t.causa.codigo = 503;
    expect((await t.liberar()).status).toBeGreaterThanOrEqual(500);
    expect(await t.evento()).toMatchObject({ status: 'failed', errorCode: 'FALHA_DE_TESTE' });
    expect(t.pedidos()).toMatchObject([{ outcome: 'interrupted' }]);
    t.causa.ligada = false;
    expect(await t.liberar()).toMatchObject({ status: 200, data: { ok: true } });
  });

  it.each([
    ['o pagamento não está confirmado', 'BILLING_RELEASE_NOT_PAID', (t: Awaited<ReturnType<typeof abrir>>) => { Object.assign(stripe.sessoes.get(t.sessaoId)!, { payment_status: 'unpaid' }); }],
    ['a assinatura já terminou', 'BILLING_RELEASE_SUBSCRIPTION_ENDED', (t: Awaited<ReturnType<typeof abrir>>) => { stripe.assinaturas.get(t.assinaturaId)!.status = 'canceled'; }],
    ['o aviso é de outra conta', 'BILLING_RELEASE_EVENT_NOT_FOUND', () => { Object.assign(stripe.eventos.get(EVENTO)!, { account: 'acct_outra' }); }],
    ['a Stripe diz que o dinheiro foi devolvido', 'BILLING_RELEASE_PAYMENT_REVERSED', (t: Awaited<ReturnType<typeof abrir>>) => { stripe.devolver(stripe.assinaturas.get(t.assinaturaId)!.latest_invoice!); }],
    ['a empresa já tem outra assinatura viva', 'BILLING_RELEASE_OTHER_SUBSCRIPTION', async (t: Awaited<ReturnType<typeof abrir>>) => {
      stripe.criar({ id: 'sub_outra', price: 'price_business_monthly', inicio: Math.floor(Date.now() / 1000) });
      await t.repository.saveSubscription({ ...segBilling({ precos: PRECOS_ENV }).subscription, id: '6f6b0c1e-3a52-4a3b-9a0b-0f7c1a2b3c4d', stripeSubscriptionId: 'sub_outra' });
    }],
    ['o pagamento foi devolvido', 'BILLING_RELEASE_PAYMENT_REVERSED', async (t: Awaited<ReturnType<typeof abrir>>) => {
      await t.repository.recordPaymentMovement({ stripeSubscriptionId: t.assinaturaId, kind: 'refund', reference: 'ch_1', blocks: true, amountCents: 100, chargeAmountCents: 100, occurredAt: new Date().toISOString(), stripeEventId: 'evt_estorno' });
    }],
  ])('%s: recusa, não libera nada e continua na lista', async (_qual, code, preparar) => {
    const t = await abrir();
    t.causa.ligada = false;
    await preparar(t);
    expect(await t.liberar()).toMatchObject({ status: 409, code });
    expect(await t.repository.getSubscriptionByStripeId(t.assinaturaId)).toBeUndefined();
    expect((await t.evento()).status).toBe('failed');
    expect(t.pedidos()).toMatchObject([{ actorId: 'platform_owner-1', outcome: code }]);
  });

  it('passados os 30 dias em que a Stripe guarda o aviso, libera relendo a sessão', async () => {
    const t = await abrir();
    t.causa.ligada = false;
    stripe.eventos.delete(EVENTO);
    expect(await t.liberar()).toMatchObject({ status: 200, data: { ok: true } });
    expect(await t.repository.getActiveSubscription(escopo)).toMatchObject({ stripeSubscriptionId: t.assinaturaId, status: 'active' });
  });

  describe('encerrar com desfecho registrado', () => {
    const motivo = 'Cliente desistiu; devolvido no painel.';

    it('devolvido: só quando a Stripe confirma a devolução e a assinatura não cobra mais', async () => {
      const t = await abrir();
      expect(await t.encerrar({ outcome: 'refunded', reason: motivo })).toMatchObject({ status: 409, code: 'BILLING_CLOSE_STILL_CHARGING' });
      stripe.assinaturas.get(t.assinaturaId)!.status = 'canceled';
      expect(await t.encerrar({ outcome: 'refunded', reason: motivo })).toMatchObject({ status: 409, code: 'BILLING_CLOSE_NOT_REFUNDED' });
      stripe.devolver(stripe.assinaturas.get(t.assinaturaId)!.latest_invoice!);
      expect(await t.encerrar({ outcome: 'refunded', reason: motivo })).toMatchObject({ status: 200, data: { id: EVENTO, outcome: 'refunded' } });
      expect(await t.evento()).toMatchObject({ resolution: 'refunded' });
      t.causa.ligada = false;
      expect(await t.liberar()).toMatchObject({ status: 409, code: 'BILLING_RELEASE_ALREADY_CLOSED' });
    });

    it('com motivo: fica escrito quem encerrou e por quê; sem motivo não encerra', async () => {
      const t = await abrir();
      stripe.assinaturas.get(t.assinaturaId)!.status = 'canceled';
      expect((await t.encerrar({ outcome: 'closed', reason: '  ' })).status).toBe(400);
      expect((await t.encerrar({ outcome: 'released', reason: motivo })).status).toBe(400);
      expect(await t.encerrar({ outcome: 'closed', reason: motivo })).toMatchObject({ status: 200 });
      expect(await t.encerrar({ outcome: 'closed', reason: motivo })).toMatchObject({ status: 409, code: 'BILLING_RELEASE_ALREADY_CLOSED' });
      expect(t.pedidos()).toMatchObject([{ stripeEventId: EVENTO, actorId: 'platform_owner-1', outcome: 'closed', reason: motivo }]);
    });

    it('sem nada na Stripe para conferir, não encerra: a assinatura pode estar cobrando', async () => {
      const t = await abrir();
      stripe.eventos.delete(EVENTO);
      stripe.sessoes.delete(t.sessaoId);
      expect(await t.encerrar({ outcome: 'closed', reason: motivo })).toMatchObject({ status: 409, code: 'BILLING_CLOSE_NOT_FOUND' });
      expect(await t.evento()).not.toHaveProperty('resolution');
      expect(t.pedidos()).toEqual([]);
    });

    it('a trilha recusada: 5xx, e o caso continua aberto', async () => {
      const t = await abrir();
      stripe.assinaturas.get(t.assinaturaId)!.status = 'canceled';
      vi.spyOn(t.repository, 'recordPaymentRelease').mockRejectedValueOnce(new Error('banco'));
      expect((await t.encerrar({ outcome: 'closed', reason: motivo })).status).toBeGreaterThanOrEqual(500);
      expect(await t.evento()).not.toHaveProperty('resolution');
    });

    it('encerrado pela sessão, conferir de novo não libera', async () => {
      const t = await abrir();
      t.causa.codigo = 409;
      await t.billing.webhooks.releaseCheckoutSession(t.sessaoId);
      stripe.assinaturas.get(t.assinaturaId)!.cancel_at_period_end = true;
      expect(await t.encerrar({ outcome: 'closed', reason: motivo }, undefined, `evt_dz23_${t.sessaoId}`)).toMatchObject({ status: 200 });
      t.causa.ligada = false;
      await expect(t.billing.webhooks.releaseCheckoutSession(t.sessaoId)).rejects.toMatchObject({ code: 'BILLING_RELEASE_ALREADY_CLOSED' });
      expect(await t.repository.getSubscriptionByStripeId(t.assinaturaId)).toBeUndefined();
    });

    it('Stripe sem responder: 503; e só a administração master encerra', async () => {
      const t = await abrir();
      stripe.falha = { metodo: 'events.retrieve', quando: 'antes' };
      expect(await t.encerrar({ outcome: 'closed', reason: motivo })).toMatchObject({ status: 503, code: 'BILLING_RELEASE_NOT_CONFIRMED' });
      expect((await t.encerrar({ outcome: 'closed', reason: motivo }, await master(['pwd']))).status).toBe(403);
      expect((await t.encerrar({ outcome: 'closed', reason: motivo }, await master(['webauthn'], 'tenant_admin'))).status).toBe(403);
      expect((await t.evento()).status).toBe('failed');
    });
  });

  it.each([
    ['devolvido', (t: Awaited<ReturnType<typeof abrir>>) => { stripe.devolver(stripe.assinaturas.get(t.assinaturaId)!.latest_invoice!); }],
    ['com o término já marcado', (t: Awaited<ReturnType<typeof abrir>>) => { stripe.assinaturas.get(t.assinaturaId)!.cancel_at_period_end = true; }],
  ])('"Conferir pagamento" %s: nem pede para liberar', async (_qual, preparar) => {
    const t = await abrir();
    t.causa.ligada = false;
    preparar(t);
    const liberou = vi.spyOn(t.billing.webhooks, 'releaseCheckoutSession');
    expect(await t.billing.reconcilePayment(escopo)).toEqual({ reconciled: false, paymentStatus: 'not_found' });
    expect(liberou).not.toHaveBeenCalled();
    expect(await t.repository.getActiveSubscription(escopo)).toBeUndefined();
  });

  it('Stripe sem responder: 503, nada muda', async () => {
    const t = await abrir();
    t.causa.ligada = false;
    stripe.falha = { metodo: 'events.retrieve', quando: 'antes' };
    expect(await t.liberar()).toMatchObject({ status: 503, code: 'BILLING_RELEASE_NOT_CONFIRMED' });
    expect((await t.evento()).status).toBe('failed');
  });

  it('só a administração master com segundo fator; evento desconhecido ou de outro tipo não é liberado', async () => {
    const t = await abrir();
    t.causa.ligada = false;
    const consultas = stripe.chamadas.length;
    expect((await t.liberar(EVENTO, await master(['pwd']))).status).toBe(403);
    expect((await t.liberar(EVENTO, await master(['webauthn'], 'tenant_admin'))).status).toBe(403);
    expect(await t.liberar('evt_inexistente')).toMatchObject({ status: 409, code: 'BILLING_RELEASE_EVENT_NOT_FOUND' });
    expect(stripe.chamadas.length).toBe(consultas);
    expect((await t.evento()).status).toBe('failed');
  });
});
