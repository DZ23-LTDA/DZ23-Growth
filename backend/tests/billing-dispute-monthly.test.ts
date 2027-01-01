import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { subscriptionGrantsAccess } from '../api/src/billing/licenses/subscription-selection.js';
import { movementReplaces, type PaymentMovement } from '../api/src/billing/payment-movements.js';
import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { planEntitlement } from '../api/src/billing/subscriptions/plan-entitlement.js';
import { PLAN_CODES, PLAN_PRICES_CENTS } from '../shared/src/plan-matrix.js';
import { DIA, STRIPE_TEST_SECRET, segBilling } from './helpers/billing-stripe-events.js';
import { PRECOS_ENV, StripePlanFake } from './helpers/stripe-plan-fake.js';

/**
 * Mensal contratado enquanto o pagamento do plano longo está em contestação (R-SEG-25): uma assinatura só cobra, o longo volta inteiro se a
 * contestação for ganha, e tempo dado é dinheiro pago. Os dias sem plano nenhum até a vitória também voltam, e quem cancelou não volta a ser
 * cobrado por nenhuma assinatura da empresa até pedir de novo (R-SEG-27). A conta esperada é escrita aqui, sem usar o código do produto. Stripe simulada.
 */
const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));

const AGORA = Date.UTC(2026, 5, 20, 12);
const UM_DIA = 86_400;
type Plano = keyof typeof PLAN_PRICES_CENTS;
type Ciclo = 'monthly' | 'sixMonth' | 'yearly';
type Escolha = `${Plano}_${Ciclo}`;
const partes = (escolha: Escolha) => escolha.split('_') as [Plano, Ciclo];
const cents = (escolha: Escolha) => { const [plano, ciclo] = partes(escolha); return PLAN_PRICES_CENTS[plano][ciclo]; };
const nivel = (escolha: Escolha) => PLAN_CODES.indexOf(partes(escolha)[0]);
const seg = () => Math.floor(Date.now() / 1000);
const dia = (segundos: number) => new Date(segundos * 1000).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

