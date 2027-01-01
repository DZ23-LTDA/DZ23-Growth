import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { subscriptionGrantsAccess } from '../api/src/billing/licenses/subscription-selection.js';
import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { nextPlanStep, planEntitlement } from '../api/src/billing/subscriptions/plan-entitlement.js';
import { PORTAL_PLAN_CHANGE_WARNING, warnPortalPlanChange } from '../api/src/billing/webhooks/webhook-endpoint-check.js';
import { PLAN_PRICES_CENTS } from '../shared/src/plan-matrix.js';
import { DIA, STRIPE_TEST_SECRET, segBilling } from './helpers/billing-stripe-events.js';
import { PRECOS_ENV, StripePlanFake } from './helpers/stripe-plan-fake.js';

/** O tempo pago vale inteiro, uma vez só, em qualquer situação da assinatura (R-SEG-24). Stripe simulada; nenhuma chamada externa. */
const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));

const AGORA = Date.UTC(2026, 5, 20, 12);
const INICIO = Math.floor((AGORA - 10 * DIA) / 1000);
type Plano = keyof typeof PLAN_PRICES_CENTS;
type Ciclo = 'monthly' | 'sixMonth' | 'yearly';
const preco = (plano: Plano, ciclo: Ciclo) => PLAN_PRICES_CENTS[plano][ciclo];
const dia = (segundos: number) => new Date(segundos * 1000).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

const agora = () => Math.floor(Date.now() / 1000);

let stripe: StripePlanFake;
beforeEach(() => { vi.useFakeTimers({ now: AGORA, toFake: ['Date'] }); stripe = new StripePlanFake(); lugar.client = stripe.client; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function abrir(input: { semAssinatura?: boolean; cupom?: number } = {}) {
  stripe.cupom = input.cupom ?? 0;
  const S = input.semAssinatura ? undefined : stripe.criar({ id: 'sub_seg_1', price: 'price_professional_monthly', inicio: INICIO });
  const { billing, repository, subscription } = segBilling({
    precos: PRECOS_ENV, gateway: (repo) => new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: repo }), semAssinatura: Boolean(input.semAssinatura),
    extra: { interval: 'monthly', currentPeriodStart: new Date(INICIO * 1000).toISOString(), ...(S ? { currentPeriodEnd: new Date(S.items.data[0]!.current_period_end * 1000).toISOString() } : {}) },
  });
  if (S) await repository.saveSubscription({ ...subscription, planId: (await repository.getPlanByCode('professional'))!.id });
  const escopo = { tenantId: subscription.tenantId, companyId: subscription.companyId };
  const entregar = async (aviso: Record<string, unknown>) => {
    vi.setSystemTime(Date.now() + 1_000);
    const rawBody = JSON.stringify(aviso);
    const t = Math.floor(Date.now() / 1000);
    return billing.webhooks.process({ rawBody, signatureHeader: `t=${t},v1=${createHmac('sha256', STRIPE_TEST_SECRET).update(`${t}.${rawBody}`).digest('hex')}` });
  };
  const paga = (id: string) => entregar(stripe.evento('invoice.paid', { ...stripe.faturas.get(id)!, object: 'invoice', status_transitions: { paid_at: Math.floor(Date.now() / 1000) } }));
  if (S) await paga(S.latest_invoice!);
  return {
    S: S!, billing, repository, escopo, entregar, paga, subscription,
    item: () => S!.items.data[0]!,
    local: async () => (await repository.getActiveSubscription(escopo))!,
    acesso: async () => subscriptionGrantsAccess((await repository.getActiveSubscription(escopo))!, new Date()),
    estado: () => billing.planChanges.status(escopo),
    conferir: () => billing.reconcilePayment(escopo),
    cotar: (planCode: Plano, interval: Ciclo) => billing.planChanges.preview({ ...escopo, planCode, interval }),
    trocar: async (planCode: Plano, interval: Ciclo) => {
      const cotacao = await billing.planChanges.preview({ ...escopo, planCode, interval });
      return billing.planChanges.change({ ...escopo, planCode, interval, amountNowCents: cotacao.amountNowCents, ...(cotacao.prorationDate ? { prorationDate: cotacao.prorationDate } : {}) });
    },
    contratar: (planCode: Plano, interval: Ciclo) => billing.createCheckoutSession({ ...escopo, planCode, interval, successUrl: 'http://localhost:5173/ok', cancelUrl: 'http://localhost:5173/nao' }),
    contestar: (fatura: string) => entregar(stripe.contestar(fatura, 'charge.dispute.created', 'needs_response')),
    ganhar: (fatura: string) => entregar(stripe.contestar(fatura, 'charge.dispute.closed', 'won')),
    /** O mês acaba; `cobrar: false` para na hora em que a fatura ainda é rascunho. */
    virar: async ({ cobrar = true } = {}) => {
      const virada = S!.items.data[0]!.current_period_end;
      vi.setSystemTime(virada * 1000 + 60_000);
      stripe.virarPeriodo('sub_seg_1', { rascunho: !cobrar });
      await entregar(stripe.evento(S!.status === 'canceled' ? 'customer.subscription.deleted' : 'customer.subscription.updated', S!));
      const fatura = stripe.faturas.get(S!.latest_invoice!)!;
      if (S!.status !== 'canceled' && fatura.status === 'paid') await paga(fatura.id);
      return virada;
    },
  };
}

