import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { PLAN_PRICES_CENTS } from '../shared/src/plan-matrix.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, accessTestToken } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { subscriptionGrantsAccess } from '../api/src/billing/licenses/subscription-selection.js';
import { DIA, avisar, estorno, segBilling } from './helpers/billing-stripe-events.js';
import { PRECOS_ENV, StripePlanFake } from './helpers/stripe-plan-fake.js';

import type { BillingSubscription } from '../api/src/billing/index.js';

/** Troca de plano e de ciclo na MESMA assinatura (R-SEG-21). Stripe simulada; nenhuma chamada externa. */
const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));

const ESTADO = '/api/billing/subscriptions/plan-change';
const TROCAR = '/api/billing/subscriptions/change-plan';
const INICIO = Math.floor((Date.now() - 10 * DIA) / 1000);
const escopo = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const preco = (plan: keyof typeof PLAN_PRICES_CENTS, ciclo: 'monthly' | 'sixMonth' | 'yearly' = 'monthly') => PLAN_PRICES_CENTS[plan][ciclo];

let stripe: StripePlanFake;
let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
beforeEach(() => { stripe = new StripePlanFake(); lugar.client = stripe.client; });
afterEach(async () => { await context?.close(); context = undefined; vi.useRealTimers(); vi.restoreAllMocks(); });

async function entrar(quem: string): Promise<string> {
  if (quem !== 'dono-1') return accessTestToken(quem);
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: ACCESS_TEST_TENANT, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [{ companyId: ACCESS_TEST_COMPANY, tenantId: ACCESS_TEST_TENANT }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('dono-1').setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

type Plano = 'starter' | 'professional' | 'business' | 'enterprise';
type Ciclo = 'monthly' | 'sixMonth' | 'yearly';
type Resposta = { status: number; data: Record<string, unknown>; code?: string };

async function abrir(input: { plano?: Plano; ciclo?: Ciclo; teste?: boolean; extra?: Partial<BillingSubscription>; semVinculo?: boolean; semAssinatura?: boolean } = {}) {
  const [plano, ciclo] = [input.plano ?? 'professional', input.ciclo ?? 'monthly'];
  const fimTeste = Math.floor((Date.now() + 9 * DIA) / 1000);
  if (!input.semAssinatura && !input.semVinculo) stripe.criar({ id: 'sub_seg_1', price: `price_${plano}_${ciclo}`, inicio: INICIO, ...(input.teste ? { teste: fimTeste } : {}) });
  const fim = stripe.assinaturas.get('sub_seg_1')?.items.data[0]!.current_period_end ?? fimTeste;
  const { billing, repository, subscription } = segBilling({
    precos: PRECOS_ENV,
    gateway: (repo) => new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: repo }),
    ...(input.semAssinatura ? { semAssinatura: true } : {}),
    extra: { interval: ciclo, currentPeriodStart: new Date(INICIO * 1000).toISOString(), currentPeriodEnd: new Date(fim * 1000).toISOString(),
      ...(input.teste ? { status: 'trialing', trialEndsAt: new Date(fimTeste * 1000).toISOString() } : {}), ...(input.extra ?? {}) },
  });
  const planoId = (await repository.getPlanByCode(plano))!.id;
  const { stripeSubscriptionId: vinculo, ...resto } = subscription;
  if (!input.semAssinatura) await repository.saveSubscription({ ...resto, ...(input.semVinculo ? {} : { stripeSubscriptionId: vinculo! }), planId: planoId });
  const trilha = vi.spyOn(repository, 'recordBillingEvent');
  const membros = accessTestMemberData();
  const promover = <T extends { actorId: string }>(item: T) => (item.actorId === 'dono-1' ? { ...item, role: 'tenant_owner' } : item);
  context = await buildTestApp({ ...PRECOS_ENV, STRIPE_SECRET_KEY: 'sk_test_redacted' }, {
    billing, licenseGate: 'real', ...membros,
    membershipFallbackData: { tenantMemberships: membros.membershipFallbackData.tenantMemberships.map(promover), companyMemberships: membros.membershipFallbackData.companyMemberships.map(promover) },
  });
  const { app } = context;
  const pedir = async (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>, quem = 'dono-1'): Promise<Resposta> => {
    const response = await app.inject({ method, url, headers: { authorization: `Bearer ${await entrar(quem)}` }, ...(payload ? { payload } : {}) });
    const body = response.json() as { data?: Record<string, unknown>; error?: { code: string } };
    return { status: response.statusCode, data: body.data ?? {}, ...(body.error ? { code: body.error.code } : {}) };
  };
  const ver = (planCode: Plano, interval: Ciclo = 'monthly', quem?: string) => pedir('POST', `${ESTADO}/preview`, { ...escopo, planCode, interval }, quem);
  const confirmar = (planCode: Plano, interval: Ciclo, cotacao: Record<string, unknown>, quem?: string) => pedir('POST', TROCAR, {
    ...escopo, planCode, interval, amountNowCents: cotacao.amountNowCents, ...(cotacao.prorationDate ? { prorationDate: cotacao.prorationDate } : {}),
  }, quem);
  return {
    app, billing, repository, pedir, ver, confirmar,
    conferir: () => pedir('POST', '/api/billing/reconcile', escopo),
    acesso: async () => subscriptionGrantsAccess((await repository.getActiveSubscription(escopo))!, new Date()),
    /** O aviso de fatura paga, como a Stripe manda, da fatura `id`. */
    pagou: async (id: string, at = Date.now()) => (await avisar(app, stripe.evento('invoice.paid', { ...stripe.faturas.get(id)!, object: 'invoice', status_transitions: { paid_at: Math.floor(at / 1000) } }, at))).statusCode,
    trocar: async (planCode: Plano, interval: Ciclo = 'monthly') => confirmar(planCode, interval, (await ver(planCode, interval)).data),
    estado: async () => (await pedir('GET', ESTADO)).data,
    desistir: () => pedir('POST', `${ESTADO}/undo`, escopo),
    cancelar: () => pedir('POST', '/api/billing/subscriptions/cancel', { ...escopo, subscriptionId: subscription.id }),
    checkout: (planCode: Plano) => pedir('POST', '/api/billing/checkout/session', { ...escopo, planCode, interval: 'monthly', successUrl: 'http://localhost:5173/ok', cancelUrl: 'http://localhost:5173/nao' }),
    local: async () => {
      const sub = (await repository.getActiveSubscription(escopo))!;
      return { plano: (await repository.getPlanById(sub.planId))!.code, ciclo: sub.interval, status: sub.status, fim: sub.currentPeriodEnd };
    },
    entregar: async (event: Record<string, unknown>) => (await avisar(app, event)).statusCode,
    aviso: (at = Date.now()) => stripe.evento('customer.subscription.updated', stripe.assinaturas.get('sub_seg_1')!, at),
    trilha: (tipo: string) => trilha.mock.calls.map(([event]) => event).filter((event) => event.eventType === tipo),
  };
}