let stripe: StripePlanFake;
beforeEach(() => { vi.useFakeTimers({ now: AGORA, toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function abrir(longo: Escolha) {
  vi.setSystemTime(AGORA);
  stripe = new StripePlanFake();
  lugar.client = stripe.client;
  const L = stripe.criar({ id: 'sub_seg_1', price: `price_${longo}`, inicio: seg() - 5 * UM_DIA });
  const { billing, repository, subscription } = segBilling({
    precos: PRECOS_ENV, gateway: (repo) => new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: repo }),
    extra: { interval: partes(longo)[1], currentPeriodStart: new Date(L.items.data[0]!.current_period_start * 1000).toISOString(), currentPeriodEnd: new Date(L.items.data[0]!.current_period_end * 1000).toISOString() },
  });
  await repository.saveSubscription({ ...subscription, planId: (await repository.getPlanByCode(partes(longo)[0]))!.id });
  const escopo = { tenantId: subscription.tenantId, companyId: subscription.companyId };
  /** A resposta 503 é reenviada depois, como a Stripe faz. */
  const insistir = async <T>(pedir: () => Promise<T>): Promise<T> => {
    for (let vez = 0; ; vez += 1) {
      try { return await pedir(); } catch (error) {
        if ((error as { statusCode?: number }).statusCode !== 503 || vez > 3) throw error;
        vi.setSystemTime(Date.now() + 61_000);
      }
    }
  };
  const umaVez = (aviso: Record<string, unknown>) => {
    const rawBody = JSON.stringify(aviso);
    const t = seg();
    return billing.webhooks.process({ rawBody, signatureHeader: `t=${t},v1=${createHmac('sha256', STRIPE_TEST_SECRET).update(`${t}.${rawBody}`).digest('hex')}` });
  };
  const entregar = async (aviso: Record<string, unknown>) => { vi.setSystemTime(Date.now() + 1_000); await insistir(() => umaVez(aviso)); };
  const paga = (id: string) => stripe.evento('invoice.paid', { ...stripe.faturas.get(id)!, object: 'invoice', status_transitions: { paid_at: seg() } });
  const primeira = L.latest_invoice!;
  await entregar(paga(primeira));
  return {
    L, primeira, billing, repository, escopo, entregar, umaVez, paga, insistir, subscription,
    fimDoLongo: L.items.data[0]!.current_period_end,
    contestar: () => stripe.contestar(primeira, 'charge.dispute.created', 'needs_response'),
    decidir: (ganha: boolean) => stripe.contestar(primeira, 'charge.dispute.closed', ganha ? 'won' : 'lost'),
    contratar: async (mensal: Escolha) => {
      const [planCode, interval] = partes(mensal);
      const { checkoutSessionId } = await insistir(() => billing.createCheckoutSession({ ...escopo, planCode, interval, successUrl: 'http://localhost:5173/ok', cancelUrl: 'http://localhost:5173/nao' }));
      const aviso = stripe.pagarCheckout(checkoutSessionId);
      const M = stripe.assinaturas.get(`sub_${checkoutSessionId}`)!;
      return { M, avisos: [aviso, paga(M.latest_invoice!), stripe.evento('customer.subscription.updated', M)] };
    },
    /** O mês do mensal acaba e a Stripe cobra o próximo, ou encerra a assinatura. Devolve os avisos. */
    virar: (M: typeof L) => {
      vi.setSystemTime(M.items.data[0]!.current_period_end * 1000 + 60_000);
      stripe.virarPeriodo(M.id);
      if (M.status === 'canceled') return [stripe.evento('customer.subscription.deleted', M)];
      return [stripe.evento('customer.subscription.updated', M), paga(M.latest_invoice!)];
    },
    conferir: () => insistir(() => billing.reconcilePayment(escopo)),
    estado: () => insistir(() => billing.planChanges.status(escopo)),
    ver: async () => {
      const local = (await repository.getActiveSubscription(escopo))!;
      return { plano: `${(await repository.getPlanById(local.planId))!.code}_${local.interval}`, acesso: subscriptionGrantsAccess(local, new Date()), fim: Date.parse(local.paidUntil ?? local.currentPeriodEnd!) / 1000, id: local.stripeSubscriptionId };
    },
  };
}
const entregarTodos = async (t: { entregar: (aviso: Record<string, unknown>) => Promise<void> }, avisos: Array<Record<string, unknown>>) => { for (const aviso of avisos) await t.entregar(aviso); };

describe('mensal contratado durante a contestação', () => {
  it('o acesso é só o do mensal, cada mês dele adia o fim do longo por um mês, e só uma assinatura cobra', async () => {
    const t = await abrir('enterprise_yearly');
    await t.entregar(t.contestar());
    const contestou = seg();
    expect(await t.ver()).toMatchObject({ acesso: false });
    expect(await t.estado()).toMatchObject({ reason: 'BILLING_PLAN_CHANGE_DISPUTE_OPEN', subscribe: 'monthly', notices: [expect.stringMatching(/contestação no banco.*plano mensal/u)] });
    const { M, avisos } = await t.contratar('starter_monthly');
    await entregarTodos(t, avisos);
    for (let mes = 0; mes < 3; mes += 1) {
      expect(await t.ver()).toMatchObject({ plano: 'starter_monthly', acesso: true, id: M.id, fim: M.items.data[0]!.current_period_end });
      expect(stripe.cobrando()).toEqual(['price_starter_monthly']);
      await entregarTodos(t, t.virar(M));
    }
    // Ganha logo depois da virada: três meses usados inteiros, e o quarto quase todo por usar.
    const [virada, fimDoMes] = [M.items.data[0]!.current_period_start, M.items.data[0]!.current_period_end];
    const cobradas = stripe.pagas().length;
    await t.entregar(t.decidir(true));
    // O longo ficou parado desde a contestação.
    const usados = seg() - contestou;
    const sobra = (fimDoMes - seg()) * (cents('starter_monthly') / (fimDoMes - virada)) / (cents('enterprise_yearly') / (365 * UM_DIA));
    const visto = await t.ver();
    expect(visto).toMatchObject({ plano: 'enterprise_yearly', acesso: true, id: 'sub_seg_1' });
    expect(Math.abs(visto.fim - (t.fimDoLongo + usados + sobra))).toBeLessThan(120);
    expect([stripe.cobrando(), M.cancel_at_period_end, stripe.pagas().length]).toEqual([['price_enterprise_yearly'], true, cobradas]);
    expect(await t.estado()).toMatchObject({
      notices: [expect.stringMatching(/^A contestação terminou/u)],
      renewal: { planCode: 'enterprise', interval: 'yearly', at: new Date(visto.fim * 1000).toISOString(), amountCents: cents('enterprise_yearly') },
    });
    // O mensal acaba sem cobrar de novo, e nada muda no longo.
    await entregarTodos(t, t.virar(M));
    expect([M.status, stripe.pagas().length, await t.ver()]).toEqual(['canceled', cobradas, visto]);
    // Nenhuma troca foi devolvida: trocar de plano continua livre.
    expect(await t.estado()).toMatchObject({ changeable: true, reason: null });
    await expect(t.billing.planChanges.preview({ ...t.escopo, planCode: 'starter', interval: 'yearly' })).resolves.toMatchObject({ timing: 'next_period', amountNowCents: 0 });
  });

  it('mensal de plano maior: vale até o fim do que foi pago, e só então o longo volta', async () => {
    const t = await abrir('starter_yearly');
    await t.entregar(t.contestar());
    const contestou = seg();
    const { M, avisos } = await t.contratar('enterprise_monthly');
    await entregarTodos(t, avisos);
    vi.setSystemTime(Date.now() + 10 * DIA);
    await t.entregar(t.decidir(true));
    const fimDoMes = M.items.data[0]!.current_period_end;
    expect(await t.ver()).toMatchObject({ plano: 'enterprise_monthly', acesso: true });
    expect(M.cancel_at_period_end).toBe(true);
    vi.setSystemTime(fimDoMes * 1000 + 3_600_000);
    await t.conferir();
    const visto = await t.ver();
    expect(visto).toMatchObject({ plano: 'starter_yearly', acesso: true, id: 'sub_seg_1' });
    // O longo esperou desde a contestação até o fim do mês.
    expect(Math.abs(visto.fim - (t.fimDoLongo + fimDoMes - contestou))).toBeLessThan(120);
    expect(stripe.cobrando()).toEqual(['price_starter_yearly']);
  });

  it('a troca que estava marcada no longo sai com a parada da renovação e volta quando ele volta', async () => {
    const t = await abrir('professional_yearly');
    await t.billing.planChanges.change({ ...t.escopo, planCode: 'starter', interval: 'yearly', amountNowCents: 0 });
    const marcadas = () => [...stripe.agendas.values()].filter(({ status }) => status === 'active').map(({ phases }) => phases.at(-1)!.items[0]!.price);
    expect(marcadas()).toEqual(['price_starter_yearly']);
    await t.entregar(t.contestar());
    const { avisos } = await t.contratar('professional_monthly');
    await entregarTodos(t, avisos);
    expect([marcadas(), t.L.cancel_at_period_end]).toEqual([[], true]);
    await t.entregar(t.decidir(true));
    expect([marcadas(), t.L.cancel_at_period_end]).toEqual([['price_starter_yearly'], false]);
  });
  it('perdida: o longo acaba e não cobra mais; o mensal segue como a assinatura', async () => {
    const t = await abrir('professional_yearly');
    await t.entregar(t.contestar());
    const { M, avisos } = await t.contratar('professional_monthly');
    await entregarTodos(t, avisos);
    await t.entregar(t.decidir(false));
    expect([t.L.cancel_at_period_end, stripe.cobrando()]).toEqual([true, ['price_professional_monthly']]);
    await entregarTodos(t, t.virar(M));
    expect(await t.ver()).toMatchObject({ plano: 'professional_monthly', acesso: true, id: M.id, fim: M.items.data[0]!.current_period_end });
    expect(await t.estado()).toMatchObject({ changeable: true, subscribe: null, notices: [] });
  });

  it('a Stripe não para a renovação do mensal: o longo já voltou, a tela diz que está em andamento, e a conferência diária termina', async () => {
    const t = await abrir('professional_yearly');
    await t.entregar(t.contestar());
    const { M, avisos } = await t.contratar('professional_monthly');
    await entregarTodos(t, avisos);
    const { update } = stripe.client.subscriptions;
    stripe.client.subscriptions.update = async (id, change, options) => {
      if (id === M.id && change.cancel_at_period_end) throw Object.assign(new Error('fora do ar'), { type: 'StripeConnectionError' });
      return update(id, change, options);
    };
    await expect(t.umaVez(t.decidir(true))).rejects.toMatchObject({ statusCode: 503 });
    expect(await t.ver()).toMatchObject({ plano: 'professional_yearly', acesso: true });
    expect((await t.estado()).notices).toContainEqual(expect.stringMatching(/parando a renovação.*em andamento/u));
    stripe.client.subscriptions.update = update;
    await t.conferir();
    expect(stripe.cobrando()).toEqual(['price_professional_yearly']);
    expect((await t.estado()).notices).toEqual([expect.stringContaining('A contestação terminou')]);
  });

  it('avisos do mensal repetidos ou atrasados não religam a renovação dele; religada no portal, para de novo', async () => {
    const t = await abrir('professional_yearly');
    await t.entregar(t.contestar());
    const { M, avisos } = await t.contratar('professional_monthly');
    await entregarTodos(t, avisos);
    // O mensal também foi contestado e ganho: a retomada olha quem cobra agora.
    await t.entregar(stripe.contestar(M.latest_invoice!, 'charge.dispute.created', 'needs_response'));
    await t.entregar(t.decidir(true));
    await t.entregar(stripe.contestar(M.latest_invoice!, 'charge.dispute.closed', 'won'));
    expect(stripe.cobrando()).toEqual(['price_professional_yearly']);
    await entregarTodos(t, avisos.map((aviso) => ({ ...aviso, id: `${String(aviso.id)}_2` })));
    expect(stripe.cobrando()).toEqual(['price_professional_yearly']);
    Object.assign(M, { cancel_at_period_end: false, cancel_at: null, canceled_at: null });
    vi.setSystemTime(Date.now() + 60_000);
    await t.entregar(stripe.evento('customer.subscription.updated', M));
    expect(stripe.cobrando()).toEqual(['price_professional_yearly']);
  });

  it('com tempo pago valendo, outra assinatura é recusada, também o mensal', async () => {
    const t = await abrir('starter_yearly');
    const cotacao = await t.billing.planChanges.preview({ ...t.escopo, planCode: 'enterprise', interval: 'yearly' });
    await t.billing.planChanges.change({ ...t.escopo, planCode: 'enterprise', interval: 'yearly', amountNowCents: cotacao.amountNowCents, prorationDate: cotacao.prorationDate! });
    const trocou = seg();
    await t.entregar(t.paga(t.L.latest_invoice!));
    await t.entregar(t.contestar());
    // O que sobrou pago compra a parte dele no plano novo, contado da troca.
    const visto = await t.ver();
    expect(visto).toMatchObject({ plano: 'enterprise_yearly', acesso: true });
    expect(Math.abs(visto.fim - (trocou + cotacao.amountNowCents / (cents('enterprise_yearly') / (365 * UM_DIA))))).toBeLessThan(3_600);
    await expect(t.contratar('starter_monthly')).rejects.toMatchObject({ code: 'BILLING_SUBSCRIPTION_ALREADY_LIVE' });
    // Acabou a parte paga, com a contestação ainda aberta: o acesso para, e o mensal pode ser contratado.
    vi.setSystemTime(visto.fim * 1000 + 60_000);
    expect((await t.ver()).acesso).toBe(false);
    expect(await t.estado()).toMatchObject({ subscribe: 'monthly' });
    await expect(t.contratar('starter_monthly')).resolves.toBeDefined();
  });

  it('cobrança do meio devolvida depois de ganha: só o tempo dela sai, e o acesso continua', async () => {
    const t = await abrir('professional_yearly');
    await t.entregar(t.contestar());
    const contestou = seg();
    const { M, avisos } = await t.contratar('professional_monthly');
    const contratou = M.items.data[0]!.current_period_start;
    await entregarTodos(t, avisos);
    vi.setSystemTime(Date.now() + 10 * DIA);
    await t.entregar(t.decidir(true));
    await t.entregar(stripe.devolver(M.latest_invoice!));
    // Nos dez dias do mensal a pessoa teve acesso: eles não voltam. Só o tempo entre a contestação e a contratação.
    expect(await t.ver()).toMatchObject({ plano: 'professional_yearly', acesso: true, fim: t.fimDoLongo + contratou - (contestou - 1) });
  });

  it('as duas já terminaram na Stripe: o tempo ganho continua valendo, e a devolução de um mensal tira só o mês dele', async () => {
    const t = await abrir('professional_sixMonth');
    await t.entregar(t.contestar());
    const contestou = seg();
    const { M, avisos } = await t.contratar('professional_monthly');
    await entregarTodos(t, avisos);
    const faturas = [M.latest_invoice!];
    while (M.items.data[0]!.current_period_end < t.fimDoLongo) { await entregarTodos(t, t.virar(M)); faturas.push(M.latest_invoice!); }
    vi.setSystemTime(t.fimDoLongo * 1000 + 60_000);
    await entregarTodos(t, t.virar(t.L));
    // A pessoa também para o mensal, e ele termina no fim do mês pago.
    Object.assign(M, { cancel_at_period_end: true });
    await t.entregar(stripe.evento('customer.subscription.updated', M));
    await entregarTodos(t, t.virar(M));
    expect([t.L.status, M.status, (await t.ver()).acesso]).toEqual(['canceled', 'canceled', false]);
    // Vinte dias sem plano nenhum, por causa da contestação: voltam para o fim do longo.
    vi.setSystemTime(Date.now() + 20 * DIA);
    await t.entregar(t.decidir(true));
    const ganho = await t.ver();
    // O longo parou na contestação e só volta agora: faltava dele tudo o que ia dali até o fim.
    expect(ganho).toMatchObject({ plano: 'professional_sixMonth', acesso: true });
    expect(Math.abs(ganho.fim - (seg() + t.fimDoLongo - contestou))).toBeLessThan(120);
    expect((await t.estado()).notices).toEqual([expect.stringMatching(new RegExp(`vale até ${dia(ganho.fim)}\\. Os 20 dias em que você ficou sem plano voltaram`, 'u'))]);
    await t.conferir();
    expect(await t.ver()).toEqual(ganho);
    expect(stripe.cobrando()).toEqual([]);
    await t.entregar(stripe.devolver(faturas[1]!));
    const depois = await t.ver();
    expect(depois).toMatchObject({ plano: 'professional_sixMonth', acesso: true });
    expect(ganho.fim - depois.fim).toBeGreaterThan(27 * UM_DIA);
    expect(ganho.fim - depois.fim).toBeLessThan(32 * UM_DIA);
  });
});

describe('cancelar vale para a empresa', () => {
  type Aberta = Awaited<ReturnType<typeof abrir>>;
  /** O longo contestado e o mensal contratado no meio. */
  const comMensal = async (longo: Escolha) => {
    const t = await abrir(longo);
    await t.entregar(t.contestar());
    const { M, avisos } = await t.contratar('professional_monthly');
    await entregarTodos(t, avisos);
    vi.setSystemTime(Date.now() + 5 * DIA);
    const mensal = (await t.repository.getSubscriptionByStripeId(M.id))!;
    return { ...t, M, cancelar: (cancelAtPeriodEnd = true) => t.insistir(() => t.billing.subscriptions.cancelSubscription({ ...t.escopo, subscriptionId: mensal.id, cancelAtPeriodEnd })) };
  };
  const noPortal = async (t: Aberta, S: Aberta['L'], termina: boolean) => {
    Object.assign(S, termina ? { cancel_at_period_end: true, canceled_at: seg(), cancel_at: S.items.data[0]!.current_period_end } : { cancel_at_period_end: false, canceled_at: null, cancel_at: null });
    await t.entregar(stripe.evento('customer.subscription.updated', S));
  };
  /** Todo período de toda assinatura viva acaba, duas vezes. */
  const passarOTempo = async (t: Aberta) => {
    for (let vez = 0; vez < 2; vez += 1) {
      for (const S of [...stripe.assinaturas.values()].filter(({ status }) => status !== 'canceled').sort((a, b) => a.items.data[0]!.current_period_end - b.items.data[0]!.current_period_end)) {
        if (S.items.data[0]!.current_period_end > seg()) await entregarTodos(t, t.virar(S));
        await t.conferir();
      }
    }
  };

  it.each(['starter_yearly', 'professional_sixMonth', 'enterprise_yearly'] as const)('%s volta sem renovar para quem cancelou o mensal: vale até o fim do que foi pago, a tela diz, e nada mais é cobrado', async (longo) => {
    for (const como of ['aqui', 'no portal', 'na hora', 'mensal já terminado'] as const) {
      const t = await comMensal(longo);
      if (como === 'no portal') await noPortal(t, t.M, true); else await t.cancelar(como !== 'na hora');
      if (como === 'mensal já terminado') await entregarTodos(t, t.virar(t.M));
      const cobradas = stripe.pagas().length;
      await t.entregar(t.decidir(true));
      await t.conferir();
      expect(stripe.cobrando(), como).toEqual([]);
      vi.setSystemTime(Math.max(Date.now(), t.M.status === 'canceled' ? 0 : t.M.items.data[0]!.current_period_end * 1000 + 60_000));
      await t.conferir();
      const visto = await t.ver();
      expect(visto, como).toMatchObject({ plano: longo, acesso: true, id: 'sub_seg_1' });
      expect(visto.fim, como).toBeGreaterThan(t.fimDoLongo);
      expect(await t.estado(), como).toMatchObject({ endsAt: new Date(visto.fim * 1000).toISOString(), notices: expect.arrayContaining([expect.stringMatching(new RegExp(`${dia(visto.fim)}.*nada mais será cobrado`, 'u'))]) });
      await passarOTempo(t);
      expect([stripe.pagas().length, t.L.status, (await t.ver()).acesso], como).toEqual([cobradas, 'canceled', false]);
    }
  });

  it('cancelou com o longo já de volta, e o mensal ainda no mês pago: nenhum dos dois renova', async () => {
    const t = await comMensal('professional_yearly');
    await t.entregar(t.decidir(true));
    expect(stripe.cobrando()).toEqual(['price_professional_yearly']);
    await t.cancelar();
    expect(stripe.cobrando()).toEqual([]);
    // Repetir o pedido não muda nada.
    await t.cancelar();
    await t.conferir();
    expect(stripe.cobrando()).toEqual([]);
  });

  it('a Stripe não confirma a parada da outra: o pedido responde que falta, e repetir termina', async () => {
    const t = await comMensal('professional_yearly');
    await t.entregar(t.decidir(true));
    const { update } = stripe.client.subscriptions;
    stripe.client.subscriptions.update = async (id, change, options) => {
      if (id === 'sub_seg_1') throw Object.assign(new Error('fora do ar'), { type: 'StripeConnectionError' });
      return update(id, change, options);
    };
    const mensal = (await t.repository.getSubscriptionByStripeId(t.M.id))!;
    await expect(t.billing.subscriptions.cancelSubscription({ ...t.escopo, subscriptionId: mensal.id, cancelAtPeriodEnd: true })).rejects.toMatchObject({ code: 'BILLING_CANCEL_NOT_CONFIRMED', statusCode: 503 });
    stripe.client.subscriptions.update = update;
    await t.cancelar();
    expect(stripe.cobrando()).toEqual([]);
  });

  it.each(['com a contestação em aberto', 'com o longo renovando de novo'] as const)('o mensal já tinha terminado por devolução quando a pessoa cancelou (%s): o pedido vale para o longo', async (quando) => {
    const t = await comMensal('professional_yearly');
    await t.entregar(stripe.devolver(t.M.latest_invoice!));
    await entregarTodos(t, t.virar(t.M));
    await t.conferir();
    expect(t.M.status).toBe('canceled');
    if (quando === 'com o longo renovando de novo') { await t.entregar(t.decidir(true)); expect(stripe.cobrando()).toEqual(['price_professional_yearly']); }
    await t.cancelar();
    if (quando === 'com a contestação em aberto') await t.entregar(t.decidir(true));
    const cobradas = stripe.pagas().length;
    await t.conferir();
    expect([stripe.cobrando(), (await t.ver()).plano]).toEqual([[], 'professional_yearly']);
    expect((await t.estado()).notices.join(' ')).toMatch(/nada mais será cobrado/u);
    await passarOTempo(t);
    expect(stripe.pagas()).toHaveLength(cobradas);
  });

  it('pedir de novo volta a renovar: contratou outro mensal, ou retomou no portal', async () => {
    const contratou = await comMensal('professional_yearly');
    await contratou.cancelar();
    await entregarTodos(contratou, contratou.virar(contratou.M));
    const { avisos } = await contratou.contratar('starter_monthly');
    await entregarTodos(contratou, avisos);
    await contratou.entregar(contratou.decidir(true));
    expect(stripe.cobrando()).toEqual(['price_professional_yearly']);

    const retomou = await comMensal('professional_yearly');
    await retomou.cancelar();
    await noPortal(retomou, retomou.M, false);
    await retomou.entregar(retomou.decidir(true));
    expect(stripe.cobrando()).toEqual(['price_professional_yearly']);

    const retomouOLongo = await comMensal('professional_yearly');
    await retomouOLongo.cancelar();
    await retomouOLongo.entregar(retomouOLongo.decidir(true));
    expect(stripe.cobrando()).toEqual([]);
    await noPortal(retomouOLongo, retomouOLongo.L, false);
    await retomouOLongo.conferir();
    expect(stripe.cobrando()).toEqual(['price_professional_yearly']);
  });

  it('a parada feita pelo servidor não é cancelamento: perdida uma e ganha a outra, quem cobra volta a cobrar', async () => {
    const t = await comMensal('professional_yearly');
    expect(t.L.cancel_at_period_end).toBe(true);
    await t.entregar(t.decidir(true));
    expect(stripe.cobrando()).toEqual(['price_professional_yearly']);
  });
});

describe('dias sem plano nenhum durante a contestação', () => {
  it('ganha: voltam para o fim, a tela diz quantos, e a renovação traz a data e o valor', async () => {
    const t = await abrir('starter_yearly');
    await t.entregar(t.contestar());
    const contestou = seg();
    vi.setSystemTime(Date.now() + 75 * DIA);
    await t.entregar(t.decidir(true));
    const visto = await t.ver();
    expect(visto).toMatchObject({ plano: 'starter_yearly', acesso: true, fim: t.fimDoLongo + seg() - contestou });
    expect((await t.estado()).notices).toEqual([
      `A contestação terminou e o pagamento foi confirmado: o que ele pagou voltou a valer. Os 75 dias em que você ficou sem plano voltaram para o fim dele.`,
    ]);
    const renovacao = { planCode: 'starter', interval: 'yearly', at: new Date(visto.fim! * 1000).toISOString(), amountCents: 125_880 };
    expect((await t.estado()).renewal).toMatchObject(renovacao);
    // Outro aviso da mesma contestação, depois de encerrada, não acrescenta dia nenhum.
    vi.setSystemTime(Date.now() + 9 * DIA);
    await t.entregar(stripe.contestar(t.primeira, 'charge.dispute.updated', 'won'));
    await t.conferir();
    expect(await t.ver()).toEqual(visto);
    // O aviso da contestação sai depois de 30 dias; a renovação, com data e valor, fica até o dia dela.
    vi.setSystemTime(visto.fim! * 1000 - DIA);
    expect(await t.estado()).toMatchObject({ notices: [], renewal: renovacao });
  });

  it('com troca marcada, a renovação traz o preço do plano que vai entrar', async () => {
    const t = await abrir('professional_yearly');
    await t.billing.planChanges.change({ ...t.escopo, planCode: 'starter', interval: 'yearly', amountNowCents: 0 });
    await t.entregar(t.contestar());
    vi.setSystemTime(Date.now() + DIA);
    await t.entregar(t.decidir(true));
    expect((await t.estado()).notices).toEqual([expect.stringMatching(/ O dia em que você ficou sem plano voltou para o fim dele\.$/u)]);
    expect((await t.estado()).renewal).toMatchObject({ planCode: 'starter', interval: 'yearly', amountCents: 125_880 });
  });

  it('perdida: nada volta', async () => {
    const t = await abrir('starter_yearly');
    await t.entregar(t.contestar());
    vi.setSystemTime(Date.now() + 75 * DIA);
    await t.entregar(t.decidir(false));
    expect((await t.ver()).acesso).toBe(false);
    expect(stripe.cobrando()).toEqual([]);
  });

  it('conta da retirada do dinheiro, e não do aviso prévio do banco, que não tira o acesso', async () => {
    const t = await abrir('starter_yearly');
    await t.entregar(stripe.contestar(t.primeira, 'charge.dispute.created', 'warning_needs_response'));
    vi.setSystemTime(Date.now() + 20 * DIA);
    const retirada = seg();
    const com = (aviso: Record<string, unknown>) => { Object.assign((aviso.data as { object: object }).object, { balance_transactions: [{ amount: -125_860, created: retirada }] }); return aviso; };
    await t.entregar(com(stripe.contestar(t.primeira, 'charge.dispute.updated', 'needs_response')));
    vi.setSystemTime(Date.now() + 10 * DIA);
    await t.entregar(com(t.decidir(true)));
    expect((await t.ver()).fim).toBe(t.fimDoLongo + seg() - 1 - retirada);
  });

  it('mensalidade do meio devolvida, com a diferença de uma subida valendo: só corre o tempo que ela paga', async () => {
    const t = await abrir('starter_yearly');
    await t.entregar(t.contestar());
    const contestou = seg();
    const { M, avisos } = await t.contratar('professional_monthly');
    await entregarTodos(t, avisos);
    const mensalidade = M.latest_invoice!;
    const { amountNowCents, prorationDate } = await t.billing.planChanges.preview({ ...t.escopo, planCode: 'business', interval: 'monthly' });
    await t.billing.planChanges.change({ ...t.escopo, planCode: 'business', interval: 'monthly', amountNowCents, prorationDate: prorationDate! });
    await t.entregar(t.paga(M.latest_invoice!));
    await t.entregar(stripe.devolver(mensalidade));
    vi.setSystemTime(Date.now() + 28 * DIA);
    await t.entregar(t.decidir(true));
    // O longo ficou parado do começo ao fim: na parte paga havia o outro plano, e no resto, nenhum.
    expect(await t.ver()).toMatchObject({ plano: 'starter_yearly', acesso: true });
    expect(Math.abs((await t.ver()).fim - (t.fimDoLongo + seg() - contestou))).toBeLessThan(120);
  });
});

it('diferença contestada que volta a valer depois da compra do anual: o dinheiro dela vira tempo no anual, o ciclo mais longo', async () => {
  const t = await abrir('starter_sixMonth');
  const trocar = async (planCode: Plano, interval: Ciclo) => {
    const { amountNowCents, prorationDate } = await t.billing.planChanges.preview({ ...t.escopo, planCode, interval });
    await t.billing.planChanges.change({ ...t.escopo, planCode, interval, amountNowCents, prorationDate: prorationDate! });
    const fatura = t.L.latest_invoice!;
    await t.entregar(t.paga(fatura));
    return fatura;
  };
  const diferenca = await trocar('business', 'sixMonth');
  await t.entregar(stripe.contestar(diferenca, 'charge.dispute.created', 'needs_response'));
  await t.entregar(stripe.contestar(diferenca, 'charge.dispute.closed', 'lost'));
  await trocar('business', 'yearly');
  const antes = await t.ver();
  await t.entregar(stripe.contestar(diferenca, 'charge.dispute.closed', 'won'));
  const depois = await t.ver();
  expect([antes.plano, depois.plano, depois.acesso]).toEqual(['business_yearly', 'business_yearly', true]);
  // O valor pago na diferença, no preço por dia do anual.
  const voltou = stripe.faturas.get(diferenca)!.amount_paid / (cents('business_yearly') / (365 * UM_DIA));
  expect(Math.abs(depois.fim - antes.fim - voltou)).toBeLessThan(UM_DIA);
});
describe('aviso prévio do banco, que não tira o dinheiro', () => {
  it('encerrado sem contestação: o acesso segue e o fim do plano é o mesmo', async () => {
    const t = await abrir('professional_yearly');
    const antes = await t.ver();
    await t.entregar(stripe.contestar(t.primeira, 'charge.dispute.created', 'warning_needs_response'));
    expect(await t.ver()).toEqual(antes);
    vi.setSystemTime(Date.now() + 20 * DIA);
    await t.entregar(stripe.contestar(t.primeira, 'charge.dispute.closed', 'warning_closed'));
    expect(await t.ver()).toEqual(antes);
  });
  it('vira contestação dias depois: só voltam os dias desde que o dinheiro saiu', async () => {
    const t = await abrir('professional_yearly');
    await t.entregar(stripe.contestar(t.primeira, 'charge.dispute.created', 'warning_needs_response'));
    vi.setSystemTime(Date.now() + 20 * DIA);
    const saiu = seg();
    const comSaldo = (aviso: Record<string, unknown>) => {
      const { object } = aviso.data as { object: Record<string, unknown> };
      return { ...aviso, data: { object: { ...object, balance_transactions: [{ amount: -cents('professional_yearly'), created: saiu }] } } };
    };
    await t.entregar(comSaldo(stripe.contestar(t.primeira, 'charge.dispute.updated', 'needs_response')));
    expect((await t.ver()).acesso).toBe(false);
    vi.setSystemTime(Date.now() + 10 * DIA);
    await t.entregar(comSaldo(t.decidir(true)));
    const depois = await t.ver();
    expect(depois.acesso).toBe(true);
    expect(Math.abs(depois.fim - (t.fimDoLongo + 10 * UM_DIA))).toBeLessThan(120);
  });
});
it('contestação achada já ganha pela conferência: o aviso de verdade vale quando chega, o de uma perda anterior não passa na frente, e outro aviso da vitória não a adia', () => {
  const fato = (dia: string, blocks = false): PaymentMovement => ({
    stripeSubscriptionId: 'sub_1', kind: 'dispute', reference: 'dp_1', invoiceId: 'in_1', blocks, settled: true, amountCents: 1, chargeAmountCents: 1,
    openedAt: '2026-12-01T10:00:00.000Z', occurredAt: `2026-12-${dia}T10:00:00.000Z`, stripeEventId: `evt_${dia}`,
  });
  const [achada, perdida, ganha, depois] = [fato('01'), fato('10', true), fato('20'), fato('28')];
  for (const ordem of [[achada, ganha, perdida, depois], [achada, depois, perdida, ganha], [achada, depois, ganha, perdida], [achada, perdida, ganha, depois], [ganha, achada, perdida], [perdida, depois, ganha]]) {
    expect(ordem.reduce<PaymentMovement | undefined>((guardado, aviso) => (movementReplaces(guardado, aviso) ? aviso : guardado), undefined)).toEqual(ganha);
  }
});

it('troca que custa menos do que já estava pago: nada a pagar agora, e a cotação diz o crédito que sobra para as próximas cobranças', async () => {
  const t = await abrir('enterprise_yearly');
  await t.entregar(t.contestar());
  vi.setSystemTime(Date.now() + 20 * DIA);
  await t.entregar(t.decidir(true));
  const L = t.L;
  const provedor = new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: t.repository }).planChange();
  const lida = await provedor.state(L.id);
  const pago = { cents: 385_278, until: new Date(L.items.data[0]!.current_period_end * 1000).toISOString() };
  expect(lida.paidTerm).toBe(true);
  const cotacao = await provedor.quote(lida, 'price_professional_yearly', seg(), pago);
  expect(cotacao).toMatchObject({ amountNowCents: 0, creditLeftCents: pago.cents - cents('professional_yearly') });
  await provedor.changePrice(lida, 'price_professional_yearly', seg(), pago);
  expect(stripe.saldo).toBe(cotacao.creditLeftCents);
  // A próxima cobrança sai desse saldo.
  stripe.virarPeriodo(L.id);
  expect([stripe.pagas().at(-1)!.cents, stripe.saldo]).toEqual([cents('professional_yearly') - cotacao.creditLeftCents, 0]);
});

