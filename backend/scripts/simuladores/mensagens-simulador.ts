/**
 * F3-E7: simulador LOCAL dos canais da régua de cobrança, nos MESMOS caminhos e formatos das APIs reais
 * usadas pelos adaptadores de `api/src/dunning/channels` (conferidos em 2026-12-08):
 *
 *   SMS — Zenvia API v2 (https://zenvia.github.io/zenvia-openapi-spec/v2/, arquivo openapi.json da página):
 *     POST /v2/channels/sms/messages   `X-API-TOKEN`; corpo `{ from, to, externalId?, contents: [{ type: 'text', text }] }`;
 *                                      200 `{ id, from, to, direction: 'OUT', channel: 'sms', contents, timestamp, externalId? }`;
 *                                      erro `{ code, message }` (401 AUTHENTICATION_ERROR, 400 VALIDATION_ERROR, 500 INTERNAL_ERROR)
 *     GET  /v2/subscriptions           (saúde sem custo)
 *     Status de entrega: evento `MESSAGE_STATUS` (`{ id, timestamp, type, subscriptionId, channel, message: { id, … },
 *     messageStatus: { code: 'SENT'|'DELIVERED'|'NOT_DELIVERED'…, timestamp } }`) entregue ao webhook da ASSINATURA com o
 *     cabeçalho que a própria assinatura define (a Zenvia não assina o corpo): aqui `x-dz23-webhook-token`.
 *
 *   WhatsApp — Meta Cloud API:
 *     POST /{versão}/{phone-number-id}/messages   `Authorization: Bearer …`; `type: 'template'` (modelo aprovado);
 *                                                 200 `{ messaging_product, contacts: [{ input, wa_id }], messages: [{ id: 'wamid.…' }] }`;
 *                                                 erro `{ error: { message, type, code, fbtrace_id } }`
 *     GET  /{versão}/{phone-number-id}            (saúde sem custo)
 *     Status de entrega assinado: `X-Hub-Signature-256: sha256=HMAC-SHA256(app secret, corpo)`.
 *     Modelo cujo nome termina em `_inexistente` → 404 código 132001 (modelo não existe), como a Meta.
 *     F7-A2 (conferido em 2026-12-22, páginas oficiais de BSUID e de status): `type: 'text'` só com a janela aberta
 *     (`openWindow`), senão 131047; `recipient` com BSUID no lugar de `to` (com os dois, vale `to`), resposta com `user_id`;
 *     erro por código (`failNextWithCode`); avisos de status em qualquer ordem (`setStatusSequence`), com
 *     `recipient_user_id`, `errors[].code` e `biz_opaque_callback_data` devolvido.
 *
 *   E-mail — API compatível com a Resend (só no simulador; em produção o e-mail sai pela conexão da empresa):
 *     POST /emails   `Authorization: Bearer re_…`, `idempotency-key`; 200 `{ id }`; mesma chave → mesmo id.
 *
 * Extras do simulador: `requests`, `sent`, `statusCallbacks` (os retornos de entrega já assinados, também
 * entregues por POST em `statusWebhookUrl` se houver), `failNext(status)`, `setDelay(ms)`.
 * Escuta só em 127.0.0.1. Dados SINTÉTICOS. Nunca usado em produção (o ambiente recusa o modo simulador).
 *
 * Uso: npm --prefix backend run simulador:mensagens  (ou `npx tsx scripts/simuladores/mensagens-simulador.ts --port 4660`),
 * depois SMS_PROVIDER=simulador WHATSAPP_DUNNING_PROVIDER=simulador DUNNING_EMAIL_PROVIDER=simulador
 * MESSAGES_SIMULATOR_URL=http://127.0.0.1:4660 no backend local.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isLoopbackUrl, MESSAGES_SIMULATOR_CREDENTIALS } from '../../api/src/dunning/channels/channel.port.js';

export type MessagesSimulatorRequest = {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  json: unknown;
};

export type SimulatedStatusCallback = {
  channel: 'sms' | 'whatsapp';
  providerMessageId: string;
  headers: Record<string, string>;
  body: string;
};

export interface MessagesSimulator {
  url: string;
  readonly requests: readonly MessagesSimulatorRequest[];
  readonly sent: { sms: Array<{ id: string; to: string; text: string }>; whatsapp: Array<{ id: string; to: string; template: string; params: string[]; text?: string }>; email: Array<{ id: string; to: string; subject: string }> };
  readonly statusCallbacks: readonly SimulatedStatusCallback[];
  failNext(status: number): void;
  setDelay(ms: number): void;
  /** F7-A2: abre ou fecha a janela de 24 h de um telefone ou BSUID (padrão: fechada). */
  openWindow(recipient: string): void;
  closeWindow(recipient: string): void;
  /** F7-A2: o próximo envio de WhatsApp falha com este código da Meta (padrão HTTP 400). */
  failNextWithCode(code: number, status?: number): void;
  /** F7-A2: avisos de status dos próximos envios de WhatsApp, na ordem dada (padrão: só `delivered`). */
  setStatusSequence(sequence: readonly SimulatedWhatsAppStatus[]): void;
  close(): Promise<void>;
}