describe('subir de plano', () => {
  it('mostra quanto paga agora e por mês, cobra só a diferença e troca na mesma assinatura', async () => {
    const t = await abrir();
    const cotacao = await t.ver('business');
    expect(cotacao).toMatchObject({ status: 200, data: { timing: 'now', recurringCents: preco('business'), currency: 'brl' } });
    expect((await t.ver('enterprise')).data.limits).toEqual([]);
    const agora = cotacao.data.amountNowCents as number;
    expect(Number.isInteger(agora) && agora > 0 && agora < preco('business') - preco('professional')).toBe(true);
    expect(await t.confirmar('business', 'monthly', cotacao.data)).toMatchObject({ status: 200, data: { outcome: 'applied' } });
    expect(stripe.cobrando()).toEqual(['price_business_monthly']);
    expect(stripe.pagas()).toEqual([{ motivo: 'subscription_create', cents: preco('professional') }, { motivo: 'subscription_update', cents: agora }]);
    expect(await t.local()).toMatchObject({ plano: 'business', ciclo: 'monthly', status: 'active' });
    expect(t.trilha('plan_changed')[0]).toMatchObject({ metadata: { actorId: 'dono-1', toPlan: 'business', outcome: 'applied' } });
  });

  it('duas confirmações ao mesmo tempo, e repetir depois: uma assinatura e uma cobrança só', async () => {
    const t = await abrir();
    const { data } = await t.ver('business');
    const respostas = await Promise.all([t.confirmar('business', 'monthly', data), t.confirmar('business', 'monthly', data)]);
    expect([...respostas, await t.confirmar('business', 'monthly', data)].map((r) => [r.status, r.data.outcome])).toEqual(Array(3).fill([200, 'applied']));
    expect(stripe.cobrando()).toEqual(['price_business_monthly']);
    expect(stripe.pagas().filter((p) => p.motivo === 'subscription_update')).toHaveLength(1);
  });

  it('cartão recusado: fica no plano antigo, sem atraso, com o link para pagar; pagando, o plano novo entra', async () => {
    const t = await abrir();
    stripe.cartaoRecusado = true;
    const resposta = await t.trocar('business');
    expect(resposta).toMatchObject({ status: 200, data: { outcome: 'payment_required', payUrl: expect.stringContaining('https://invoice.stripe.com/') } });
    const fatura = [...stripe.faturas.values()].at(-1)!;
    await t.entregar(stripe.evento('invoice.payment_failed', { id: fatura.id, billing_reason: 'subscription_update', amount_paid: 0, parent: { subscription_details: { subscription: 'sub_seg_1' } } }));
    await t.entregar(t.aviso());
    expect(await t.local()).toMatchObject({ plano: 'professional', status: 'active' });
    expect(await t.estado()).toMatchObject({ pending: { planCode: 'business', payUrl: fatura.hosted_invoice_url, amountCents: fatura.amount_due } });
    // Repetir devolve o mesmo link, sem outra fatura.
    expect((await t.trocar('business')).data).toMatchObject({ outcome: 'payment_required', payUrl: fatura.hosted_invoice_url });
    expect([...stripe.faturas.values()].filter((f) => f.status === 'open')).toHaveLength(1);
    stripe.pagarFatura(fatura.id);
    expect(await t.entregar(t.aviso(Date.now() + 2_000))).toBe(200);
    expect(await t.local()).toMatchObject({ plano: 'business', status: 'active' });
  });

  it('desistir da troca que ficou sem pagamento: a fatura é anulada e nada muda', async () => {
    const t = await abrir();
    stripe.cartaoRecusado = true;
    await t.trocar('business');
    expect(await t.desistir()).toMatchObject({ status: 200, data: { current: { planCode: 'professional' }, pending: null } });
    expect([...stripe.faturas.values()].at(-1)!.status).toBe('void');
    expect(await t.local()).toMatchObject({ plano: 'professional' });
  });

  it.each(['antes', 'depois'] as const)('sem resposta da Stripe (%s de fazer): 503, plano antigo; repetir termina com uma cobrança só', async (quando) => {
    const t = await abrir();
    const { data } = await t.ver('business');
    stripe.falha = { metodo: 'subscriptions.update', quando };
    expect(await t.confirmar('business', 'monthly', data)).toMatchObject({ status: 503, code: 'BILLING_PLAN_CHANGE_NOT_CONFIRMED' });
    expect(await t.local()).toMatchObject({ plano: 'professional' });
    expect((await t.confirmar('business', 'monthly', data)).data.outcome).toBe('applied');
    expect(stripe.pagas().filter((p) => p.motivo === 'subscription_update')).toHaveLength(1);
    expect(await t.local()).toMatchObject({ plano: 'business' });
  });

  it('o valor mudou ou a cotação passou de 30 minutos: pede para ver de novo e nada é cobrado', async () => {
    const t = await abrir();
    const { data } = await t.ver('business');
    expect(await t.confirmar('business', 'monthly', { ...data, amountNowCents: (data.amountNowCents as number) - 1 })).toMatchObject({ status: 409, code: 'BILLING_PLAN_CHANGE_QUOTE_CHANGED' });
    const agora = Math.floor(Date.now() / 1000);
    for (const prorationDate of [agora - 31 * 60, agora + 600]) {
      expect(await t.confirmar('business', 'monthly', { ...data, prorationDate })).toMatchObject({ status: 409, code: 'BILLING_PLAN_CHANGE_QUOTE_EXPIRED' });
    }
    expect(stripe.de('subscriptions.update')).toHaveLength(0);
  });

  it('do mensal para o anual vale agora; a data da próxima cobrança muda aqui também', async () => {
    const t = await abrir();
    const { data } = await t.ver('professional', 'yearly');
    expect(data).toMatchObject({ timing: 'now', recurringCents: preco('professional', 'yearly') });
    expect((await t.confirmar('professional', 'yearly', data)).data.outcome).toBe('applied');
    const fim = new Date(stripe.assinaturas.get('sub_seg_1')!.items.data[0]!.current_period_end * 1000).toISOString();
    expect(await t.local()).toMatchObject({ ciclo: 'yearly', fim });
    expect(data.nextChargeAt).toBe(fim);
  });

  it('chamadas com a assinatura travada têm prazo, sem repetição da biblioteca, com chave e com o id do item', async () => {
    const t = await abrir();
    await t.trocar('business');
    const [chamada] = stripe.de('subscriptions.update');
    expect(chamada).toMatchObject({
      params: { items: [{ id: 'si_sub_seg_1', price: 'price_business_monthly' }], proration_behavior: 'always_invoice', payment_behavior: 'pending_if_incomplete', proration_date: expect.any(Number) },
      options: { maxNetworkRetries: 0, idempotencyKey: expect.stringContaining('sub_seg_1') },
    });
    expect(chamada!.params).not.toHaveProperty('metadata');
    expect(chamada!.options!.timeout).toBeLessThanOrEqual(10_000);
  });

  it('o pedido sem resposta que chega à Stripe junto com a repetição leva a mesma chave: cobra uma vez', async () => {
    const t = await abrir();
    const { data } = await t.ver('business');
    const { update } = stripe.client.subscriptions;
    let atrasado: (() => Promise<unknown>) | undefined;
    stripe.client.subscriptions.update = (async (...args: Parameters<typeof update>) => {
      if (!atrasado) { atrasado = () => update(...args); throw Object.assign(new Error('tempo esgotado'), { type: 'StripeConnectionError' }); }
      await atrasado();
      return update(...args);
    }) as typeof update;
    expect((await t.confirmar('business', 'monthly', data)).status).toBe(503);
    expect((await t.confirmar('business', 'monthly', data)).data.outcome).toBe('applied');
    const chaves = stripe.de('subscriptions.update').map(({ options }) => options?.idempotencyKey);
    expect(chaves).toEqual([chaves[0], chaves[0]]);
    expect(stripe.pagas().filter(({ motivo }) => motivo === 'subscription_update')).toHaveLength(1);
  });
});

