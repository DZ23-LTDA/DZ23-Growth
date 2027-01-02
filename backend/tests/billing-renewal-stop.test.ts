import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryBillingRepository } from '../api/src/billing/index.js';
import { accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { DIA, HORA, avisar, estorno, faturaPaga, segBilling } from './helpers/billing-stripe-events.js';

/** Assinatura simulada com o que importa aqui: a Stripe soma o metadata e dá um `canceled_at` novo a cada pedido de término. */
type Fake = { status: string; cancel_at_period_end: boolean; cancel_at: number | null; canceled_at: number | null; metadata: Record<string, string> };
type Change = { cancel_at_period_end?: boolean; metadata?: Record<string, string> };
const stripe = vi.hoisted(() => ({ retrieve: vi.fn(), update: vi.fn() }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return { subscriptions: stripe }; }) }));
// O gateway é carregado aqui, depois do simulador: vale também quando os arquivos de teste dividem o mesmo processo.
vi.resetModules();
const { StripeNodeBillingGateway } = await import('../api/src/billing/stripe-node.gateway.js');

let sub: Fake;
/** Segundos que o cliente deixou passar; o relógio da Stripe é o mesmo do servidor. */
let passou = 0;
const marcar = (on: boolean) => {
  sub.cancel_at_period_end = on;
  sub.canceled_at = on ? Math.floor(Date.now() / 1000) + passou : null;
  sub.cancel_at = on ? 99_999 : null;
};
const gateway = () => new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: new InMemoryBillingRepository({ plans: [] }) });

beforeEach(() => {
  passou = 0;
  sub = { status: 'active', cancel_at_period_end: false, cancel_at: null, canceled_at: null, metadata: { planCode: 'starter' } };
  stripe.retrieve.mockReset().mockImplementation(async () => structuredClone(sub));
  stripe.update.mockReset().mockImplementation(async (_id: string, change: Change) => {
    if (change.cancel_at_period_end !== undefined) marcar(change.cancel_at_period_end);
    for (const [key, value] of Object.entries(change.metadata ?? {})) {
      if (value === '') delete sub.metadata[key]; else sub.metadata[key] = value;
    }
    return structuredClone(sub);
  });
});

