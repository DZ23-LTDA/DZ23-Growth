import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryBillingRepository } from '../api/src/billing/index.js';
import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';

/** Assinatura simulada com o que importa aqui: a Stripe soma o metadata e dá um `canceled_at` novo a cada pedido de término. */
type Fake = { status: string; cancel_at_period_end: boolean; cancel_at: number | null; canceled_at: number | null; metadata: Record<string, string> };
type Change = { cancel_at_period_end?: boolean; metadata?: Record<string, string> };
const stripe = vi.hoisted(() => ({ retrieve: vi.fn(), update: vi.fn() }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return { subscriptions: stripe }; }) }));

let sub: Fake;
let relogio = 1_000;
const marcar = (on: boolean) => {
  sub.cancel_at_period_end = on;
  sub.canceled_at = on ? (relogio += 10) : null;
  sub.cancel_at = on ? 99_999 : null;
};
const gateway = () => new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: new InMemoryBillingRepository({ plans: [] }) });

beforeEach(() => {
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
      expect(stripe.retrieve.mock.lastCall?.at(-1)).toEqual({ timeout: 10_000, maxNetworkRetries: 0 });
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
