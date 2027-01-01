import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryBillingRepository } from '../api/src/billing/index.js';
import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, accessTestToken } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { DIA, HORA, assinaturaEvento, avisar, estorno, faturaPaga, segBilling } from './helpers/billing-stripe-events.js';

import type { BillingSubscription } from '../api/src/billing/index.js';

/** Cancelar pela API: a Stripe confirma primeiro, o DZ23 grava depois. Stripe simulada; nenhuma chamada externa. */
type Fake = { status: string; cancel_at_period_end: boolean; cancel_at: number | null; canceled_at: number | null; metadata: Record<string, string>; items: { data: { current_period_end: number }[] } };
type Change = { cancel_at_period_end?: boolean; metadata?: Record<string, string> };
type Options = { idempotencyKey?: string; timeout?: number; maxNetworkRetries?: number };
const stripe = vi.hoisted(() => ({ retrieve: vi.fn(), update: vi.fn(), cancel: vi.fn() }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return { subscriptions: stripe }; }) }));

const ROTA = '/api/billing/subscriptions/cancel';
const FIM = Math.floor((Date.now() + 25 * DIA) / 1000);
let sub: Fake;
const respostas = new Map<string, Fake>();
const marcar = (on: boolean) => { sub.cancel_at_period_end = on; sub.canceled_at = on ? Math.floor(Date.now() / 1000) : null; sub.cancel_at = on ? FIM : null; };
/** Como a Stripe: a mesma chave devolve a mesma resposta, sem refazer o pedido. */
const comChave = (options: Options | undefined, fazer: () => void): Fake => {
  const key = options?.idempotencyKey;
  if (key && respostas.has(key)) return structuredClone(respostas.get(key)!);
  fazer();
  if (key) respostas.set(key, structuredClone(sub));
  return structuredClone(sub);
};

beforeEach(() => {
  respostas.clear();
  sub = { status: 'active', cancel_at_period_end: false, cancel_at: null, canceled_at: null, metadata: { planCode: 'starter' }, items: { data: [{ current_period_end: FIM }] } };
  stripe.retrieve.mockReset().mockImplementation(async () => structuredClone(sub));
  stripe.update.mockReset().mockImplementation(async (_id: string, change: Change, options?: Options) => comChave(options, () => {
    if (change.cancel_at_period_end !== undefined && change.cancel_at_period_end !== sub.cancel_at_period_end) marcar(change.cancel_at_period_end);
    for (const [key, value] of Object.entries(change.metadata ?? {})) { if (value === '') delete sub.metadata[key]; else sub.metadata[key] = value; }
  }));
  stripe.cancel.mockReset().mockImplementation(async (_id: string, _params: unknown, options?: Options) => comChave(options, () => {
    if (sub.status === 'canceled') throw Object.assign(new Error('No such subscription'), { type: 'StripeInvalidRequestError', statusCode: 404 });
    sub.status = 'canceled';
    sub.canceled_at = Math.floor(Date.now() / 1000);
  }));
});

