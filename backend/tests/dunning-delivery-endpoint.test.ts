import { createHmac, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { dunningDeliveryRouteAccess } from '../api/src/access-control/route-inventory/f3-regua-entrega.js';
import { MESSAGES_SIMULATOR_CREDENTIALS } from '../api/src/dunning/channels/channel.port.js';
import { ZENVIA_WEBHOOK_TOKEN_HEADER } from '../api/src/dunning/channels/sms.channel.js';
import {
  DunningDeliveryService,
  dunningReceiptSecrets,
  InMemoryDunningDeliveryStore,
  verifyResendStatusCallback,
} from '../api/src/dunning/delivery-receipts.js';
import { registerDunningDeliveryRoutes } from '../api/src/plugins/dunning-delivery.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';

import type { FastifyInstance } from 'fastify';
import type { DunningReceiptSecrets } from '../api/src/dunning/delivery-receipts.js';

/*
 * F3-FIX4 (E7): rota pública de aviso de entrega da régua (`POST /api/webhooks/dunning/:provider`, sem sessão).
 *   - Zenvia (SMS): cabeçalho secreto da assinatura (`x-dz23-webhook-token`), em tempo constante;
 *   - Meta (WhatsApp): `X-Hub-Signature-256` = HMAC-SHA256 do corpo com o app secret;
 *   - Resend (e-mail): assinatura Svix (`svix-id`, `svix-timestamp`, `svix-signature`, segredo `whsec_…`).
 * Aviso válido grava "entregue" (ou "lida"/"não entregue") NA mensagem enviada da empresa certa (achada pelo id
 * do provedor), só para a frente; assinatura errada → 400 e nada muda; provedor sem segredo → 503; nada de dado
 * pessoal (telefone, e-mail, corpo) no log.
 */
const SCOPE_A = { tenantId: 'tenant-entrega', companyId: 'empresa-a' };
const SCOPE_B = { tenantId: 'tenant-entrega', companyId: 'empresa-b' };
const RESEND_SECRET = `whsec_${Buffer.from('segredo-do-resend-de-teste-0001').toString('base64')}`;
const NOW = new Date('2026-12-08T15:00:00.000Z');
const PHONE = '5511999990000';

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function build(secrets: DunningReceiptSecrets = { zenviaToken: MESSAGES_SIMULATOR_CREDENTIALS.zenviaWebhookToken, metaAppSecret: MESSAGES_SIMULATOR_CREDENTIALS.whatsappAppSecret,
  resendWebhookSecret: RESEND_SECRET }, replies?: { optOutByReply(channel: 'email' | 'sms' | 'whatsapp', providerMessageId: string): Promise<number> }) {
  const logs: string[] = [];
  const app = Fastify({ logger: { level: 'trace', stream: new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } }) } });
  apps.push(app);
  const store = new InMemoryDunningDeliveryStore();
  const routes: string[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`);
  });
  await registerErrorHandlerPlugin(app);
  await registerDunningDeliveryRoutes(app, { service: new DunningDeliveryService({ store, secrets, now: () => NOW, ...(replies ? { replies } : {}) }) });
  await app.ready();
  return { app, store, logs, routes };
}

const zenviaBody = (messageId: string, code = 'DELIVERED') => JSON.stringify({ type: 'MESSAGE_STATUS', id: randomUUID(), message: { id: messageId, to: PHONE },
  messageStatus: { code, timestamp: '2026-12-08T14:59:00.000Z' } });
const metaBody = (messageId: string, status = 'delivered') => JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages',
  value: { statuses: [{ id: messageId, status, timestamp: '1765205940', recipient_id: PHONE }] } }] }] });
const metaSignature = (body: string, secret: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

function resendHeaders(body: string, secret = RESEND_SECRET, at = NOW) {
  const id = `msg_${randomUUID()}`;
  const timestamp = String(Math.floor(at.getTime() / 1000));
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  return { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}`, 'content-type': 'application/json' };
}
const resendBody = (emailId: string, type = 'email.delivered') => JSON.stringify({ type, created_at: '2026-12-08T14:59:00.000Z',
  data: { email_id: emailId, to: ['maria@exemplo.test'], subject: 'Sua parcela vence hoje' } });