describe('descer de plano', () => {
  it('não cobra nem devolve agora: vale no próximo período, com a data, e só então muda aqui', async () => {
    const t = await abrir();
    const fim = new Date(stripe.assinaturas.get('sub_seg_1')!.items.data[0]!.current_period_end * 1000).toISOString();
    const { data } = await t.ver('starter');
    expect(data).toMatchObject({ timing: 'next_period', amountNowCents: 0, recurringCents: preco('starter'), effectiveAt: fim, nextChargeAt: fim });
    expect(await t.confirmar('starter', 'monthly', data)).toMatchObject({ status: 200, data: { outcome: 'scheduled', effectiveAt: fim } });
    expect(await t.local()).toMatchObject({ plano: 'professional', status: 'active' });
    expect(await t.estado()).toMatchObject({ scheduled: { planCode: 'starter', interval: 'monthly', effectiveAt: fim } });
    stripe.virarPeriodo('sub_seg_1');
    expect(await t.entregar(t.aviso(Date.now() + 1_000))).toBe(200);
    expect(await t.local()).toMatchObject({ plano: 'starter', ciclo: 'monthly' });
    expect(stripe.pagas().at(-1)).toEqual({ motivo: 'subscription_cycle', cents: preco('starter') });
    expect(stripe.cobrando()).toEqual(['price_starter_monthly']);
  });

  it('confirmar duas vezes marca uma vez; desistir volta ao que era', async () => {
    const t = await abrir();
    const { data } = await t.ver('starter');
    await Promise.all([t.confirmar('starter', 'monthly', data), t.confirmar('starter', 'monthly', data)]);
    expect([...stripe.agendas.values()].filter((a) => a.status === 'active')).toHaveLength(1);
    expect(await t.desistir()).toMatchObject({ status: 200, data: { scheduled: null } });
    expect((await t.desistir()).status).toBe(200);
    stripe.virarPeriodo('sub_seg_1');
    expect(stripe.cobrando()).toEqual(['price_professional_monthly']);
  });

  it('o cartão e as condições da assinatura seguem para o período novo', async () => {
    const t = await abrir();
    await t.trocar('starter');
    const agenda = [...stripe.agendas.values()][0]!;
    agenda.phases[0]!.default_payment_method = 'pm_1';
    agenda.phases[0]!.discounts = [{ coupon: 'c10', discount: null, promotion_code: null }];
    // Mudou de ideia: outra troca para depois aproveita o mesmo agendamento.
    await t.trocar('starter', 'yearly');
    expect([...stripe.agendas.values()]).toHaveLength(1);
    expect(agenda.phases[1]).toMatchObject({ default_payment_method: 'pm_1', discounts: [{ coupon: 'c10' }], items: [{ price: 'price_starter_yearly' }] });
  });

  it('do anual para o mensal, e subir o plano com ciclo menor: no fim do período já pago', async () => {
    const t = await abrir({ ciclo: 'yearly' });
    expect((await t.ver('professional', 'monthly')).data).toMatchObject({ timing: 'next_period', amountNowCents: 0 });
    expect((await t.ver('enterprise', 'monthly')).data).toMatchObject({ timing: 'next_period', amountNowCents: 0 });
  });

  it('o uso atual passa do limite do plano menor: avisa o que ajustar, não apaga nada e deixa seguir', async () => {
    const t = await abrir({ plano: 'business' });
    const { data } = await t.ver('starter');
    expect(data.limits).toEqual([expect.objectContaining({ key: 'users', used: expect.any(Number), limit: expect.any(Number) })]);
    const [usuarios] = data.limits as Array<{ used: number; limit: number }>;
    expect(usuarios!.used).toBeGreaterThan(usuarios!.limit);
    expect((await t.confirmar('starter', 'monthly', data)).data.outcome).toBe('scheduled');
  });

  it('marcou a descida e depois subiu: a descida é desfeita', async () => {
    const t = await abrir();
    await t.trocar('starter');
    const { data } = await t.ver('business');
    expect(data).toMatchObject({ timing: 'now', replacesScheduled: true });
    expect((await t.confirmar('business', 'monthly', data)).data.outcome).toBe('applied');
    expect(await t.estado()).toMatchObject({ current: { planCode: 'business' }, scheduled: null });
  });
});