export type SimulatedWhatsAppStatus = 'sent' | 'delivered' | 'read' | 'played' | { status: 'failed'; code: number };
const BSUID = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/u;

export interface MessagesSimulatorOptions {
  port?: number;
  host?: string;
  smsApiToken?: string;
  zenviaWebhookToken?: string;
  whatsappAccessToken?: string;
  whatsappPhoneNumberId?: string;
  whatsappAppSecret?: string;
  emailApiKey?: string;
  /** Para onde entregar os retornos de entrega (opcional). */
  statusWebhookUrl?: string;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_DELAY_MS = 30_000;

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function headerMap(request: IncomingMessage): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(request.headers)) out[key.toLowerCase()] = Array.isArray(value) ? value.join(',') : value;
  return out;
}

const zenviaError = (response: ServerResponse, status: number, code: string, message: string) => send(response, status, { code, message });
const metaError = (response: ServerResponse, status: number, code: number, message: string) => send(response, status, {
  error: { message, type: status === 401 ? 'OAuthException' : 'GraphMethodException', code, fbtrace_id: `A${randomBytes(8).toString('hex')}` },
});

export async function startMessagesSimulator(options: MessagesSimulatorOptions = {}): Promise<MessagesSimulator> {
  const host = options.host ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') throw new Error('o simulador de mensagens só escuta em loopback');
  if (options.statusWebhookUrl !== undefined && !isLoopbackUrl(options.statusWebhookUrl)) throw new Error('statusWebhookUrl do simulador precisa ser http://127.0.0.1');
  const smsToken = options.smsApiToken ?? MESSAGES_SIMULATOR_CREDENTIALS.smsApiToken;
  const webhookToken = options.zenviaWebhookToken ?? MESSAGES_SIMULATOR_CREDENTIALS.zenviaWebhookToken;
  const metaToken = options.whatsappAccessToken ?? MESSAGES_SIMULATOR_CREDENTIALS.whatsappAccessToken;
  const phoneNumberId = options.whatsappPhoneNumberId ?? MESSAGES_SIMULATOR_CREDENTIALS.whatsappPhoneNumberId;
  const appSecret = options.whatsappAppSecret ?? MESSAGES_SIMULATOR_CREDENTIALS.whatsappAppSecret;
  const emailKey = options.emailApiKey ?? MESSAGES_SIMULATOR_CREDENTIALS.emailApiKey;
  const requests: MessagesSimulatorRequest[] = [];
  const sent: MessagesSimulator['sent'] = { sms: [], whatsapp: [], email: [] };
  const statusCallbacks: SimulatedStatusCallback[] = [];
  const emailIdempotency = new Map<string, string>();
  let failStatus: number | null = null;
  let failCode: { code: number; status: number } | null = null;
  let delayMs = 0;
  const openWindows = new Set<string>();
  let statusSequence: readonly SimulatedWhatsAppStatus[] = ['delivered'];

  const deliver = (callback: SimulatedStatusCallback) => {
    statusCallbacks.push(callback);
    if (!options.statusWebhookUrl) return;
    void fetch(options.statusWebhookUrl, { method: 'POST', headers: callback.headers, body: callback.body }).catch(() => undefined);
  };

  const smsStatus = (messageId: string, to: string) => {
    const at = new Date().toISOString();
    const body = JSON.stringify({
      id: randomUUID(), timestamp: at, type: 'MESSAGE_STATUS', subscriptionId: 'sub-simulador', channel: 'sms',
      messageId, contentIndex: 0, message: { id: messageId, direction: 'OUT', from: 'DZ23', to },
      messageStatus: { code: 'DELIVERED', timestamp: at, description: 'Entregue (simulador)' },
    });
    deliver({ channel: 'sms', providerMessageId: messageId, headers: { 'content-type': 'application/json', 'x-dz23-webhook-token': webhookToken }, body });
  };

  const whatsappStatus = (messageId: string, to: string, item: SimulatedWhatsAppStatus, callbackData: string | undefined) => {
    const at = Math.floor(Date.now() / 1000);
    const byUserId = BSUID.test(to);
    const failure = typeof item === 'object' ? item : undefined;
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: 'waba-simulador', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp', metadata: { display_phone_number: '551100000000', phone_number_id: phoneNumberId },
        // Como na Meta: `failed` não traz `contacts`; envio por BSUID não traz telefone.
        ...(byUserId && !failure ? { contacts: [{ profile: { name: 'Contato Simulado' }, user_id: to }] } : {}),
        statuses: [{ id: messageId, status: failure?.status ?? item, timestamp: String(at),
          ...(byUserId ? { recipient_user_id: to } : { recipient_id: to }),
          ...(callbackData ? { biz_opaque_callback_data: callbackData } : {}),
          ...(failure ? { errors: [{ code: failure.code, title: 'Falha simulada', message: 'Falha simulada', error_data: { details: 'Falha simulada' } }] } : {}) }],
      } }] }],
    });
    const signature = `sha256=${createHmac('sha256', appSecret).update(body).digest('hex')}`;
    deliver({ channel: 'whatsapp', providerMessageId: messageId, headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body });
  };

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://simulador.local');
      const headers = headerMap(request);
      let raw: string;
      try {
        raw = await readBody(request);
      } catch {
        return send(response, 413, { code: 'PAYLOAD_TOO_LARGE', message: 'Corpo grande demais.' });
      }
      let json: unknown = null;
      if (raw) {
        try {
          json = JSON.parse(raw);
        } catch {
          json = undefined;
        }
      }
      requests.push({ method: request.method ?? 'GET', path: url.pathname, headers, json });
      if (delayMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
      if (failStatus !== null) {
        const status = failStatus;
        failStatus = null;
        if (url.pathname.startsWith('/v2/')) return zenviaError(response, status, status >= 500 ? 'INTERNAL_ERROR' : 'VALIDATION_ERROR', 'Falha simulada.');
        if (url.pathname === '/emails') return send(response, status, { statusCode: status, name: status >= 500 ? 'internal_server_error' : 'validation_error', message: 'Falha simulada.' });
        return metaError(response, status, status >= 500 ? 2 : 100, 'Falha simulada.');
      }

      // --- SMS (Zenvia v2) ---
      if (url.pathname === '/v2/channels/sms/messages' || url.pathname === '/v2/subscriptions') {
        if (headers['x-api-token'] !== smsToken) return zenviaError(response, 401, 'AUTHENTICATION_ERROR', 'No authorization token was found');
        if (url.pathname === '/v2/subscriptions') {
          if (request.method !== 'GET') return zenviaError(response, 405, 'METHOD_NOT_ALLOWED', 'Método não suportado no simulador.');
          return send(response, 200, []);
        }
        if (request.method !== 'POST') return zenviaError(response, 405, 'METHOD_NOT_ALLOWED', 'Método não suportado.');
        const body = json as { from?: unknown; to?: unknown; externalId?: unknown; contents?: Array<{ type?: unknown; text?: unknown }> } | null | undefined;
        const content = Array.isArray(body?.contents) ? body!.contents[0] : undefined;
        if (!body || typeof body.from !== 'string' || typeof body.to !== 'string' || !/^\d{10,15}$/u.test(body.to) || content?.type !== 'text' || typeof content.text !== 'string' || content.text.length === 0) {
          return zenviaError(response, 400, 'VALIDATION_ERROR', 'Validation error');
        }
        const id = randomUUID();
        sent.sms.push({ id, to: body.to, text: content.text });
        send(response, 200, {
          id, from: body.from, to: body.to, direction: 'OUT', channel: 'sms', contents: body.contents, timestamp: new Date().toISOString(),
          ...(typeof body.externalId === 'string' ? { externalId: body.externalId } : {}),
        });
        smsStatus(id, body.to);
        return undefined;
      }

      // --- E-mail (compatível com a Resend) ---
      if (url.pathname === '/emails') {
        if (headers.authorization !== `Bearer ${emailKey}`) return send(response, 401, { statusCode: 401, name: 'missing_api_key', message: 'Missing API key in the authorization header.' });
        const body = json as { from?: unknown; to?: unknown; subject?: unknown; text?: unknown } | null | undefined;
        const to = Array.isArray(body?.to) ? body!.to[0] : body?.to;
        if (request.method !== 'POST' || !body || typeof body.from !== 'string' || typeof to !== 'string' || !to.includes('@') || typeof body.subject !== 'string' || typeof body.text !== 'string') {
          return send(response, 422, { statusCode: 422, name: 'validation_error', message: 'Invalid email payload.' });
        }
        const key = headers['idempotency-key'];
        const existing = key ? emailIdempotency.get(key) : undefined;
        if (existing) return send(response, 200, { id: existing });
        const id = randomUUID();
        if (key) emailIdempotency.set(key, id);
        sent.email.push({ id, to, subject: body.subject });
        return send(response, 200, { id });
      }

      // --- WhatsApp (Meta Cloud API) ---
      const meta = /^\/(v\d{1,2}\.\d)\/([0-9]{1,30})(\/messages)?$/u.exec(url.pathname);
      if (meta) {
        if (headers.authorization !== `Bearer ${metaToken}`) return metaError(response, 401, 190, 'Invalid OAuth access token.');
        if (meta[2] !== phoneNumberId) return metaError(response, 400, 100, 'Unsupported request - object does not exist.');
        if (!meta[3]) {
          if (request.method !== 'GET') return metaError(response, 400, 100, 'Unsupported method.');
          return send(response, 200, { id: phoneNumberId, verified_name: 'Empresa Simulada', display_phone_number: '+55 11 0000-0000' });
        }
        if (failCode && request.method === 'POST') {
          const failure = failCode;
          failCode = null;
          return metaError(response, failure.status, failure.code, 'Falha simulada.');
        }
        const body = json as { messaging_product?: unknown; to?: unknown; recipient?: unknown; type?: unknown; text?: { body?: unknown }; biz_opaque_callback_data?: unknown; template?: { name?: unknown; language?: { code?: unknown }; components?: Array<{ type?: unknown; parameters?: Array<{ text?: unknown }> }> } } | null | undefined;
        const byPhone = body?.to !== undefined;
        const target = byPhone ? body.to : body?.recipient;
        if (request.method !== 'POST' || !body || body.messaging_product !== 'whatsapp' || typeof target !== 'string' || !(byPhone ? /^\d{8,15}$/u : BSUID).test(target)) {
          return metaError(response, 400, 100, 'Invalid parameter.');
        }
        const callbackData = typeof body.biz_opaque_callback_data === 'string' ? body.biz_opaque_callback_data : undefined;
        const accept = (template: string, params: string[], text?: string) => {
          const id = `wamid.${randomBytes(24).toString('base64url')}`;
          sent.whatsapp.push({ id, to: target, template, params, ...(text === undefined ? {} : { text }) });
          send(response, 200, { messaging_product: 'whatsapp', contacts: [{ input: target, ...(byPhone ? { wa_id: target } : { user_id: target }) }], messages: [{ id }] });
          for (const item of statusSequence) whatsappStatus(id, target, item, callbackData);
          return undefined;
        };
        if (body.type === 'text' && openWindows.has(target)) {
          if (typeof body.text?.body !== 'string' || body.text.body.length === 0) return metaError(response, 400, 100, 'Invalid parameter.');
          return accept('', [], body.text.body);
        }
        if (body.type !== 'template' || typeof body.template?.name !== 'string' || typeof body.template.language?.code !== 'string') {
          // Fora da janela de 24 h a Meta só aceita modelo (código 131047).
          return metaError(response, 400, 131047, 'Re-engagement message: more than 24 hours have passed since the recipient last replied.');
        }
        if (body.template.name.endsWith('_inexistente')) return metaError(response, 404, 132001, 'Template name does not exist in the translation.');
        const params = (body.template.components ?? []).flatMap((component) => (component.type === 'body' ? (component.parameters ?? []) : []))
          .map((parameter) => String(parameter.text ?? ''));
        return accept(body.template.name, params);
      }

      return send(response, 404, { code: 'NOT_FOUND', message: 'Not found' });
    })().catch(() => {
      if (!response.headersSent) send(response, 500, { code: 'INTERNAL_ERROR', message: 'Erro do simulador.' });
    });
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  const hostForUrl = address.family === 'IPv6' ? `[${address.address}]` : address.address;

  return {
    url: `http://${hostForUrl}:${address.port}`,
    requests,
    sent,
    statusCallbacks,
    failNext(status: number) {
      failStatus = status;
    },
    setDelay(ms: number) {
      delayMs = Math.min(Math.max(ms, 0), MAX_DELAY_MS);
    },
    openWindow(recipient: string) {
      openWindows.add(recipient);
    },
    closeWindow(recipient: string) {
      openWindows.delete(recipient);
    },
    failNextWithCode(code: number, status = 400) {
      failCode = { code, status };
    },
    setStatusSequence(sequence: readonly SimulatedWhatsAppStatus[]) {
      statusSequence = [...sequence];
    },
    close: () => new Promise<void>((resolvePromise) => {
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) {
  const flag = process.argv.indexOf('--port');
  const port = Number(flag >= 0 ? process.argv[flag + 1] : (process.env.MESSAGES_SIMULATOR_PORT ?? '4660'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('porta do simulador de mensagens inválida (--port ou MESSAGES_SIMULATOR_PORT)');
  const simulator = await startMessagesSimulator({
    port,
    ...(process.env.MESSAGES_SIMULATOR_STATUS_WEBHOOK_URL ? { statusWebhookUrl: process.env.MESSAGES_SIMULATOR_STATUS_WEBHOOK_URL } : {}),
  });
  process.stdout.write(`Simulador de mensagens (SMS Zenvia, WhatsApp Meta, e-mail) em ${simulator.url} — dados SINTÉTICOS; use SMS_PROVIDER=simulador `
    + `WHATSAPP_DUNNING_PROVIDER=simulador DUNNING_EMAIL_PROVIDER=simulador MESSAGES_SIMULATOR_URL=${simulator.url}\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