/** dono-1 como dono da conta: é quem tem a permissão de assinatura. Os outros membros entram com o próprio papel. */
async function entrar(quem: string): Promise<string> {
  if (quem !== 'dono-1') return accessTestToken(quem);
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: ACCESS_TEST_TENANT, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [{ companyId: ACCESS_TEST_COMPANY, tenantId: ACCESS_TEST_TENANT }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('dono-1').setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
function membros() {
  const data = accessTestMemberData();
  const promover = <T extends { actorId: string }>(item: T) => (item.actorId === 'dono-1' ? { ...item, role: 'tenant_owner' } : item);
  return { ...data, membershipFallbackData: { tenantMemberships: data.membershipFallbackData.tenantMemberships.map(promover), companyMemberships: data.membershipFallbackData.companyMemberships.map(promover) } };
}

let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
afterEach(async () => { await context?.close(); context = undefined; vi.useRealTimers(); });

async function abrir(input: { extra?: Partial<BillingSubscription>; semVinculo?: boolean; semCancelamento?: boolean } = {}) {
  const real = new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: new InMemoryBillingRepository({ plans: [] }) });
  const semCancelamento = { stopSubscriptionRenewal: real.stopSubscriptionRenewal.bind(real), resumeSubscriptionRenewal: real.resumeSubscriptionRenewal.bind(real) };
  const { billing, repository, subscription } = segBilling({
    payments: { pi_1: { stripeSubscriptionId: 'sub_seg_1', invoiceId: 'in_0', periodEnd: new Date(FIM * 1000).toISOString() } },
    renovacao: input.semCancelamento ? semCancelamento : real,
    ...(input.extra ? { extra: input.extra } : {}),
  });
  if (input.semVinculo) {
    const { stripeSubscriptionId: _semVinculo, ...local } = subscription;
    await repository.saveSubscription(local);
  }
  const trilha = vi.spyOn(repository, 'recordBillingEvent');
  context = await buildTestApp({}, { billing, licenseGate: 'real', ...membros() });
  const { app } = context;
  const pedir = async (quem: string, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => app.inject({
    method, url, headers: { authorization: `Bearer ${await entrar(quem)}` }, ...(payload ? { payload } : {}),
  });
  const scope = { tenantId: subscription.tenantId, companyId: subscription.companyId };
  return {
    repository,
    subscription,
    trilha: () => trilha.mock.calls.map(([event]) => event).filter((event) => event.eventType === 'subscription_canceled'),
    local: async () => (await repository.getSubscriptionById({ ...scope, subscriptionId: subscription.id }))!,
    cancelar: async (body: Record<string, unknown> = {}, quem = 'dono-1') => {
      const response = await pedir(quem, 'POST', ROTA, { ...scope, subscriptionId: subscription.id, ...body });
      return { status: response.statusCode, body: response.json() as { data?: Record<string, unknown>; error?: { code: string } } };
    },
    entregar: async (event: Record<string, unknown>) => (await avisar(app, event)).statusCode,
    acesso: async () => ((await pedir('dono-1', 'GET', '/api/license/status')).json() as { data: { allowed: boolean } }).data.allowed,
  };
}
const semResposta = () => Object.assign(new Error('tempo esgotado'), { type: 'StripeConnectionError' });

describe('cancelar a assinatura pela API', () => {
  it('no fim do período: a Stripe para de cobrar, o DZ23 marca o fim e o acesso continua até lá', async () => {
    const t = await abrir();
    const resposta = await t.cancelar();
    expect(resposta).toMatchObject({ status: 200, body: { data: { canceled: true, cancelAtPeriodEnd: true, accessEndsAt: new Date(FIM * 1000).toISOString() } } });
    // A mesma frase serve à tela, à API e às IAs.
    const dia = new Date(FIM * 1000).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    expect(resposta.body.data?.message).toBe(`Sua assinatura termina em ${dia}. Até lá o acesso continua, e nada mais será cobrado.`);
    expect(sub).toMatchObject({ status: 'active', cancel_at_period_end: true });
    expect(stripe.cancel).not.toHaveBeenCalled();
    expect(await t.local()).toMatchObject({ status: 'active', cancelAtPeriodEnd: true });
    expect(await t.acesso()).toBe(true);
  });

  it('na hora: a Stripe encerra, o DZ23 encerra e o acesso acaba', async () => {
    const t = await abrir();
    expect(await t.cancelar({ cancelAtPeriodEnd: false })).toMatchObject({ status: 200, body: { data: { canceled: true, cancelAtPeriodEnd: false } } });
    expect(sub.status).toBe('canceled');
    expect(await t.local()).toMatchObject({ status: 'canceled', cancelAtPeriodEnd: false });
    expect(await t.acesso()).toBe(false);
  });

  it.each([
    ['a leitura', false, () => stripe.retrieve.mockRejectedValueOnce(semResposta())],
    ['o pedido no fim do período', true, () => stripe.update.mockRejectedValueOnce(semResposta())],
    ['o pedido na hora', false, () => stripe.cancel.mockRejectedValueOnce(semResposta())],
  ])('sem resposta para %s: 503 claro, nada gravado, e repetir termina', async (_qual, cancelAtPeriodEnd, falha) => {
    const t = await abrir();
    const antes = await t.local();
    falha();
    expect(await t.cancelar({ cancelAtPeriodEnd })).toMatchObject({ status: 503, body: { error: { code: 'BILLING_CANCEL_NOT_CONFIRMED' } } });
    expect(await t.local()).toEqual(antes);
    expect(t.trilha()).toEqual([]);
    expect((await t.cancelar({ cancelAtPeriodEnd })).status).toBe(200);
    expect(await t.local()).toMatchObject(cancelAtPeriodEnd ? { status: 'active', cancelAtPeriodEnd: true } : { status: 'canceled' });
  });

  it.each([true, false])('a Stripe fez e a resposta se perdeu (fim do período: %s): repetir confirma sem erro', async (cancelAtPeriodEnd) => {
    const t = await abrir();
    const metodo = cancelAtPeriodEnd ? stripe.update : stripe.cancel;
    const real = metodo.getMockImplementation()!;
    metodo.mockImplementationOnce(async (...args: unknown[]) => { await real(...args); throw semResposta(); });
    expect((await t.cancelar({ cancelAtPeriodEnd })).status).toBe(503);
    expect((await t.local()).cancelAtPeriodEnd).toBe(false);
    expect((await t.cancelar({ cancelAtPeriodEnd })).status).toBe(200);
    expect(await t.local()).toMatchObject(cancelAtPeriodEnd ? { cancelAtPeriodEnd: true } : { status: 'canceled' });
    expect(metodo).toHaveBeenCalledTimes(1);
  });

  it('a gravação no DZ23 falhou depois da confirmação: repetir termina, sem novo pedido à Stripe', async () => {
    const t = await abrir();
    vi.spyOn(t.repository, 'updateSubscriptionStatus').mockRejectedValueOnce(new Error('banco'));
    expect((await t.cancelar()).status).toBeGreaterThanOrEqual(500);
    expect((await t.cancelar()).status).toBe(200);
    expect(await t.local()).toMatchObject({ cancelAtPeriodEnd: true });
    expect(stripe.update).toHaveBeenCalledTimes(1);
  });

  it('dez segundos somados, sem repetição da biblioteca, com chave de idempotência', async () => {
    const t = await abrir();
    await t.cancelar();
    await t.cancelar({ cancelAtPeriodEnd: false });
    for (const chamada of [stripe.update.mock.lastCall!, stripe.cancel.mock.lastCall!]) {
      const options = chamada.at(-1) as Options;
      expect(options).toMatchObject({ maxNetworkRetries: 0, idempotencyKey: expect.stringContaining('sub_seg_1') });
      expect(options.timeout).toBeLessThanOrEqual(10_000);
    }
    expect((stripe.retrieve.mock.lastCall!.at(-1) as Options).timeout).toBeLessThanOrEqual(10_000);
  });

  it('cancelou, retomou no portal e cancelou de novo no mesmo minuto: o segundo pedido vale', async () => {
    vi.useFakeTimers({ now: Math.floor(Date.now() / 60_000) * 60_000 + 1_000, toFake: ['Date'] });
    const t = await abrir();
    expect((await t.cancelar()).status).toBe(200);
    marcar(false);
    expect((await t.cancelar()).status).toBe(200);
    expect(sub.cancel_at_period_end).toBe(true);
  });

  it('a Stripe respondeu, mas a assinatura segue renovando: não confirma', async () => {
    const t = await abrir();
    stripe.update.mockImplementationOnce(async () => structuredClone(sub));
    expect((await t.cancelar()).status).toBe(503);
    expect((await t.local()).cancelAtPeriodEnd).toBe(false);
  });

  it('assinatura já encerrada na Stripe: o DZ23 fica igual, sem pedir de novo', async () => {
    const t = await abrir();
    sub.status = 'canceled';
    expect(await t.cancelar()).toMatchObject({ status: 200, body: { data: { cancelAtPeriodEnd: false } } });
    expect((await t.local()).status).toBe('canceled');
    expect([stripe.update, stripe.cancel].map((m) => m.mock.calls.length)).toEqual([0, 0]);
  });

  it('primeira cobrança ainda não paga: não há período a esperar, encerra na hora', async () => {
    const t = await abrir({ extra: { status: 'incomplete' } });
    sub.status = 'incomplete';
    expect((await t.cancelar()).body.data).toMatchObject({ cancelAtPeriodEnd: false });
    expect(sub.status).toBe('canceled');
    expect((await t.local()).status).toBe('canceled');
  });

  it('repetir o cancelamento já feito não muda a data do encerramento', async () => {
    const t = await abrir();
    await t.cancelar({ cancelAtPeriodEnd: false });
    const antes = await t.local();
    expect((await t.cancelar()).status).toBe(200);
    expect(await t.local()).toEqual(antes);
  });

  it('servidor sem o cancelamento na Stripe: 503 e nada muda', async () => {
    const t = await abrir({ semCancelamento: true });
    expect((await t.cancelar()).status).toBe(503);
    expect(await t.local()).toMatchObject({ status: 'active', cancelAtPeriodEnd: false });
  });

  it('sem vínculo com a Stripe, na hora: encerra só no DZ23', async () => {
    const t = await abrir({ semVinculo: true });
    expect(await t.cancelar({ cancelAtPeriodEnd: false })).toMatchObject({ status: 200, body: { data: { canceled: true, cancelAtPeriodEnd: false } } });
    expect((await t.local()).status).toBe('canceled');
    expect(stripe.retrieve).not.toHaveBeenCalled();
  });

  it.each([
    ['cortesia', {}, 'currentPeriodEnd'],
    ['teste', { status: 'trialing', trialEndsAt: new Date(Date.now() + 9 * DIA).toISOString() }, 'trialEndsAt'],
  ] as const)('sem vínculo com a Stripe (%s), no fim do período: os dias restantes continuam valendo', async (_qual, extra, campo) => {
    const t = await abrir({ semVinculo: true, extra });
    const antes = await t.local();
    expect(await t.cancelar()).toMatchObject({ status: 200, body: { data: { cancelAtPeriodEnd: true, accessEndsAt: antes[campo] } } });
    expect(await t.local()).toMatchObject({ status: antes.status, cancelAtPeriodEnd: true });
    expect(await t.acesso()).toBe(true);
    vi.useFakeTimers({ now: Date.parse(antes[campo]!) + HORA, toFake: ['Date'] });
    expect(await t.acesso()).toBe(false);
  });

  it('sem vínculo com a Stripe e sem dias restantes: encerra', async () => {
    const t = await abrir({ semVinculo: true, extra: { currentPeriodEnd: new Date(Date.now() - DIA).toISOString() } });
    expect((await t.cancelar()).body.data).toEqual({ canceled: true, subscriptionId: t.subscription.id, message: 'Sua assinatura foi encerrada. Nada mais será cobrado.', cancelAtPeriodEnd: false });
    expect((await t.local()).status).toBe('canceled');
  });

  it.each([
    ['pausada', { status: 'paused' }],
    ['não paga', { status: 'unpaid' }],
    ['em atraso vencido', { status: 'past_due', gracePeriodEndsAt: new Date(Date.now() - HORA).toISOString() }],
  ] as const)('%s: o cancelamento não promete data a quem já está sem acesso', async (_qual, extra) => {
    const t = await abrir({ extra });
    sub.status = extra.status;
    const { status, body } = await t.cancelar();
    expect([status, body.data?.cancelAtPeriodEnd]).toEqual([200, true]);
    expect(body.data).not.toHaveProperty('accessEndsAt');
    expect(await t.acesso()).toBe(false);
  });

  it('com o pagamento estornado também não promete data', async () => {
    const t = await abrir();
    expect(await t.entregar(estorno({ at: Date.now() - HORA }))).toBe(200);
    const { status, body } = await t.cancelar();
    expect(status).toBe(200);
    expect(body.data).not.toHaveProperty('accessEndsAt');
  });

  it('em atraso dentro da tolerância: a data é a do fim da tolerância', async () => {
    const gracePeriodEndsAt = new Date(Date.now() + 3 * DIA).toISOString();
    const t = await abrir({ extra: { status: 'past_due', gracePeriodEndsAt } });
    sub.status = 'past_due';
    expect((await t.cancelar()).body.data).toMatchObject({ cancelAtPeriodEnd: true, accessEndsAt: gracePeriodEndsAt });
  });
});

describe('o cancelamento é do cliente: pagamento posterior não desfaz', () => {
  const devolucao = () => estorno({ id: 'evt_devolucao', at: Date.now() - HORA });
  const pagamento = () => faturaPaga({ id: 'evt_pagamento', invoice: 'in_1' });

  it('cancelou e depois pagou uma fatura: continua terminando no fim do período', async () => {
    const t = await abrir();
    await t.cancelar();
    expect(await t.entregar(pagamento())).toBe(200);
    expect(sub.cancel_at_period_end).toBe(true);
  });

  it('o servidor já tinha parado a renovação por estorno; o cliente cancela e depois paga: vale o pedido dele', async () => {
    const t = await abrir();
    expect(await t.entregar(devolucao())).toBe(200);
    expect(sub.metadata.dz23RenewalStoppedAt).toBeDefined();
    expect((await t.cancelar()).status).toBe(200);
    expect(await t.entregar(pagamento())).toBe(200);
    expect([sub.cancel_at_period_end, sub.metadata.dz23RenewalStoppedAt]).toEqual([true, undefined]);
  });

  it('a parada do servidor ficou pela metade e o cliente cancela: vale o pedido dele', async () => {
    const t = await abrir();
    const real = stripe.update.getMockImplementation()!;
    stripe.update.mockImplementationOnce(real).mockRejectedValueOnce(semResposta());
    expect(await t.entregar(devolucao())).toBe(503);
    expect((await t.cancelar()).status).toBe(200);
    for (const aviso of [pagamento(), devolucao()]) expect(await t.entregar(aviso)).toBe(200);
    expect(sub.cancel_at_period_end).toBe(true);
  });

  it('cancelou, retomou no portal e aí houve estorno: a parada nova é do servidor e o pagamento a desfaz', async () => {
    const t = await abrir();
    await t.cancelar();
    marcar(false);
    expect(await t.entregar(devolucao())).toBe(200);
    expect(sub.cancel_at_period_end).toBe(true);
    expect(await t.entregar(pagamento())).toBe(200);
    expect(sub.cancel_at_period_end).toBe(false);
  });

  it('o aviso de encerramento que chega depois confirma o mesmo estado', async () => {
    const t = await abrir();
    await t.cancelar({ cancelAtPeriodEnd: false });
    expect(await t.entregar(assinaturaEvento({ type: 'customer.subscription.deleted', status: 'canceled' }))).toBe(200);
    expect((await t.local()).status).toBe('canceled');
  });
});

describe('quem cancela', () => {
  it.each(['admin-1', 'financeiro-1', 'contador-1', 'vendedor-1', 'atendente-1', 'leitura-1'])('%s não cancela e a Stripe nem é chamada', async (quem) => {
    const t = await abrir();
    expect((await t.cancelar({}, quem)).status).toBe(403);
    expect(stripe.retrieve).not.toHaveBeenCalled();
    expect((await t.local()).cancelAtPeriodEnd).toBe(false);
  });

  it('outra empresa no pedido ou assinatura de outra empresa: recusado sem chamar a Stripe', async () => {
    const t = await abrir();
    expect((await t.cancelar({ companyId: 'company-2' })).status).toBe(403);
    expect((await t.cancelar({ tenantId: 'tenant_2' })).status).toBe(403);
    await t.repository.saveSubscription({ ...t.subscription, id: 'sub-de-outra', companyId: 'company-2', stripeSubscriptionId: 'sub_outra' });
    expect((await t.cancelar({ subscriptionId: 'sub-de-outra' })).status).toBe(404);
    expect(stripe.retrieve).not.toHaveBeenCalled();
  });

  it('fica na trilha quem pediu, o que pediu e o que foi feito', async () => {
    const t = await abrir();
    await t.cancelar();
    expect(t.trilha()).toHaveLength(1);
    expect(t.trilha()[0]).toMatchObject({ status: 'recorded', companyId: 'company-1', metadata: { actorId: 'dono-1', cancelAtPeriodEnd: true, provider: 'stripe', requestId: expect.any(String) } });
  });
});

describe('assinatura que nasce no DZ23 depois de o cliente mandar terminar', () => {
  it('o checkout processado depois já traz a marca de término', async () => {
    const gateway = new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: new InMemoryBillingRepository({ plans: [] }) });
    marcar(true);
    expect(await gateway.retrieveSubscriptionSnapshot('sub_seg_1')).toMatchObject({ status: 'active', cancelAtPeriodEnd: true });
  });
});