describe('teste grátis e fim da assinatura', () => {
  it('no teste, subir ou descer vale na hora, sem cobrança, e o teste acaba no mesmo dia', async () => {
    const t = await abrir({ teste: true });
    const fim = stripe.assinaturas.get('sub_seg_1')!.trial_end;
    for (const plano of ['business', 'starter'] as const) {
      const { data } = await t.ver(plano);
      expect(data).toMatchObject({ timing: 'now', amountNowCents: 0, recurringCents: preco(plano), nextChargeAt: new Date(fim! * 1000).toISOString() });
      expect((await t.confirmar(plano, 'monthly', data)).data.outcome).toBe('applied');
      expect(await t.local()).toMatchObject({ plano, status: 'trialing' });
    }
    expect(stripe.assinaturas.get('sub_seg_1')!.trial_end).toBe(fim);
    expect(stripe.pagas()).toEqual([]);
  });

  it('cancelar com a descida marcada: vale o cancelamento', async () => {
    const t = await abrir();
    await t.trocar('starter');
    expect((await t.cancelar()).status).toBe(200);
    expect(stripe.assinaturas.get('sub_seg_1')).toMatchObject({ cancel_at_period_end: true, schedule: null });
  });

  it('término marcado: recusa a troca e diz por quê', async () => {
    const t = await abrir();
    await t.cancelar();
    expect(await t.estado()).toMatchObject({ changeable: false, reason: 'BILLING_PLAN_CHANGE_ENDING' });
    expect(await t.ver('business')).toMatchObject({ status: 409, code: 'BILLING_PLAN_CHANGE_ENDING' });
    expect(stripe.cobrando()).toEqual([]);
  });

  it('renovação parada por estorno, com a descida marcada: para mesmo assim, e a troca é recusada', async () => {
    const t = await abrir();
    await t.trocar('starter');
    vi.spyOn(StripeNodeBillingGateway.prototype, 'resolvePaymentSubscription').mockResolvedValue({ stripeSubscriptionId: 'sub_seg_1', invoiceId: 'in_1' });
    expect(await t.entregar(estorno({}))).toBe(200);
    expect(stripe.assinaturas.get('sub_seg_1')).toMatchObject({ cancel_at_period_end: true, schedule: null });
    expect(await t.ver('business')).toMatchObject({ status: 409, code: 'BILLING_PLAN_CHANGE_PAYMENT_REVERSED' });
  });

  it.each(['past_due', 'unpaid', 'paused', 'incomplete'] as const)('assinatura %s: recusa até regularizar', async (status) => {
    const t = await abrir();
    stripe.assinaturas.get('sub_seg_1')!.status = status;
    expect(await t.ver('business')).toMatchObject({ status: 409, code: 'BILLING_PLAN_CHANGE_PAYMENT_PENDING' });
  });

  it('assinatura fora do padrão (dois itens ou cobrança por boleto manual): recusa sem mexer', async () => {
    const t = await abrir();
    stripe.assinaturas.get('sub_seg_1')!.collection_method = 'send_invoice';
    expect(await t.ver('business')).toMatchObject({ status: 409, code: 'BILLING_PLAN_CHANGE_UNSUPPORTED' });
  });

  it('sem assinatura paga na Stripe a troca não se aplica: segue para a contratação', async () => {
    const t = await abrir({ semVinculo: true });
    expect(await t.estado()).toMatchObject({ changeable: false, reason: 'BILLING_PLAN_CHANGE_NO_SUBSCRIPTION' });
    expect(await t.ver('business')).toMatchObject({ status: 409, code: 'BILLING_PLAN_CHANGE_NO_SUBSCRIPTION' });
    expect((await t.checkout('business')).status).toBe(200);
  });

  it('pedir o mesmo plano e ciclo: nada a fazer', async () => {
    const t = await abrir();
    expect(await t.ver('professional')).toMatchObject({ status: 409, code: 'BILLING_PLAN_CHANGE_SAME_PLAN' });
  });
});

describe('avisos da Stripe', () => {
  it('troca feita na Stripe (portal) chega aqui; o aviso antigo que vem depois não desfaz', async () => {
    const t = await abrir();
    const antigo = t.aviso(Date.now() - 60_000);
    stripe.assinaturas.get('sub_seg_1')!.items.data[0]!.price = { id: 'price_business_yearly' };
    expect(await t.entregar(t.aviso())).toBe(200);
    expect(await t.local()).toMatchObject({ plano: 'business', ciclo: 'yearly' });
    expect(await t.entregar(antigo)).toBe(200);
    expect(await t.local()).toMatchObject({ plano: 'business', ciclo: 'yearly' });
  });

  it('aviso com o preço velho logo depois da troca: vale o que a Stripe diz agora', async () => {
    const t = await abrir();
    const velho = t.aviso();
    await t.trocar('business');
    expect(await t.entregar(velho)).toBe(200);
    expect(await t.local()).toMatchObject({ plano: 'business' });
  });

  it('a Stripe não respondeu na conferência: 503 e o reenvio aplica', async () => {
    const t = await abrir();
    stripe.assinaturas.get('sub_seg_1')!.items.data[0]!.price = { id: 'price_business_monthly' };
    const aviso = t.aviso();
    stripe.falha = { metodo: 'subscriptions.retrieve', quando: 'antes' };
    expect(await t.entregar(aviso)).toBe(503);
    expect(await t.local()).toMatchObject({ plano: 'professional' });
    expect(await t.entregar(aviso)).toBe(200);
    expect(await t.local()).toMatchObject({ plano: 'business' });
  });

  it('preço que não é de nenhum plano: o plano daqui fica', async () => {
    const t = await abrir();
    stripe.assinaturas.get('sub_seg_1')!.items.data[0]!.price = { id: 'price_de_outro_produto' };
    expect(await t.entregar(t.aviso())).toBe(200);
    expect(await t.local()).toMatchObject({ plano: 'professional' });
  });

  it('pagar a diferença não tira a assinatura do atraso', async () => {
    const t = await abrir({ extra: { status: 'past_due', gracePeriodEndsAt: new Date(Date.now() + DIA).toISOString() } });
    await t.entregar(stripe.evento('invoice.paid', { id: 'in_dif', billing_reason: 'subscription_update', amount_paid: 1_000, parent: { subscription_details: { subscription: 'sub_seg_1' } }, lines: { data: [] } }));
    expect(await t.local()).toMatchObject({ status: 'past_due' });
  });
});