/** Do mensal para o anual, e o anual contestado: a pessoa volta ao mensal que já tinha pago. */
async function anualContestado() {
  const t = await abrir();
  await t.trocar('professional', 'yearly');
  const anual = t.S.latest_invoice!;
  await t.paga(anual);
  const fim = t.item().current_period_end;
  await t.contestar(anual);
  expect(await t.local()).toMatchObject({ interval: 'monthly' });
  return { ...t, anual, fim };
}
const pagas = () => stripe.pagas().length;
/** Quanto tempo de um plano o valor de outro compra: o que sobra dele, pelo preço por dia de cada um. */
const viraTempo = (sobra: number, de: { preco: number; periodo: number }, para: { preco: number; periodo: number }) => sobra * (de.preco / de.periodo) / (para.preco / para.periodo);

describe('contestação ganha depois da virada do mês', () => {
  it('o anual volta com o fim adiado pelo mês pago no meio: os dias usados inteiros, os outros pelo valor; sem cobrança nem devolução', async () => {
    const t = await anualContestado();
    const virada = await t.virar();
    const mes = t.item().current_period_end - virada;
    vi.setSystemTime(Date.now() + 10 * DIA);
    const cobradas = pagas();
    await t.ganhar(t.anual);
    const usados = Math.floor(Date.now() / 1000) - virada;
    expect(await t.local()).toMatchObject({ interval: 'yearly', status: 'active' });
    expect(t.item().price.id).toBe('price_professional_yearly');
    const fim = t.item().current_period_end;
    const sobra = viraTempo(mes - usados, { preco: preco('professional', 'monthly'), periodo: mes }, { preco: preco('professional', 'yearly'), periodo: 365 * DIA / 1000 });
    expect(Math.abs(fim - (t.fim + usados + sobra))).toBeLessThan(120);
    expect(pagas()).toBe(cobradas);
    // Repetir e conferir não mudam nada.
    await t.ganhar(t.anual);
    await t.conferir();
    expect(t.item().current_period_end).toBe(fim);
    expect(pagas()).toBe(cobradas);
  });

  it('renovação em rascunho: é dispensada, e nada é cobrado', async () => {
    const t = await anualContestado();
    const virada = await t.virar({ cobrar: false });
    const cobradas = pagas();
    await t.ganhar(t.anual);
    stripe.cobrarRenovacao('sub_seg_1');
    expect(pagas()).toBe(cobradas);
    // O mês acabou um minuto antes de a contestação ser ganha: esse minuto sem plano também volta.
    expect(t.item().current_period_end).toBe(t.fim + agora() - 1 - virada);
    expect(await t.acesso()).toBe(true);
  });

  it('renovação recusada: não apaga o que foi pago; ganha, o acesso volta e a cobrança recusada é dispensada', async () => {
    const t = await anualContestado();
    stripe.cartaoRecusado = true;
    const virada = await t.virar();
    const recusada = t.S.latest_invoice!;
    await t.entregar(stripe.evento('invoice.payment_failed', { ...stripe.faturas.get(recusada)!, object: 'invoice' }));
    expect((await t.local()).status).toBe('past_due');
    const cobradas = pagas();
    await t.ganhar(t.anual);
    expect(await t.acesso()).toBe(true);
    expect(await t.local()).toMatchObject({ interval: 'yearly', status: 'active' });
    expect(stripe.faturas.get(recusada)!.status).toBe('void');
    expect(pagas()).toBe(cobradas);
    expect(t.item().current_period_end).toBe(t.fim + agora() - 1 - virada);
  });

  it('término marcado: o tempo pago volta e o término continua valendo no fim dele', async () => {
    const t = await anualContestado();
    await t.billing.subscriptions.cancelSubscription({ ...t.escopo, subscriptionId: t.subscription.id, cancelAtPeriodEnd: true });
    await t.ganhar(t.anual);
    expect(t.S).toMatchObject({ cancel_at_period_end: true });
    expect(await t.estado()).toMatchObject({ endsAt: new Date(t.fim * 1000).toISOString(), notices: [expect.stringMatching(new RegExp(`A contestação terminou.*não renova: vale até ${dia(t.fim)}, e nada mais será cobrado`, 'u'))] });
  });

  it('assinatura já encerrada: o acesso volta pelo que falta, sem assinatura nem cobrança nova, e a tela diz até quando', async () => {
    const t = await anualContestado();
    await t.billing.subscriptions.cancelSubscription({ ...t.escopo, subscriptionId: t.subscription.id, cancelAtPeriodEnd: true });
    const virada = await t.virar();
    expect([t.S.status, await t.acesso()]).toEqual(['canceled', false]);
    // Doze dias sem plano nenhum até a vitória: voltam para o fim, e a tela conta.
    vi.setSystemTime(Date.now() + 12 * DIA);
    const cobradas = pagas();
    await t.ganhar(t.anual);
    t.fim += agora() - 1 - virada;
    expect(await t.acesso()).toBe(true);
    expect(await t.local()).toMatchObject({ status: 'canceled', interval: 'yearly', paidUntil: new Date(t.fim * 1000).toISOString() });
    expect([stripe.cobrando(), pagas()]).toEqual([[], cobradas]);
    expect(await t.estado()).toMatchObject({ changeable: false, endsAt: new Date(t.fim * 1000).toISOString(), notices: [expect.stringMatching(new RegExp(`${dia(t.fim)}\\. Os 12 dias em que você ficou sem plano voltaram`, 'u'))] });
    await expect(t.contratar('professional', 'monthly')).rejects.toMatchObject({ code: 'BILLING_SUBSCRIPTION_PAID_TIME_LEFT', message: expect.stringContaining(dia(t.fim)) });
    // Acabou o tempo pago: o acesso acaba junto, e contratar volta a ser possível.
    vi.setSystemTime(t.fim * 1000 + 60_000);
    expect(await t.acesso()).toBe(false);
    await expect(t.contratar('professional', 'monthly')).resolves.toBeDefined();
  });

  it('já contratou outra assinatura: o que faltava da anterior soma nela, sem cobrança, e a renovação do mensal para', async () => {
    const t = await anualContestado();
    await t.billing.subscriptions.cancelSubscription({ ...t.escopo, subscriptionId: t.subscription.id, cancelAtPeriodEnd: true });
    await t.virar();
    const { checkoutSessionId } = await t.contratar('professional', 'monthly');
    await t.entregar(stripe.pagarCheckout(checkoutSessionId));
    const nova = stripe.assinaturas.get(`sub_${checkoutSessionId}`)!;
    await t.paga(nova.latest_invoice!);
    const { current_period_start: contratou, current_period_end: fimDoMes } = nova.items.data[0]!;
    const cobradas = pagas();
    await t.ganhar(t.anual);
    const usados = Math.floor(Date.now() / 1000) - contratou;
    const sobra = viraTempo(fimDoMes - contratou - usados, { preco: preco('professional', 'monthly'), periodo: fimDoMes - contratou }, { preco: preco('professional', 'yearly'), periodo: 365 * DIA / 1000 });
    // O anual ficou parado enquanto o mensal foi usado; os dias do mensal que sobraram somam pelo valor.
    expect(await t.local()).toMatchObject({ stripeSubscriptionId: nova.id, status: 'active', interval: 'yearly' });
    const fim = Date.parse((await t.local()).paidUntil!) / 1000;
    expect(fim).toBe(nova.items.data[0]!.current_period_end);
    expect(Math.abs(fim - (t.fim + usados + sobra))).toBeLessThan(120);
    expect([pagas(), stripe.cobrando()]).toEqual([cobradas, []]);
    expect((await t.estado()).notices).toEqual([expect.stringMatching(new RegExp(`A contestação terminou.*não renova: vale até ${dia(fim)}`, 'u'))]);
  });
  it('a Stripe não aceita a mudança: o DZ23 mantém o acesso pago e registra a recusa', async () => {
    const t = await anualContestado();
    await t.virar();
    const trilha = vi.spyOn(t.repository, 'recordBillingEvent');
    const update = stripe.client.subscriptions.update;
    stripe.client.subscriptions.update = async () => { throw Object.assign(new Error('recusado'), { type: 'StripeInvalidRequestError', statusCode: 400 }); };
    await t.ganhar(t.anual);
    expect(await t.acesso()).toBe(true);
    expect((await t.local()).paidUntil! > new Date(t.fim * 1000).toISOString()).toBe(true);
    expect(trilha.mock.calls.map(([event]) => event.metadata)).toContainEqual(expect.objectContaining({ provider: 'refused' }));
    // A Stripe voltou a aceitar: a conferência termina.
    stripe.client.subscriptions.update = update;
    await t.conferir();
    expect(t.item().price.id).toBe('price_professional_yearly');
  });
});