describe('F3-FIX4 (E7): aviso de entrega da régua', () => {
  it('o fragmento de acesso cobre exatamente as rotas registradas (todas públicas)', async () => {
    const { routes } = await build();
    expect([...new Set(routes)].sort()).toEqual(Object.keys(dunningDeliveryRouteAccess.routes).sort());
  });

  it('Zenvia: token certo → "entregue" na mensagem da empresa certa; token errado → 400 e nada muda; sem dado pessoal no log', async () => {
    const { app, store, logs } = await build();
    const a = store.seed(SCOPE_A, { channel: 'sms', providerMessageId: 'zen-1' });
    const b = store.seed(SCOPE_B, { channel: 'sms', providerMessageId: 'zen-outra' });
    const wrong = await app.inject({ method: 'POST', url: '/api/webhooks/dunning/zenvia', headers: { 'content-type': 'application/json', [ZENVIA_WEBHOOK_TOKEN_HEADER]: 'x'.repeat(40) },
      payload: zenviaBody('zen-1') });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.code).toBe('DUNNING_RECEIPT_INVALID');
    expect(store.get(a)).toMatchObject({ deliveryStatus: null, deliveredAt: null });

    const ok = await app.inject({ method: 'POST', url: '/api/webhooks/dunning/zenvia',
      headers: { 'content-type': 'application/json', [ZENVIA_WEBHOOK_TOKEN_HEADER]: MESSAGES_SIMULATOR_CREDENTIALS.zenviaWebhookToken }, payload: zenviaBody('zen-1') });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toEqual({ received: 1, updated: 1 });
    expect(store.get(a)).toMatchObject({ deliveryStatus: 'entregue', deliveredAt: '2026-12-08T14:59:00.000Z' });
    expect(store.get(b)).toMatchObject({ deliveryStatus: null });
    // Repetir é inofensivo; "não entregue" depois de "entregue" não volta atrás.
    await app.inject({ method: 'POST', url: '/api/webhooks/dunning/zenvia',
      headers: { 'content-type': 'application/json', [ZENVIA_WEBHOOK_TOKEN_HEADER]: MESSAGES_SIMULATOR_CREDENTIALS.zenviaWebhookToken }, payload: zenviaBody('zen-1', 'NOT_DELIVERED') });
    expect(store.get(a)).toMatchObject({ deliveryStatus: 'entregue' });
    // Mensagem desconhecida: 200 sem mudar nada (o provedor não fica repetindo).
    const unknown = await app.inject({ method: 'POST', url: '/api/webhooks/dunning/zenvia',
      headers: { 'content-type': 'application/json', [ZENVIA_WEBHOOK_TOKEN_HEADER]: MESSAGES_SIMULATOR_CREDENTIALS.zenviaWebhookToken }, payload: zenviaBody('nao-existe') });
    expect(unknown.json().data).toEqual({ received: 1, updated: 0 });
    expect(logs.join('\n')).not.toMatch(new RegExp(`${PHONE}|maria@exemplo`, 'u'));
  });

  it('Meta: assinatura do corpo certa → "lida" (depois de entregue); assinatura errada → 400; sem dado pessoal no log', async () => {
    const { app, store, logs } = await build();
    const id = store.seed(SCOPE_A, { channel: 'whatsapp', providerMessageId: 'wamid.1' });
    const delivered = metaBody('wamid.1');
    const bad = await app.inject({ method: 'POST', url: '/api/webhooks/dunning/meta', headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(delivered, 'outro-segredo-qualquer') },
      payload: delivered });
    expect(bad.statusCode).toBe(400);
    expect(store.get(id)).toMatchObject({ deliveryStatus: null });
    const ok = await app.inject({ method: 'POST', url: '/api/webhooks/dunning/meta',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(delivered, MESSAGES_SIMULATOR_CREDENTIALS.whatsappAppSecret) }, payload: delivered });
    expect(ok.statusCode).toBe(200);
    expect(store.get(id)).toMatchObject({ deliveryStatus: 'entregue' });
    const read = metaBody('wamid.1', 'read');
    await app.inject({ method: 'POST', url: '/api/webhooks/dunning/meta',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(read, MESSAGES_SIMULATOR_CREDENTIALS.whatsappAppSecret) }, payload: read });
    expect(store.get(id)).toMatchObject({ deliveryStatus: 'lida' });
    expect(logs.join('\n')).not.toContain(PHONE);
  });

  it('Resend: assinatura Svix certa → "entregue"; assinatura errada ou carimbo velho (> 5 min) → 400', async () => {
    const { app, store, logs } = await build();
    const id = store.seed(SCOPE_A, { channel: 'email', providerMessageId: 'em_1' });
    const body = resendBody('em_1');
    const old = await app.inject({ method: 'POST', url: '/api/webhooks/dunning/resend', headers: resendHeaders(body, RESEND_SECRET, new Date(NOW.getTime() - 10 * 60_000)), payload: body });
    expect(old.statusCode).toBe(400);
    const forged = await app.inject({ method: 'POST', url: '/api/webhooks/dunning/resend', headers: resendHeaders(body, `whsec_${Buffer.from('outro').toString('base64')}`), payload: body });
    expect(forged.statusCode).toBe(400);
    expect(store.get(id)).toMatchObject({ deliveryStatus: null });
    const ok = await app.inject({ method: 'POST', url: '/api/webhooks/dunning/resend', headers: resendHeaders(body), payload: body });
    expect(ok.statusCode).toBe(200);
    expect(store.get(id)).toMatchObject({ deliveryStatus: 'entregue', deliveredAt: '2026-12-08T14:59:00.000Z' });
    const bounced = resendBody('em_1', 'email.bounced');
    await app.inject({ method: 'POST', url: '/api/webhooks/dunning/resend', headers: resendHeaders(bounced), payload: bounced });
    expect(store.get(id)).toMatchObject({ deliveryStatus: 'entregue' });
    expect(logs.join('\n')).not.toContain('maria@exemplo');
    expect(verifyResendStatusCallback(body, resendHeaders(body), RESEND_SECRET, NOW)).toEqual([{ providerMessageId: 'em_1', status: 'entregue', at: '2026-12-08T14:59:00.000Z' }]);
  });

  it('provedor sem segredo configurado → 503 (nada lido); provedor desconhecido → 404', async () => {
    const { app } = await build({ zenviaToken: null, metaAppSecret: null, resendWebhookSecret: null });
    for (const provider of ['zenvia', 'meta', 'resend']) {
      const response = await app.inject({ method: 'POST', url: `/api/webhooks/dunning/${provider}`, headers: { 'content-type': 'application/json' }, payload: '{}' });
      expect(response.statusCode, provider).toBe(503);
      expect(response.json().error.code).toBe('DUNNING_RECEIPT_NOT_CONFIGURED');
    }
    expect((await app.inject({ method: 'POST', url: '/api/webhooks/dunning/fax', payload: '{}', headers: { 'content-type': 'application/json' } })).statusCode).toBe(404);
  });

  it('segredos pelo ambiente: simulador usa as credenciais falsas; real usa ZENVIA_WEBHOOK_TOKEN, META_APP_SECRET/WHATSAPP_APP_SECRET e RESEND_WEBHOOK_SECRET', () => {
    expect(dunningReceiptSecrets({ NODE_ENV: 'test', SMS_PROVIDER: 'simulador', WHATSAPP_DUNNING_PROVIDER: 'simulador', DUNNING_EMAIL_PROVIDER: 'simulador' })).toEqual({
      zenviaToken: MESSAGES_SIMULATOR_CREDENTIALS.zenviaWebhookToken, metaAppSecret: MESSAGES_SIMULATOR_CREDENTIALS.whatsappAppSecret,
      resendWebhookSecret: MESSAGES_SIMULATOR_CREDENTIALS.resendWebhookSecret,
    });
    expect(dunningReceiptSecrets({ NODE_ENV: 'production', SMS_PROVIDER: 'zenvia', ZENVIA_WEBHOOK_TOKEN: 'z'.repeat(30), WHATSAPP_DUNNING_PROVIDER: 'conexao',
      WHATSAPP_APP_SECRET: 'w'.repeat(32), DUNNING_EMAIL_PROVIDER: 'conexao', RESEND_WEBHOOK_SECRET: RESEND_SECRET })).toEqual({
      zenviaToken: 'z'.repeat(30), metaAppSecret: 'w'.repeat(32), resendWebhookSecret: RESEND_SECRET,
    });
    expect(dunningReceiptSecrets({ NODE_ENV: 'production', SMS_PROVIDER: 'none', WHATSAPP_DUNNING_PROVIDER: 'none', DUNNING_EMAIL_PROVIDER: 'none' }))
      .toEqual({ zenviaToken: null, metaAppSecret: null, resendWebhookSecret: null });
  });
});