describe('troca feita com um pagamento em contestação', () => {
  it('o pagamento volta a valer: o que a troca não tinha abatido continua sendo tempo', async () => {
    const t = await abrir('starter_monthly');
    const subir = async (planCode: Plano) => {
      const { amountNowCents, prorationDate } = await t.billing.planChanges.preview({ ...t.escopo, planCode, interval: 'monthly' });
      await t.billing.planChanges.change({ ...t.escopo, planCode, interval: 'monthly', amountNowCents, prorationDate: prorationDate! });
      await t.entregar(t.paga(t.L.latest_invoice!));
    };
    const taxa = (escolha: Escolha) => cents(escolha) / (30 * UM_DIA);
    const mesInteiro = t.fimDoLongo - (seg() - 5 * UM_DIA);
    await subir('professional');
    await t.entregar(t.contestar());
    // Só a diferença vale agora, e só ela vira crédito na subida seguinte.
    await subir('enterprise');
    const antes = await t.ver();
    await t.entregar(t.decidir(true));
    const depois = await t.ver();
    expect(depois).toMatchObject({ plano: 'enterprise_monthly', acesso: true });
    // O que faltava da mensalidade contestada é tempo no plano que ela já tinha ajudado a pagar, depois do mês novo.
    const faltava = cents('starter_monthly') * (1 - (5 * UM_DIA) / mesInteiro);
    expect(Math.abs((depois.fim - antes.fim) - faltava / taxa('professional_monthly'))).toBeLessThan(UM_DIA);
  });
});
it('a troca abateu menos do que ainda valia: a sobra continua sendo tempo, depois do plano novo', () => {
  const dia = (numero: number) => new Date(AGORA + numero * DIA).toISOString();
  const mensalidade = { id: 'in_1', priceId: 'price_professional_monthly', start: dia(0), end: dia(30), createdAt: dia(0), priceCents: 30_000, valueCents: 30_000 };
  // No décimo dia ainda valiam 200,00, e a troca abateu 100,00.
  const troca = { id: 'in_2', priceId: 'price_enterprise_monthly', start: dia(10), end: dia(40), createdAt: dia(10), previousEnd: dia(30), priceCents: 60_000, valueCents: 50_000, creditCents: 10_000 };
  const nivelDe = (priceId: string) => ({ level: priceId.includes('enterprise') ? 3 : 1, months: 1 });
  const pago = planEntitlement([mensalidade, troca], [], new Date(dia(10)), nivelDe);
  expect(pago).toMatchObject({ priceId: 'price_enterprise_monthly', until: dia(50), stretches: [{ until: dia(40), cents: 60_000 }, { priceId: 'price_professional_monthly', cents: 10_000 }] });
});
describe('pagamentos que não são desta conta', () => {
  it('assinatura encerrada na hora a pedido de quem paga: o que faltava foi dispensado e não volta', async () => {
    const t = await abrir('professional_yearly');
    await t.entregar(t.contestar());
    await t.entregar(t.decidir(true));
    expect((await t.ver()).acesso).toBe(true);
    await t.billing.subscriptions.cancelSubscription({ ...t.escopo, subscriptionId: t.subscription.id, cancelAtPeriodEnd: false });
    await t.conferir();
    expect((await t.ver()).acesso).toBe(false);
    expect((await t.repository.getActiveSubscription(t.escopo))!.paidUntil).toBeUndefined();
    // Nem soma na assinatura contratada depois.
    const { M, avisos } = await t.contratar('starter_monthly');
    await entregarTodos(t, avisos);
    expect(await t.ver()).toMatchObject({ plano: 'starter_monthly', acesso: true, fim: M.items.data[0]!.current_period_end });
  });

  it('conferência de devoluções: a de outra assinatura do mesmo cliente na Stripe não entra', async () => {
    const t = await abrir('professional_monthly');
    const outra = stripe.criar({ id: 'sub_de_outro_produto', price: 'price_professional_monthly', inicio: seg() });
    stripe.devolver(outra.latest_invoice!);
    await t.conferir();
    expect(await t.ver()).toMatchObject({ plano: 'professional_monthly', acesso: true });
    expect(await t.repository.listPaymentMovements('sub_de_outro_produto')).toEqual([]);
  });
});