describe('contratar de novo com assinatura viva', () => {
  it('o checkout novo é recusado: não nasce a segunda assinatura', async () => {
    const t = await abrir();
    const resposta = await t.checkout('business');
    // Uma assinatura, uma cobrança por mês.
    if (resposta.status === 200) await t.entregar(stripe.pagarCheckout(resposta.data.checkoutSessionId as string));
    expect(stripe.cobrando()).toHaveLength(1);
    expect(resposta).toMatchObject({ status: 409, code: 'BILLING_SUBSCRIPTION_ALREADY_LIVE' });
  });

  it('o DZ23 ainda não soube do encerramento na Stripe: libera a contratação', async () => {
    const t = await abrir();
    stripe.assinaturas.get('sub_seg_1')!.status = 'canceled';
    expect((await t.checkout('business')).status).toBe(200);
  });

  it('sem assinatura: contrata normalmente', async () => {
    const t = await abrir({ semAssinatura: true });
    expect((await t.checkout('business')).status).toBe(200);
  });
});

describe('quem troca', () => {
  it.each(['admin-1', 'financeiro-1', 'contador-1', 'vendedor-1', 'leitura-1'])('%s não vê o valor nem troca, e a Stripe nem é chamada', async (quem) => {
    const t = await abrir();
    stripe.chamadas = [];
    expect((await t.ver('business', 'monthly', quem)).status).toBe(403);
    expect((await t.confirmar('business', 'monthly', { amountNowCents: 0 }, quem)).status).toBe(403);
    expect((await t.pedir('GET', ESTADO, undefined, quem)).status).toBe(403);
    expect((await t.pedir('POST', `${ESTADO}/undo`, escopo, quem)).status).toBe(403);
    expect(stripe.chamadas).toEqual([]);
  });

  it('outra empresa no pedido: recusado', async () => {
    const t = await abrir();
    expect((await t.pedir('POST', `${ESTADO}/preview`, { ...escopo, companyId: 'company-2', planCode: 'business', interval: 'monthly' })).status).toBe(403);
  });
});

const sub = () => stripe.assinaturas.get('sub_seg_1')!;
const faturas = () => [...stripe.faturas.values()];
type Aberto = Awaited<ReturnType<typeof abrir>>;
const sessaoDe = (resposta: Resposta) => resposta.data.checkoutSessionId as string;

describe('contratar: um checkout vivo por conta', () => {
  it('abrir outro checkout encerra o anterior: só o último pode ser pago', async () => {
    const t = await abrir({ semAssinatura: true });
    const [a, b] = [await t.checkout('business'), await t.checkout('business')];
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(stripe.sessoes.get(sessaoDe(a))).toMatchObject({ status: 'expired' });
    expect(() => stripe.pagarCheckout(sessaoDe(a))).toThrow();
    expect(await t.entregar(stripe.pagarCheckout(sessaoDe(b)))).toBe(200);
    expect(stripe.cobrando()).toEqual(['price_business_monthly']);
  });

  it('dois pedidos ao mesmo tempo: sobra uma sessão aberta', async () => {
    const t = await abrir({ semAssinatura: true });
    await Promise.all([t.checkout('business'), t.checkout('professional')]);
    expect([...stripe.sessoes.values()].filter((s) => (s as { status: string }).status === 'open')).toHaveLength(1);
  });

  it('já pago e sem acesso: não cobra de novo; conferir o pagamento libera, e o aviso que chega depois não duplica', async () => {
    const t = await abrir({ semAssinatura: true });
    const aviso = stripe.pagarCheckout(sessaoDe(await t.checkout('business')));
    expect(await t.checkout('business')).toMatchObject({ status: 409, code: 'BILLING_CHECKOUT_ALREADY_PAID' });
    expect(stripe.cobrando()).toHaveLength(1);
    expect(await t.conferir()).toMatchObject({ status: 200, data: { reconciled: true, paymentStatus: 'paid' } });
    expect(await t.local()).toMatchObject({ plano: 'business', status: 'active' });
    const id = (await t.repository.getActiveSubscription(escopo))!.id;
    expect(await t.entregar(aviso)).toBe(200);
    expect((await t.repository.getActiveSubscription(escopo))!.id).toBe(id);
    expect(await t.checkout('business')).toMatchObject({ status: 409, code: 'BILLING_SUBSCRIPTION_ALREADY_LIVE' });
  });

  it('pago no instante em que ia ser encerrado: recusa o novo', async () => {
    const t = await abrir({ semAssinatura: true });
    const a = sessaoDe(await t.checkout('business'));
    vi.spyOn(stripe.client.checkout.sessions, 'expire').mockImplementationOnce(async () => { stripe.pagarCheckout(a); throw new Error('Only open Checkout Sessions can be expired'); });
    expect(await t.checkout('business')).toMatchObject({ status: 409, code: 'BILLING_CHECKOUT_ALREADY_PAID' });
    expect(stripe.sessoes.size).toBe(1);
  });

  it('criar o checkout tem prazo, porque a contratação da empresa está travada; sem resposta, 503 e pode repetir', async () => {
    const t = await abrir({ semAssinatura: true });
    stripe.falha = { metodo: 'checkout.sessions.create', quando: 'antes' };
    expect(await t.checkout('business')).toMatchObject({ status: 503 });
    expect((await t.checkout('business')).status).toBe(200);
    for (const { options } of stripe.de('checkout.sessions.create')) {
      expect(options?.maxNetworkRetries).toBe(0);
      expect(options?.timeout).toBeGreaterThan(0);
      expect(options?.timeout).toBeLessThanOrEqual(10_000);
    }
  });

  it('sem resposta sobre o anterior: 503 e nenhum checkout novo', async () => {
    const t = await abrir({ semAssinatura: true });
    await t.checkout('business');
    stripe.falha = { metodo: 'checkout.sessions.retrieve', quando: 'antes' };
    expect(await t.checkout('business')).toMatchObject({ status: 503, code: 'BILLING_CHECKOUT_NOT_CONFIRMED' });
    expect(stripe.sessoes.size).toBe(1);
  });

  it('o anterior foi pago e já terminou: pode contratar', async () => {
    const t = await abrir({ semAssinatura: true });
    const a = sessaoDe(await t.checkout('business'));
    stripe.pagarCheckout(a);
    stripe.assinaturas.get(`sub_${a}`)!.status = 'canceled';
    expect((await t.checkout('business')).status).toBe(200);
  });
});