describe('com contestação aberta', () => {
  it('semestral e anual não são vendidos; a tela diz por quê e o que fazer; o mensal continua', async () => {
    const t = await anualContestado();
    expect((await t.estado()).notices).toEqual([expect.stringMatching(/contestação no banco.*plano mensal.*encerrar a contestação/u)]);
    for (const ciclo of ['sixMonth', 'yearly'] as const) {
      await expect(t.trocar('business', ciclo)).rejects.toMatchObject({ statusCode: 409 });
    }
  });

  it('troca já marcada para o anual: aparece em espera, e desistir vale também depois de ganha', async () => {
    const t = await abrir();
    await t.trocar('starter', 'yearly');
    await t.contestar(t.S.latest_invoice!);
    expect((await t.estado()).scheduled).toMatchObject({ planCode: 'starter', interval: 'yearly', waitsDispute: true });
    expect((await t.billing.planChanges.undo(t.escopo)).scheduled).toBeNull();
    await t.ganhar(t.S.latest_invoice!);
    expect((await t.estado()).scheduled).toBeNull();
    await t.virar();
    expect(t.item().price.id).toBe('price_professional_monthly');
  });

  it('dinheiro do tempo pago devolvido e a Stripe sem responder: o acesso não segue pelo que foi devolvido', async () => {
    const t = await anualContestado();
    await t.virar();
    await t.ganhar(t.anual);
    expect((await t.local()).paidUntil).toBeDefined();
    const aviso = stripe.devolver(t.anual);
    stripe.falha = { metodo: 'subscriptions.retrieve', quando: 'antes' };
    await expect(t.entregar(aviso)).rejects.toMatchObject({ statusCode: 503 });
    expect((await t.local()).paidUntil).toBeUndefined();
  });

  it('contratar de novo: anual recusado, mensal aceito', async () => {
    const t = await anualContestado();
    await t.billing.subscriptions.cancelSubscription({ ...t.escopo, subscriptionId: t.subscription.id, cancelAtPeriodEnd: false });
    await expect(t.contratar('professional', 'yearly')).rejects.toMatchObject({ code: 'BILLING_PLAN_CHANGE_DISPUTE_OPEN' });
    await expect(t.contratar('professional', 'monthly')).resolves.toBeDefined();
  });

  it('mensalidade em contestação: subir para o anual é recusado', async () => {
    const t = await abrir();
    await t.trocar('business', 'monthly');
    await t.paga(t.S.latest_invoice!);
    await t.contestar(t.S.latest_invoice!);
    vi.setSystemTime(t.item().current_period_end * 1000 - DIA);
    await t.virar();
    await expect(t.cotar('business', 'yearly')).rejects.toMatchObject({ code: 'BILLING_PLAN_CHANGE_DISPUTE_OPEN' });
  });

  it('dois anuais pagos: os tempos se somam', async () => {
    const t = await anualContestado();
    const virada = await t.virar();
    // Comprado direto na Stripe, por fora das recusas daqui.
    await stripe.client.subscriptions.update('sub_seg_1', { items: [{ id: t.item().id, price: 'price_professional_yearly' }], payment_behavior: 'pending_if_incomplete', proration_behavior: 'always_invoice', proration_date: Math.floor(Date.now() / 1000) });
    const segundo = t.S.latest_invoice!;
    await t.paga(segundo);
    const fimDoSegundo = t.item().current_period_end;
    await t.ganhar(t.anual);
    // O primeiro ficou parado desde a virada: o que faltava dele vem inteiro depois do segundo.
    expect(Date.parse((await t.local()).paidUntil!) / 1000).toBe(fimDoSegundo + (t.fim - virada));
    expect(await t.acesso()).toBe(true);
  });
});