describe('parar e retomar a renovação na Stripe', () => {
  it('o servidor parou e a pessoa pagou de novo: a marca é desfeita e o resto do metadata fica', async () => {
    await gateway().stopSubscriptionRenewal('sub_1');
    expect(sub.cancel_at_period_end).toBe(true);
    expect(await gateway().resumeSubscriptionRenewal('sub_1')).toBe(true);
    expect(sub).toMatchObject({ cancel_at_period_end: false, metadata: { planCode: 'starter' } });
    expect(Object.keys(sub.metadata)).toEqual(['planCode']);
    expect(await gateway().resumeSubscriptionRenewal('sub_1')).toBe(false);
  });

  it.each([-3_600, -250, 90, 3_600])('relógio do servidor com %s segundos de diferença: a parada respondida é reconhecida do mesmo jeito', async (diferenca) => {
    passou = diferenca;
    await gateway().stopSubscriptionRenewal('sub_1');
    expect(sub.metadata.dz23RenewalStoppedAt).toBe(String(sub.canceled_at));
    expect(await gateway().resumeSubscriptionRenewal('sub_1')).toBe(true);
    expect(sub.cancel_at_period_end).toBe(false);
  });

  it('o próprio cliente pediu para terminar: nem parar nem retomar mexem na marca dele', async () => {
    marcar(true);
    const antes = structuredClone(sub);
    await gateway().stopSubscriptionRenewal('sub_1');
    expect(await gateway().resumeSubscriptionRenewal('sub_1')).toBe(false);
    expect(sub).toEqual(antes);
    expect(stripe.update).not.toHaveBeenCalled();
  });

  it('o servidor parou, o cliente retomou e depois pediu para terminar: vale o pedido dele', async () => {
    await gateway().stopSubscriptionRenewal('sub_1');
    marcar(false);
    passou = 3_600;
    marcar(true);
    expect(await gateway().resumeSubscriptionRenewal('sub_1')).toBe(false);
    expect(sub.cancel_at_period_end).toBe(true);
  });

  it('cliente que marcou uma data para terminar: não é tocado', async () => {
    sub.cancel_at = 5_000;
    sub.canceled_at = 900;
    await gateway().stopSubscriptionRenewal('sub_1');
    expect(stripe.update).not.toHaveBeenCalled();
  });

  it('queda entre as duas gravações: repetir completa a marca, e retomar funciona', async () => {
    const real = stripe.update.getMockImplementation()!;
    stripe.update.mockImplementationOnce(real).mockRejectedValueOnce(new Error('rede'));
    await expect(gateway().stopSubscriptionRenewal('sub_1')).rejects.toThrow('rede');
    await gateway().stopSubscriptionRenewal('sub_1');
    expect(await gateway().resumeSubscriptionRenewal('sub_1')).toBe(true);
  });

  it('as chamadas somadas têm 10 segundos, sem repetição da biblioteca; acabou o tempo, para sem pedir mais nada', async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const demora = (metodo: typeof stripe.retrieve, ms: number) => {
        const real = metodo.getMockImplementation()!;
        metodo.mockImplementation(async (...args: unknown[]) => { vi.setSystemTime(Date.now() + ms); return real(...args); });
      };
      demora(stripe.retrieve, 4_000);
      demora(stripe.update, 3_000);
      await gateway().stopSubscriptionRenewal('sub_1');
      expect(stripe.retrieve.mock.lastCall?.at(-1)).toEqual({ timeout: expect.closeTo(10_000, -3), maxNetworkRetries: 0 });
      expect(stripe.update.mock.calls.map((call) => call.at(-1))).toEqual([{ timeout: 6_000, maxNetworkRetries: 0 }, { timeout: 3_000, maxNetworkRetries: 0 }]);
      await gateway().resumeSubscriptionRenewal('sub_1');
      expect(stripe.update.mock.lastCall?.at(-1)).toEqual({ timeout: 6_000, maxNetworkRetries: 0 });

      stripe.update.mockClear();
      demora(stripe.retrieve, 7_000);
      await expect(gateway().stopSubscriptionRenewal('sub_1')).rejects.toMatchObject({ code: 'STRIPE_TIMEOUT' });
      expect(stripe.update).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('assinatura já cancelada: não faz nada', async () => {
    sub.status = 'canceled';
    await gateway().stopSubscriptionRenewal('sub_1');
    expect(await gateway().resumeSubscriptionRenewal('sub_1')).toBe(false);
    expect(stripe.update).not.toHaveBeenCalled();
  });
});

describe('a parada que ficou pela metade, pelos avisos da Stripe', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
  afterEach(async () => { await context?.close(); context = undefined; });
  const semResposta = () => Object.assign(new Error('tempo esgotado'), { type: 'StripeConnectionError' });
  const devolucao = estorno({ id: 'evt_devolucao', at: Date.now() - HORA });
  const pagamento = faturaPaga({ id: 'evt_pagamento', invoice: 'in_1' });

  async function abrir() {
    const { billing } = segBilling({
      payments: { pi_1: { stripeSubscriptionId: 'sub_seg_1', invoiceId: 'in_0', periodEnd: new Date(Date.now() + 25 * DIA).toISOString() } },
      renovacao: gateway(),
    });
    context = await buildTestApp({}, { billing, licenseGate: 'real', ...accessTestMemberData() });
    const { app } = context;
    return {
      entregar: async (event: Record<string, unknown>) => (await avisar(app, event)).statusCode,
      acesso: async () => ((await sendAs(app, 'dono-1', { method: 'GET', url: '/api/license/status' })).json() as { data: { allowed: boolean } }).data.allowed,
    };
  }
  /** A gravação de número `vez` fica sem resposta; `gravou`: a Stripe fez o pedido mesmo assim. Devolve como aplicar o pedido depois. */
  function cair(vez: number, gravou: boolean) {
    const real = stripe.update.getMockImplementation()!;
    let atrasada = async () => {};
    let n = 0;
    stripe.update.mockImplementation(async (...args: unknown[]) => {
      n += 1;
      if (n !== vez) return real(...args);
      if (gravou) await real(...args); else atrasada = async () => { await real(...args); };
      throw semResposta();
    });
    return () => atrasada();
  }

  it.each([
    ['a leitura não respondeu', () => { stripe.retrieve.mockRejectedValueOnce(semResposta()); }],
    ['a primeira gravação não aconteceu', () => { cair(1, false); }],
    ['a primeira gravação aconteceu, sem resposta', () => { cair(1, true); }],
    ['a segunda gravação não aconteceu', () => { cair(2, false); }],
    ['a segunda gravação aconteceu, sem resposta', () => { cair(2, true); }],
  ])('%s e o cliente pagou antes do reenvio: a assinatura volta a renovar', async (_ordem, falha) => {
    const t = await abrir();
    falha();
    expect(await t.entregar(devolucao)).toBe(503);
    expect(await t.acesso()).toBe(false);
    expect(await t.entregar(pagamento)).toBe(200);
    expect([await t.acesso(), sub.cancel_at_period_end]).toEqual([true, false]);
    expect(await t.entregar(devolucao)).toBe(200);
    expect([await t.acesso(), sub.cancel_at_period_end]).toEqual([true, false]);
  });

  it('a parada que a Stripe só fez depois da retomada é desfeita no reenvio do estorno', async () => {
    const t = await abrir();
    const aplicarAtrasada = cair(1, false);
    expect(await t.entregar(devolucao)).toBe(503);
    expect(await t.entregar(pagamento)).toBe(200);
    await aplicarAtrasada();
    expect(sub.cancel_at_period_end).toBe(true);
    expect(await t.entregar(devolucao)).toBe(200);
    expect([await t.acesso(), sub.cancel_at_period_end]).toEqual([true, false]);
  });

  it.each([
    ['paga antes do reenvio', [pagamento, devolucao]],
    ['paga depois do reenvio', [devolucao, pagamento]],
  ])('no meio, o cliente retoma, pede para terminar e %s: vale o pedido dele', async (_ordem, avisos) => {
    const t = await abrir();
    cair(1, true);
    expect(await t.entregar(devolucao)).toBe(503);
    marcar(false);
    passou = 3_600;
    marcar(true);
    const pedido = sub.canceled_at;
    for (const aviso of avisos) expect(await t.entregar(aviso)).toBe(200);
    expect([await t.acesso(), sub.cancel_at_period_end, sub.canceled_at]).toEqual([true, true, pedido]);
  });

  it('o cliente já tinha pedido para terminar: estorno e pagamento não mexem no pedido', async () => {
    const t = await abrir();
    marcar(true);
    const antes = structuredClone(sub);
    for (const aviso of [devolucao, pagamento]) expect(await t.entregar(aviso)).toBe(200);
    expect(sub).toEqual(antes);
  });

  it('a retomada sem resposta, feita ou não, termina no reenvio do pagamento', async () => {
    for (const gravou of [false, true]) {
      const t = await abrir();
      expect(await t.entregar(devolucao)).toBe(200);
      expect(sub.cancel_at_period_end).toBe(true);
      cair(1, gravou);
      expect(await t.entregar(pagamento)).toBe(503);
      expect(await t.entregar(pagamento)).toBe(200);
      expect([await t.acesso(), sub.cancel_at_period_end]).toEqual([true, false]);
      await context?.close();
      context = undefined;
    }
  });
});