describe('avisos atrasados, trocados ou perdidos', () => {
  it.each([['depois do novo', true], ['sozinho', false]] as const)('mensal para anual: o aviso antigo do mesmo segundo, %s, não encurta o anual', async (_qual, comNovo) => {
    const t = await abrir();
    const agora = Date.now();
    const velho = t.aviso(agora);
    await t.trocar('professional', 'yearly');
    const certo = await t.local();
    if (comNovo) await t.entregar(t.aviso(agora));
    expect(await t.entregar(velho)).toBe(200);
    expect(await t.local()).toEqual(certo);
    expect(certo).toMatchObject({ ciclo: 'yearly' });
  });

  it('aviso que encurta o período e a Stripe não responde: 503, e nada muda', async () => {
    const t = await abrir();
    const velho = t.aviso();
    await t.trocar('professional', 'yearly');
    const certo = await t.local();
    stripe.falha = { metodo: 'subscriptions.retrieve', quando: 'antes' };
    expect(await t.entregar(velho)).toBe(503);
    expect(await t.local()).toEqual(certo);
  });

  async function pagoPeloLink(t: Aberto) {
    stripe.cartaoRecusado = true;
    await t.trocar('business');
    stripe.cartaoRecusado = false;
    const fatura = faturas().at(-1)!;
    stripe.pagarFatura(fatura.id);
    expect(await t.local()).toMatchObject({ plano: 'professional' });
    return fatura;
  }

  it.each([
    ['só o da fatura', (t: Aberto, id: string) => t.pagou(id)],
    ['só o da troca aplicada', (t: Aberto) => t.entregar(stripe.evento('customer.subscription.pending_update_applied', sub()))],
  ] as const)('diferença paga pelo link, chega %s: o plano novo entra', async (_qual, chega) => {
    const t = await abrir();
    const fatura = await pagoPeloLink(t);
    expect(await chega(t, fatura.id)).toBe(200);
    expect(await t.local()).toMatchObject({ plano: 'business', status: 'active' });
  });

  it('diferença paga pelo link e nenhum aviso: conferir o pagamento relê a Stripe', async () => {
    const t = await abrir();
    await pagoPeloLink(t);
    expect(await t.conferir()).toMatchObject({ status: 200, data: { reconciled: true, paymentStatus: 'paid' } });
    expect(await t.local()).toMatchObject({ plano: 'business', status: 'active' });
    expect((await t.conferir()).data).toEqual({ reconciled: false, paymentStatus: 'paid' });
  });

  it('conferir com a diferença ainda em aberto: pendente, e o plano fica', async () => {
    const t = await abrir();
    stripe.cartaoRecusado = true;
    await t.trocar('business');
    expect((await t.conferir()).data).toEqual({ reconciled: false, paymentStatus: 'pending' });
    expect(await t.local()).toMatchObject({ plano: 'professional' });
  });

  it('conferir com o atraso já pago na Stripe: volta a ficar em dia', async () => {
    const t = await abrir({ extra: { status: 'past_due' } });
    expect((await t.conferir()).data).toEqual({ reconciled: true, paymentStatus: 'paid' });
    expect(await t.local()).toMatchObject({ status: 'active' });
  });

  it('conferir sem assinatura: aberto, vencido ou nada contratado; sem resposta da Stripe, 503', async () => {
    const t = await abrir({ semAssinatura: true });
    expect((await t.conferir()).data).toEqual({ reconciled: false, paymentStatus: 'not_found' });
    const a = sessaoDe(await t.checkout('business'));
    expect((await t.conferir()).data).toEqual({ reconciled: false, paymentStatus: 'pending' });
    Object.assign(stripe.sessoes.get(a)!, { status: 'expired' });
    expect((await t.conferir()).data).toEqual({ reconciled: false, paymentStatus: 'expired' });
    stripe.falha = { metodo: 'checkout.sessions.retrieve', quando: 'antes' };
    expect((await t.conferir()).status).toBe(503);
  });
});