describe('o que não chegou ou não coube na conta', () => {
  it('aviso de devolução perdido: "Conferir pagamento" pergunta à Stripe e aplica', async () => {
    const t = await abrir();
    stripe.devolver(t.S.latest_invoice!);
    expect(await t.acesso()).toBe(true);
    await t.conferir();
    expect(await t.acesso()).toBe(false);
    // O aviso atrasado, depois, não muda mais nada.
    const depois = await t.local();
    await t.entregar(stripe.devolver(t.S.latest_invoice!));
    expect((await t.local()).paymentReversedAt).toBe(depois.paymentReversedAt);
  });

  it('aviso de contestação perdido: "Conferir pagamento" aplica a aberta e, depois, a ganha', async () => {
    const t = await abrir();
    stripe.contestar(t.S.latest_invoice!, 'charge.dispute.created', 'needs_response');
    await t.conferir();
    expect(await t.acesso()).toBe(false);
    stripe.contestar(t.S.latest_invoice!, 'charge.dispute.closed', 'won');
    await t.conferir();
    expect(await t.acesso()).toBe(true);
  });

  it('mensalidade devolvida depois da subida que usou o crédito dela: o que sobrou pago vale a parte dele, e a tela diz até quando', async () => {
    const t = await abrir();
    const mensalidade = t.S.latest_invoice!;
    vi.setSystemTime(t.item().current_period_end * 1000 - 3 * DIA);
    await t.trocar('business', 'monthly');
    const [em, fim] = [Math.floor(Date.now() / 1000), t.item().current_period_end];
    await t.paga(t.S.latest_invoice!);
    await t.entregar(stripe.devolver(mensalidade));
    expect(await t.acesso()).toBe(true);
    const paga = (preco('business', 'monthly') - preco('professional', 'monthly')) / preco('business', 'monthly');
    const ate = Date.parse((await t.local()).paidUntil!) / 1000;
    expect(Math.abs(ate - (em + (fim - em) * paga))).toBeLessThan(120);
    expect(await t.estado()).toMatchObject({ endsAt: new Date(ate * 1000).toISOString(), subscribe: null, notices: [expect.stringContaining(`termina em ${dia(ate)}`)] });
    expect(stripe.cobrando()).toEqual([]);
    vi.setSystemTime(ate * 1000 + 60_000);
    expect(await t.acesso()).toBe(false);
    expect(await t.estado()).toMatchObject({ reason: 'BILLING_PLAN_CHANGE_PAYMENT_REVERSED', subscribe: 'any', notices: [expect.stringMatching(/dinheiro.*voltou.*contrate um plano de novo/u)] });
  });

  it('cupom criado no painel da Stripe: o crédito da troca nunca passa do que foi pago', async () => {
    const t = await abrir({ cupom: 0.5 });
    await t.trocar('professional', 'yearly');
    const anual = t.S.latest_invoice!;
    await t.paga(anual);
    await t.contestar(anual);
    await t.ganhar(anual);
    expect(t.S.status).toBe('trialing');
    const pago = stripe.pagas().reduce((soma, fatura) => soma + fatura.cents, 0);
    const cotacao = await t.cotar('business', 'yearly');
    expect(preco('business', 'yearly') - cotacao.amountNowCents).toBeLessThanOrEqual(pago);
    expect(preco('business', 'yearly') - cotacao.amountNowCents).toBeGreaterThan(pago * 0.9);
  });

  it('período pago que já acabou não conta como tempo pago', async () => {
    const [start, end] = [new Date(INICIO * 1000 - 60 * DIA).toISOString(), new Date(INICIO * 1000 - 30 * DIA).toISOString()];
    expect(planEntitlement([{ id: 'in_velha', createdAt: start, start, end, priceId: 'price_starter_monthly', priceCents: 100, valueCents: 100 }], [], new Date(), () => ({ level: 1, months: 1 }))?.valid ?? false).toBe(false);
    // Na vida real: o anual contestado e o mês seguinte sem pagamento. Do mês que acabou não sobra nada.
    const t = await anualContestado();
    stripe.cartaoRecusado = true;
    await t.virar();
    await t.conferir();
    expect((await t.local()).paidUntil).toBeUndefined();
  });
});

