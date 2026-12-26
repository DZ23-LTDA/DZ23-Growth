import { describe, expect, it } from 'vitest';

import { STRIPE_WEBHOOK_EVENT_TYPES } from '../api/src/billing/webhooks/stripe-webhook.service.js';
import { checkStripeWebhookEndpoints } from '../api/src/billing/webhooks/webhook-endpoint-check.js';

const url = 'https://api.teste.invalid/api/webhooks/stripe';
const todos = [...STRIPE_WEBHOOK_EVENT_TYPES];
const conferir = (enabledEvents: readonly string[], extra: { url?: string; status?: string } = {}) =>
  checkStripeWebhookEndpoints({ url, endpoints: [{ url, status: 'enabled', enabledEvents, ...extra }] });

describe('avisos ligados no endpoint da Stripe', () => {
  it('todos os avisos tratados, ou o curinga: aprova', () => {
    expect(conferir(todos)).toEqual({ ok: true, problems: [] });
    expect(conferir(['*']).ok).toBe(true);
  });

  it.each(['charge.refunded', 'refund.failed', 'charge.dispute.created', 'charge.dispute.closed'])('sem %s: reprova e diz qual falta', (type) => {
    expect(todos).toContain(type);
    const result = conferir(todos.filter((item) => item !== type));
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([{ code: 'EVENT_MISSING', message: `Falta ligar o aviso ${type}.` }]);
  });

  it('endpoint ausente, de outro endereço, desligado ou repetido: reprova', () => {
    expect(checkStripeWebhookEndpoints({ url, endpoints: [] }).problems[0]?.code).toBe('ENDPOINT_MISSING');
    expect(conferir(todos, { url: `${url}/connect` }).problems[0]?.code).toBe('ENDPOINT_MISSING');
    expect(conferir(todos, { status: 'disabled' }).problems[0]?.code).toBe('ENDPOINT_DISABLED');
    const endpoint = { url, status: 'enabled', enabledEvents: todos };
    expect(checkStripeWebhookEndpoints({ url, endpoints: [endpoint, endpoint] }).problems[0]?.code).toBe('ENDPOINT_DUPLICATED');
  });
});