describe('descida marcada continua marcada', () => {
  const marcada = { planCode: 'starter', interval: 'monthly' };

  it.each(['vence o prazo', 'desiste de subir', 'só a conferência'] as const)('tenta subir, cartão recusado, %s: a descida vale no próximo período', async (como) => {
    const t = await abrir();
    await t.trocar('starter');
    stripe.cartaoRecusado = true;
    expect((await t.trocar('business')).data.outcome).toBe('payment_required');
    stripe.cartaoRecusado = false;
    if (como === 'desiste de subir') await t.desistir();
    else {
      const aviso = stripe.vencerPendente('sub_seg_1');
      if (como === 'vence o prazo') expect(await t.entregar(aviso)).toBe(200);
      else await t.conferir();
    }
    expect(await t.estado()).toMatchObject({ scheduled: marcada, pending: null });
    stripe.virarPeriodo('sub_seg_1');
    expect(stripe.pagas().at(-1)).toEqual({ motivo: 'subscription_cycle', cents: preco('starter') });
  });

  it('subiu de verdade: a descida antiga não volta', async () => {
    const t = await abrir();
    await t.trocar('starter');
    expect((await t.trocar('business')).data.outcome).toBe('applied');
    await t.conferir();
    expect(await t.estado()).toMatchObject({ current: { planCode: 'business' }, scheduled: null });
  });

  it('a Stripe faz a subida com atraso, depois de uma conferência: vale o plano pago, e a descida antiga não volta', async () => {
    const t = await abrir();
    await t.trocar('starter');
    stripe.falha = { metodo: 'subscriptions.update', quando: 'antes' };
    expect((await t.trocar('business')).status).toBe(503);
    expect((await t.conferir()).status).toBe(200);
    const { id, ...pedido } = stripe.de('subscriptions.update').at(-1)!.params as { id: string };
    await stripe.client.subscriptions.update(id, pedido);
    expect(await t.pagou(faturas().at(-1)!.id)).toBe(200);
    expect(await t.estado()).toMatchObject({ current: { planCode: 'business' }, scheduled: null });
    stripe.virarPeriodo('sub_seg_1');
    expect(stripe.pagas().at(-1)).toEqual({ motivo: 'subscription_cycle', cents: preco('business') });
  });
  it('nas últimas horas antes da descida, subir pede para desistir dela primeiro', async () => {
    const t = await abrir();
    await t.trocar('starter');
    vi.useFakeTimers({ toFake: ['Date'], now: sub().items.data[0]!.current_period_end * 1000 - 3 * 3_600_000 });
    expect(await t.ver('business')).toMatchObject({ status: 409, code: 'BILLING_PLAN_CHANGE_SCHEDULED_SOON' });
    await t.desistir();
    expect((await t.ver('business')).status).toBe(200);
  });

  it('cobrança parada por contestação e retomada: a descida volta a ficar marcada', async () => {
    const t = await abrir();
    await t.trocar('starter');
    const gateway = new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: t.repository });
    await gateway.stopSubscriptionRenewal('sub_seg_1');
    await gateway.stopSubscriptionRenewal('sub_seg_1');
    expect(await gateway.resumeSubscriptionRenewal('sub_seg_1')).toBe(true);
    expect((await t.estado()).scheduled).toMatchObject(marcada);
  });

  it('contestação perdida e depois ganha: a renovação volta com a descida que estava marcada', async () => {
    const t = await abrir();
    await t.trocar('starter');
    const mensalidade = sub().latest_invoice!;
    expect(await t.entregar(stripe.contestar(mensalidade, 'charge.dispute.closed', 'lost'))).toBe(200);
    expect(sub()).toMatchObject({ cancel_at_period_end: true, schedule: null });
    expect(await t.entregar(stripe.contestar(mensalidade, 'charge.dispute.closed', 'won', Date.now() + 5_000))).toBe(200);
    expect(sub().cancel_at_period_end).toBe(false);
    stripe.virarPeriodo('sub_seg_1');
    expect(stripe.pagas().at(-1)).toEqual({ motivo: 'subscription_cycle', cents: preco('starter') });
  });

  it('o cliente cancelou depois: não volta a marcar', async () => {
    const t = await abrir();
    await t.trocar('starter');
    const gateway = new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: t.repository });
    await gateway.stopSubscriptionRenewal('sub_seg_1');
    expect((await t.cancelar()).status).toBe(200);
    expect(await gateway.resumeSubscriptionRenewal('sub_seg_1')).toBe(false);
    expect(sub()).toMatchObject({ cancel_at_period_end: true, schedule: null });
    expect(JSON.stringify(sub().metadata)).not.toContain('price_starter');
  });
});

describe('cancelar com a diferença em aberto', () => {
  it.each(['cliente', 'servidor'] as const)('pedido do %s: a fatura em aberto é anulada', async (quem) => {
    const t = await abrir();
    stripe.cartaoRecusado = true;
    await t.trocar('business');
    if (quem === 'cliente') expect((await t.cancelar()).status).toBe(200);
    else await new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: t.repository }).stopSubscriptionRenewal('sub_seg_1');
    expect(faturas().at(-1)!.status).toBe('void');
    expect(sub()).toMatchObject({ cancel_at_period_end: true, pending_update: null });
  });
});