describe('contratar e portal', () => {
  it('oito pedidos no mesmo instante: uma sessão aberta só', async () => {
    const t = await abrir({ semAssinatura: true });
    await Promise.allSettled(Array.from({ length: 8 }, () => t.contratar('business', 'monthly')));
    expect([...stripe.sessoes.values()].filter((sessao) => sessao.status === 'open')).toHaveLength(1);
  });

  it('servidores com relógios diferentes: o checkout anterior é fechado mesmo assim', async () => {
    const t = await abrir({ semAssinatura: true });
    for (let vez = 0; vez < 3; vez += 1) {
      await t.contratar('business', 'monthly');
      vi.setSystemTime(Date.now() - 5_000);
    }
    expect([...stripe.sessoes.values()].filter((sessao) => sessao.status === 'open')).toHaveLength(1);
  });

  it('tempo pago além do que a Stripe aceita: vai em partes, sem mexer a cada leitura', () => {
    const now = new Date();
    const daqui = (dias: number) => new Date(now.getTime() + dias * DIA).toISOString();
    const right = { priceId: 'price_a', until: daqui(1_000), source: 'difference' as const, valid: true, owner: 'sub_1', stretches: [] };
    const state = { stripeSubscriptionId: 'sub_1', status: 'trialing' as const, priceId: 'price_a', currentPeriodEnd: daqui(30), supported: true, ending: false, paidTerm: true, endedByRequest: false };
    const step = nextPlanStep(state, undefined, right, now);
    expect(step).toMatchObject({ do: 'move', priceId: 'price_a' });
    const until = (step as { until: string }).until;
    expect(Date.parse(until)).toBeLessThan(now.getTime() + 730 * DIA);
    expect(nextPlanStep({ ...state, currentPeriodEnd: until }, undefined, right, new Date(now.getTime() + 10 * DIA))).toBeUndefined();
  });

  it('portal com troca de plano ligada: o servidor avisa ao subir; desligada, nada; sem resposta, avisa que não conferiu', async () => {
    const gateway = new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: segBilling().repository });
    const avisos: string[][] = [];
    const conferir = () => warnPortalPlanChange(() => gateway.portalAllowsPlanChange(), (...aviso) => { avisos.push(aviso); });
    await conferir();
    expect(avisos).toEqual([]);
    stripe.portalTroca = true;
    await conferir();
    expect(avisos).toEqual([['stripe_portal_plan_change_enabled', PORTAL_PLAN_CHANGE_WARNING]]);
    stripe.falha = { metodo: 'billingPortal.configurations.list', quando: 'antes' };
    await conferir();
    expect(avisos[1]?.[0]).toBe('stripe_portal_not_checked');
  });
});