it('sequências sorteadas: tempo dado vezes preço por dia é o que foi pago e vale, com um dia de folga', async () => {
  // SORTEIO=<número> roda outras sequências.
  let semente = Number(process.env.SORTEIO ?? 20_261_227);
  const sortear = (ate: number) => { semente = (Math.imul(semente, 1_103_515_245) + 12_345) >>> 0; return (semente >>> 8) % ate; };
  const vistos = { ganha: 0, perdida: 0, aberta: 0 };
  let canceladas = 0;
  for (let rodada = 0; rodada < 300; rodada += 1) {
    const longo = `${PLAN_CODES[sortear(4)]!}_${sortear(3) ? 'yearly' : 'sixMonth'}` as Escolha;
    const mensal = `${PLAN_CODES[sortear(4)]!}_monthly` as Escolha;
    const fimDaContestacao = (['ganha', 'ganha', 'perdida', 'aberta'] as const)[sortear(4)]!;
    const nome = `rodada ${rodada}: ${longo}, mensal ${mensal}, ${fimDaContestacao}`;
    const t = await abrir(longo);
    let perdeu = false;
    let guardados: Array<Record<string, unknown>> = [];
    /** Entregue agora, duas vezes, fora de ordem com os próximos, ou perdido (a conferência acha). */
    const avisar = async (avisos: Array<Record<string, unknown>>, podePerder = false) => {
      if (sortear(6) === 0) stripe.falhaNa = { chamada: stripe.chamadas.length + 1 + sortear(12), quando: sortear(2) ? 'antes' : 'depois' };
      if (podePerder && sortear(4) === 0) { perdeu = true; return; }
      guardados.push(...avisos, ...(sortear(4) === 0 ? avisos.map((aviso) => ({ ...aviso, id: `${String(aviso.id)}_2` })) : []));
      if (sortear(4) === 0) return;
      const fila = guardados.map((aviso) => ({ aviso, ordem: sortear(1_000) })).sort((a, b) => a.ordem - b.ordem);
      guardados = [];
      for (const { aviso } of fila) await t.entregar(aviso);
    };
    vi.setSystemTime(Date.now() + sortear(40) * DIA);
    const contestou = seg() + 1;
    await t.entregar(t.contestar());
    vi.setSystemTime(Date.now() + sortear(20) * DIA);
    const { M, avisos } = await t.contratar(mensal);
    await t.entregar(avisos[0]!);
    await avisar(avisos.slice(1));
    const meses = sortear(4);
    for (let mes = 0; mes < meses; mes += 1) await avisar(t.virar(M));
    vi.setSystemTime(Math.min(Date.now() + sortear(28) * DIA, M.items.data[0]!.current_period_end * 1000 - 2 * DIA));
    // Numa de cada três, a pessoa cancela o mensal antes ou depois de a contestação terminar, aqui ou no portal.
    const cancelou = sortear(3) === 0;
    const mandarTerminar = async () => {
      if (sortear(2)) { await t.insistir(async () => t.billing.subscriptions.cancelSubscription({ ...t.escopo, subscriptionId: (await t.repository.getSubscriptionByStripeId(M.id))!.id, cancelAtPeriodEnd: true })); return; }
      Object.assign(M, { cancel_at_period_end: true, canceled_at: seg(), cancel_at: M.items.data[0]!.current_period_end });
      await avisar([stripe.evento('customer.subscription.updated', M)]);
    };
    const antes = Boolean(sortear(2));
    if (cancelou && antes) await mandarTerminar();
    const decidiu = seg();
    if (fimDaContestacao !== 'aberta') await avisar([t.decidir(fimDaContestacao === 'ganha')], true);
    for (const aviso of guardados) await t.entregar(aviso);
    guardados = [];
    vi.setSystemTime(Date.now() + 61_000);
    if (perdeu || sortear(2)) await t.conferir();
    vistos[fimDaContestacao] += 1;

    // Depois da vitória o mensal já para sozinho: o pedido que a pessoa ainda pode fazer é na assinatura em uso.
    if (cancelou && !antes) {
      const emUso = (await t.repository.getActiveSubscription(t.escopo))!;
      await t.insistir(() => t.billing.subscriptions.cancelSubscription({ ...t.escopo, subscriptionId: emUso.id, cancelAtPeriodEnd: true }));
    }
    if (cancelou) {
      canceladas += 1;
      const cobradas = stripe.pagas().length;
      expect(stripe.cobrando(), `${nome}: cancelou`).toEqual([]);
      const pago = await t.ver();
      await t.conferir();
      expect(await t.ver(), nome).toEqual(pago);
      for (const S of [M, t.L]) { while (S.status !== 'canceled') { await entregarTodos(t, t.virar(S)); await t.conferir(); } }
      expect(stripe.pagas().length, `${nome}: cobrou depois de cancelar`).toBe(cobradas);
      continue;
    }
    const visto = await t.ver();
    const { current_period_start: inicioDoMes, current_period_end: fimDoMes } = M.items.data[0]!;
    const taxaDoMensal = cents(mensal) / (fimDoMes - inicioDoMes);
    const taxaDoLongo = cents(longo) / (t.fimDoLongo - (Math.floor(AGORA / 1000) - 5 * UM_DIA));
    expect(stripe.cobrando(), nome).toHaveLength(1);
    if (fimDaContestacao !== 'ganha') {
      expect(visto, nome).toMatchObject({ plano: mensal, acesso: true, id: M.id, fim: fimDoMes });
      expect(M.cancel_at_period_end, nome).toBe(false);
      continue;
    }
    const maior = nivel(mensal) > nivel(longo);
    expect(visto, nome).toMatchObject({ plano: maior ? mensal : longo, acesso: true, id: 'sub_seg_1' });
    expect([M.cancel_at_period_end, t.L.cancel_at_period_end], nome).toEqual([true, false]);
    // O que entrou, e o que foi dado: o longo até a contestação, os dias do mensal, e o que falta de cada um.
    const entrou = cents(longo) + stripe.pagas().filter(({ motivo, cents: valor }) => valor === cents(mensal) && motivo !== 'subscription_update').length * cents(mensal);
    const usadoNoMensal = (meses * cents(mensal)) + (decidiu - inicioDoMes) * taxaDoMensal;
    const usadoNoLongo = (contestou - (Math.floor(AGORA / 1000) - 5 * UM_DIA)) * taxaDoLongo;
    const falta = maior ? (fimDoMes - decidiu) * taxaDoMensal + (visto.fim - fimDoMes) * taxaDoLongo : (visto.fim - decidiu) * taxaDoLongo;
    expect(Math.abs(usadoNoMensal + usadoNoLongo + falta - entrou), `${nome}: deu ${Math.round(usadoNoMensal + usadoNoLongo + falta)}, entrou ${entrou}`).toBeLessThan(UM_DIA * Math.max(taxaDoMensal, taxaDoLongo));
  }
  expect(Math.min(...Object.values(vistos), canceladas)).toBeGreaterThan(40);
}, 120_000);