describe('devolução só da diferença', () => {
  /** Mensalidade paga, troca paga, as duas avisadas. */
  async function trocado(plano: Plano, ciclo: Ciclo = 'monthly') {
    const t = await abrir();
    const [base, antes] = [faturas()[0]!.id, await t.local()];
    await t.pagou(base, INICIO * 1000);
    expect((await t.trocar(plano, ciclo)).data.outcome).toBe('applied');
    const diferenca = faturas().at(-1)!.id;
    await t.pagou(diferenca);
    return { t, base, antes, diferenca, cobrado: stripe.pagas().length };
  }

  it('no mesmo ciclo: volta ao plano anterior, com acesso, sem cobrar; repetir não muda nada', async () => {
    const { t, antes, diferenca, cobrado } = await trocado('business');
    expect(await t.entregar(stripe.devolver(diferenca))).toBe(200);
    expect(await t.local()).toEqual(antes);
    expect([await t.acesso(), stripe.cobrando(), stripe.pagas().length]).toEqual([true, ['price_professional_monthly'], cobrado]);
    const pedidos = stripe.de('subscriptions.update').length;
    expect(await t.entregar(stripe.devolver(diferenca))).toBe(200);
    expect(await t.local()).toEqual(antes);
    expect(stripe.de('subscriptions.update').length).toBe(pedidos);
    expect((await t.estado()).changeable).toBe(true);
  });

  it('mensal para anual: volta ao mensal só até o fim do mês já pago, e a troca espera até lá', async () => {
    const { t, antes, diferenca, cobrado } = await trocado('professional', 'yearly');
    expect(await t.entregar(stripe.devolver(diferenca))).toBe(200);
    await t.entregar(t.aviso(Date.now() + 1_000));
    expect(await t.local()).toEqual(antes);
    expect([await t.acesso(), stripe.pagas().length]).toEqual([true, cobrado]);
    expect(await t.ver('enterprise')).toMatchObject({ status: 409, code: 'BILLING_PLAN_CHANGE_AFTER_REFUND' });
    stripe.virarPeriodo('sub_seg_1');
    expect(stripe.pagas().at(-1)).toEqual({ motivo: 'subscription_cycle', cents: preco('professional') });
  });

  it('devolução parcial: fica no plano novo', async () => {
    const { t, diferenca } = await trocado('business');
    await t.entregar(stripe.devolver(diferenca, 100));
    expect([(await t.local()).plano, await t.acesso()]).toEqual(['business', true]);
  });

  it.each(['business', 'professional'] as const)('contestação da diferença (%s) volta ao plano anterior; ganha, o plano pago volta', async (plano) => {
    const { t, antes, diferenca, cobrado } = await trocado(plano, plano === 'business' ? 'monthly' : 'yearly');
    const depois = await t.local();
    await t.entregar(stripe.contestar(diferenca, 'charge.dispute.created', 'needs_response', Date.now() + 1_000));
    expect([await t.local(), await t.acesso()]).toEqual([antes, true]);
    await t.entregar(stripe.contestar(diferenca, 'charge.dispute.closed', 'won', Date.now() + 5_000));
    expect([await t.local(), await t.acesso(), stripe.pagas().length]).toEqual([depois, true, cobrado]);
  });

  it('contestação já ganha e o aviso de abertura chega atrasado: nada volta', async () => {
    const { t, diferenca } = await trocado('business');
    const aberta = stripe.contestar(diferenca, 'charge.dispute.created', 'needs_response', Date.now() + 1_000);
    await t.entregar(stripe.contestar(diferenca, 'charge.dispute.closed', 'won', Date.now() + 5_000));
    await t.entregar(aberta);
    expect(await t.local()).toMatchObject({ plano: 'business' });
  });

  it('trocou de novo depois, pagando: a devolução antiga não desfaz a troca nova', async () => {
    const { t, diferenca } = await trocado('business');
    await t.trocar('enterprise');
    await t.entregar(stripe.devolver(diferenca));
    expect([(await t.local()).plano, await t.acesso()]).toEqual(['enterprise', true]);
  });

  it('a mensalidade também foi devolvida: a diferença devolvida não segura o acesso', async () => {
    const { t, base, diferenca } = await trocado('professional', 'yearly');
    await t.entregar(stripe.devolver(diferenca));
    await t.entregar(stripe.devolver(base));
    expect(await t.acesso()).toBe(false);
  });

  it('o mês pago já acabou: devolvido o anual, não há período pago a manter', async () => {
    const { t, diferenca } = await trocado('professional', 'yearly');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 40 * DIA });
    await t.entregar(stripe.devolver(diferenca));
    expect(await t.acesso()).toBe(false);
  });

  it('com descida marcada: ela continua marcada', async () => {
    const { t, diferenca } = await trocado('business');
    await t.trocar('starter');
    await t.entregar(stripe.devolver(diferenca));
    expect(await t.estado()).toMatchObject({ current: { planCode: 'professional' }, scheduled: { planCode: 'starter' } });
  });

  describe('contestação do anual ganha', () => {
    /** Professional anual pago; a contestação tirou e devolveu o período sem cobrança. */
    const ganha = async () => {
      const { t, diferenca } = await trocado('professional', 'yearly');
      await t.entregar(stripe.contestar(diferenca, 'charge.dispute.created', 'needs_response', Date.now() + 1_000));
      await t.entregar(stripe.contestar(diferenca, 'charge.dispute.closed', 'won', Date.now() + 5_000));
      return t;
    };

    it('trocar continua livre: cobra o ano novo menos o que ainda valia, na mesma assinatura', async () => {
      const t = await ganha();
      expect(await t.estado()).toMatchObject({ changeable: true, current: { planCode: 'professional', interval: 'yearly' } });
      const cotacao = await t.ver('business', 'yearly');
      const agora = cotacao.data.amountNowCents as number;
      // Comprado agora há pouco: sobra o ano quase inteiro de crédito.
      const cheio = preco('business', 'yearly') - preco('professional', 'yearly');
      expect(agora).toBeGreaterThanOrEqual(cheio);
      expect(agora - cheio).toBeLessThan(100);
      expect(cotacao.data).toMatchObject({ timing: 'now', recurringCents: preco('business', 'yearly') });
      expect((await t.confirmar('business', 'yearly', cotacao.data)).data).toMatchObject({ outcome: 'applied' });
      expect(await t.local()).toMatchObject({ plano: 'business', ciclo: 'yearly' });
      expect(stripe.pagas().at(-1)).toEqual({ motivo: 'subscription_update', cents: agora });
      expect(stripe.cobrando()).toEqual(['price_business_yearly']);
    });

    it('cartão recusado: o anual pago fica; pagando pelo link, o plano novo entra', async () => {
      const t = await ganha();
      stripe.cartaoRecusado = true;
      expect((await t.trocar('business', 'yearly')).data).toMatchObject({ outcome: 'payment_required' });
      expect(await t.local()).toMatchObject({ plano: 'professional', ciclo: 'yearly' });
      const fatura = stripe.assinaturas.get('sub_seg_1')!.latest_invoice!;
      stripe.cartaoRecusado = false;
      stripe.pagarFatura(fatura);
      expect(await t.pagou(fatura)).toBe(200);
      expect(await t.local()).toMatchObject({ plano: 'business', ciclo: 'yearly' });
    });

    it('descer: marca para o fim do ano pago', async () => {
      const t = await ganha();
      const { fim } = await t.local();
      expect((await t.trocar('starter', 'yearly')).data).toMatchObject({ outcome: 'scheduled', effectiveAt: fim });
    });
  });

  it('Stripe sem resposta: 503; o reenvio termina', async () => {
    const { t, antes, diferenca } = await trocado('business');
    const aviso = stripe.devolver(diferenca);
    stripe.falha = { metodo: 'subscriptions.update', quando: 'antes' };
    expect(await t.entregar(aviso)).toBe(503);
    // O que está pago já vale aqui; a Stripe ainda cobra o plano de antes, e o reenvio termina.
    expect([(await t.local()).plano, stripe.cobrando()]).toEqual(['professional', ['price_business_monthly']]);
    expect(await t.entregar(aviso)).toBe(200);
    expect([await t.local(), stripe.cobrando()]).toEqual([antes, ['price_professional_monthly']]);
  });
});