describe('F3-FIX5: resposta "SAIR" no WhatsApp (aviso assinado da Meta)', () => {
  const inbound = (messages: unknown[]) => JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages',
    value: { messages } }] }] });
  const text = (body: string, context?: string) => ({ from: PHONE, id: `wamid.in.${randomUUID()}`, type: 'text', text: { body }, ...(context ? { context: { from: '5511000000000', id: context } } : {}) });

  it('"SAIR" (texto, botão ou resposta rápida) respondendo à NOSSA mensagem descadastra; outro texto ou sem contexto não; assinatura errada → 400 e nada', async () => {
    const calls: Array<[string, string]> = [];
    const replies = { optOutByReply: async (channel: 'email' | 'sms' | 'whatsapp', id: string) => { calls.push([channel, id]); return 1; } };
    const { app, logs } = await build(undefined, replies);
    const body = inbound([
      text('  sair! ', 'wamid.saida.1'),
      text('Oi, já paguei', 'wamid.saida.2'),
      text('SAIR'),
      { from: PHONE, id: 'wamid.in.b', type: 'button', button: { text: 'Sair', payload: 'SAIR' }, context: { id: 'wamid.saida.3' } },
      { from: PHONE, id: 'wamid.in.c', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'sair', title: 'Parar' } }, context: { id: 'wamid.saida.4' } },
    ]);
    const bad = await app.inject({ method: 'POST', url: '/api/webhooks/dunning/meta', headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(body, 'outro-segredo-qualquer') },
      payload: body });
    expect(bad.statusCode).toBe(400);
    expect(calls).toEqual([]);
    const ok = await app.inject({ method: 'POST', url: '/api/webhooks/dunning/meta',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(body, MESSAGES_SIMULATOR_CREDENTIALS.whatsappAppSecret) }, payload: body });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ received: 0, updated: 0, optedOut: 3 });
    expect(calls).toEqual([['whatsapp', 'wamid.saida.1'], ['whatsapp', 'wamid.saida.3'], ['whatsapp', 'wamid.saida.4']]);
    expect(logs.join('\n')).not.toContain(PHONE);
  });
});
