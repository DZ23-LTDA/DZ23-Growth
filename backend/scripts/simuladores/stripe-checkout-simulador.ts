/**
 * F3-E4: simulador LOCAL do Stripe Checkout em conta conectada, nos MESMOS caminhos e formatos da API do
 * Stripe usados pelo adaptador `payments/stripe-card` (conferidos em 2026-12-02 na referência pública
 * https://docs.stripe.com/api/checkout/sessions/create):
 *
 *   POST /v1/checkout/sessions             corpo application/x-www-form-urlencoded; `Authorization: Bearer sk_…`;
 *                                          `Stripe-Account: acct_…` (conta conectada); `Idempotency-Key`
 *   GET  /v1/checkout/sessions/{id}
 *   POST /v1/checkout/sessions/{id}/expire (sessão aberta → expired; já concluída → 400 como o Stripe)
 *   GET  /v1/accounts/{id}                 (teste de saúde)
 *   erro → { "error": { "type", "code"?, "message" } } com 400/401/404 como o Stripe
 *
 * A sessão é da conta conectada que a criou: outra conta recebe 404 (como no Stripe). Mesma
 * `Idempotency-Key` com o mesmo corpo devolve a mesma sessão; com outro corpo → 400 `idempotency_error`.
 *
 * Extras só do simulador:
 *   POST /__sim/sessions/{id}/pagar      marca paga e dispara `checkout.session.completed` assinado
 *                                        (`Stripe-Signature: t=…,v1=…`, HMAC-SHA256 com o segredo do webhook)
 *   POST /__sim/sessions/{id}/reembolsar dispara `charge.refunded` assinado; como no Stripe, a cobrança só
 *                                        traz o id do PaymentIntent e o metadata dele (`payment_intent_data[metadata]`),
 *                                        nunca o id da sessão do Checkout
 *   descrição terminando em "falha" → 503; em "lento" → 12 s de atraso; `failNext`, `setDelay`,
 *   `breakNextBody` para o teste de contrato.
 * O evento é entregue por POST em `webhookUrl` (se houver) e devolvido no corpo da resposta.
 * Escuta só em 127.0.0.1. Dados SINTÉTICOS. Nunca usado em produção (o ambiente recusa
 * PAYMENT_CARD_PROVIDER=simulador em produção).
 *
 * Uso: npm --prefix backend run simulador:stripe-cartao (porta STRIPE_CARD_SIMULATOR_PORT, padrão 4650),
 * depois PAYMENT_CARD_PROVIDER=simulador STRIPE_CARD_SIMULATOR_URL=http://127.0.0.1:4650 no backend local.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type StripeSimulatorRequest = {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  form: Record<string, string>;
};

type SimulatedSession = {
  id: string;
  account: string;
  status: 'open' | 'complete' | 'expired';
  paymentStatus: 'unpaid' | 'paid';
  amountTotal: number;
  currency: string;
  clientReferenceId: string | null;
  metadata: Record<string, string>;
  /** `payment_intent_data[metadata][…]`: vai para o PaymentIntent e para a cobrança dele. */
  paymentIntentMetadata: Record<string, string>;
  expiresAt: number;
  created: number;
  paymentIntentId: string;
  description: string;
};

export interface StripeCheckoutSimulator {
  url: string;
  readonly requests: readonly StripeSimulatorRequest[];
  /** Quantas sessões existem para o `metadata[chargeId]` (prova de idempotência). */
  sessionCount(chargeId: string): number;
  setDelay(ms: number): void;
  failNext(status: number): void;
  /** O próximo pedido à API recebe 200 com corpo que não é JSON. */
  breakNextBody(): void;
  close(): Promise<void>;
}

export interface StripeCheckoutSimulatorOptions {
  port?: number;
  host?: string;
  /** Chave aceita no `Authorization: Bearer`. Padrão: qualquer `sk_test_…`. */
  apiKey?: string;
  /** Segredo do endpoint de Connect (`whsec_…`) usado para assinar os eventos. */
  webhookSecret?: string;
  /** Para onde entregar os eventos assinados (opcional). */
  webhookUrl?: string;
}

const MAX_DELAY_MS = 30_000;
const SLOW_MS = 12_000;
const MAX_BODY_BYTES = 64 * 1024;

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'request-id': `req_${randomBytes(6).toString('hex')}` });
  response.end(text);
}

function stripeError(response: ServerResponse, status: number, type: string, message: string, code?: string): void {
  send(response, status, { error: { type, ...(code ? { code } : {}), message } });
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

function sessionObject(session: SimulatedSession, baseUrl: string): Record<string, unknown> {
  return {
    id: session.id,
    object: 'checkout.session',
    mode: 'payment',
    status: session.status,
    payment_status: session.paymentStatus,
    amount_total: session.amountTotal,
    currency: session.currency,
    client_reference_id: session.clientReferenceId,
    metadata: session.metadata,
    created: session.created,
    expires_at: session.expiresAt,
    livemode: false,
    payment_intent: session.paymentStatus === 'paid' ? session.paymentIntentId : null,
    url: session.status === 'open' ? `${baseUrl}/c/pay/${session.id}` : null,
  };
}

export function signStripePayload(body: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export async function startStripeCheckoutSimulator(options: StripeCheckoutSimulatorOptions = {}): Promise<StripeCheckoutSimulator> {
  const host = options.host ?? '127.0.0.1';
  const requests: StripeSimulatorRequest[] = [];
  const sessions = new Map<string, SimulatedSession>();
  const idempotency = new Map<string, { hash: string; sessionId: string }>();
  let delayMs = 0;
  let failStatus: number | null = null;
  let breakBody = false;
  let baseUrl = '';

  const authorized = (request: IncomingMessage): boolean => {
    const header = request.headers.authorization ?? '';
    const key = header.startsWith('Bearer ') ? header.slice(7) : '';
    return options.apiKey ? key === options.apiKey : key.startsWith('sk_test_');
  };

  const deliver = async (type: string, object: Record<string, unknown>, account: string): Promise<{ eventId: string; body: string; signature: string }> => {
    const eventId = `evt_${randomBytes(12).toString('hex')}`;
    const body = JSON.stringify({ id: eventId, object: 'event', api_version: '2026-11-18', type, account, created: Math.floor(Date.now() / 1000), livemode: false, data: { object } });
    const signature = signStripePayload(body, options.webhookSecret ?? 'whsec_simulador');
    if (options.webhookUrl) {
      await fetch(options.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body }).catch(() => undefined);
    }
    return { eventId, body, signature };
  };

  const handleSim = async (path: string, response: ServerResponse): Promise<void> => {
    const match = /^\/__sim\/sessions\/([^/]+)\/(pagar|reembolsar)$/u.exec(path);
    const session = match ? sessions.get(decodeURIComponent(match[1]!)) : undefined;
    if (!match || !session) {
      send(response, 404, { erro: 'sessão desconhecida' });
      return;
    }
    if (match[2] === 'pagar') {
      if (session.status !== 'open') {
        send(response, 409, { erro: 'sessão não está aberta' });
        return;
      }
      session.status = 'complete';
      session.paymentStatus = 'paid';
      send(response, 200, await deliver('checkout.session.completed', sessionObject(session, baseUrl), session.account));
      return;
    }
    if (session.paymentStatus !== 'paid') {
      send(response, 409, { erro: 'sessão não foi paga' });
      return;
    }
    send(response, 200, await deliver('charge.refunded', {
      id: `ch_${randomBytes(8).toString('hex')}`,
      object: 'charge',
      amount: session.amountTotal,
      amount_refunded: session.amountTotal,
      currency: session.currency,
      payment_intent: session.paymentIntentId,
      refunded: true,
      metadata: { ...session.paymentIntentMetadata },
    }, session.account));
  };

  const handleApi = async (request: IncomingMessage, path: string, form: Record<string, string>, response: ServerResponse): Promise<void> => {
    if (!authorized(request)) {
      stripeError(response, 401, 'invalid_request_error', 'Invalid API Key provided.');
      return;
    }
    const account = typeof request.headers['stripe-account'] === 'string' ? request.headers['stripe-account'] : '';

    const accountMatch = /^\/v1\/accounts\/([^/]+)$/u.exec(path);
    if (request.method === 'GET' && accountMatch) {
      send(response, 200, { id: accountMatch[1], object: 'account', charges_enabled: true, payouts_enabled: true, country: 'BR', default_currency: 'brl' });
      return;
    }

    if (!account.startsWith('acct_')) {
      stripeError(response, 400, 'invalid_request_error', 'This simulator only serves connected accounts (Stripe-Account header).');
      return;
    }

    if (request.method === 'POST' && path === '/v1/checkout/sessions') {
      const key = request.headers['idempotency-key'];
      const hash = createHash('sha256').update(JSON.stringify(Object.entries(form).sort())).digest('hex');
      if (typeof key === 'string') {
        const previous = idempotency.get(`${account}:${key}`);
        if (previous) {
          if (previous.hash !== hash) {
            stripeError(response, 400, 'idempotency_error', 'Keys for idempotent requests can only be used with the same parameters they were first used with.');
            return;
          }
          send(response, 200, sessionObject(sessions.get(previous.sessionId)!, baseUrl));
          return;
        }
      }
      const amount = Number(form['line_items[0][price_data][unit_amount]']);
      const currency = form['line_items[0][price_data][currency]'];
      if (form.mode !== 'payment' || !Number.isInteger(amount) || amount < 1 || !currency) {
        stripeError(response, 400, 'invalid_request_error', 'Missing required param: line_items[0][price_data].', 'parameter_missing');
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const expiresAt = form.expires_at ? Number(form.expires_at) : now + 24 * 3600;
      if (!Number.isInteger(expiresAt) || expiresAt < now + 30 * 60 - 5 || expiresAt > now + 24 * 3600 + 5) {
        stripeError(response, 400, 'invalid_request_error', 'The `expires_at` timestamp must be between 30 minutes and 24 hours from Checkout Session creation.', 'parameter_invalid_integer');
        return;
      }
      const metadata: Record<string, string> = {};
      const paymentIntentMetadata: Record<string, string> = {};
      for (const [name, value] of Object.entries(form)) {
        const meta = /^metadata\[(.+)\]$/u.exec(name);
        if (meta) metadata[meta[1]!] = value;
        const intentMeta = /^payment_intent_data\[metadata\]\[(.+)\]$/u.exec(name);
        if (intentMeta) paymentIntentMetadata[intentMeta[1]!] = value;
      }
      const session: SimulatedSession = {
        id: `cs_test_${randomBytes(16).toString('hex')}`,
        account,
        status: 'open',
        paymentStatus: 'unpaid',
        amountTotal: amount,
        currency,
        clientReferenceId: form.client_reference_id ?? null,
        metadata,
        paymentIntentMetadata,
        expiresAt,
        created: now,
        paymentIntentId: `pi_${randomBytes(12).toString('hex')}`,
        description: form['line_items[0][price_data][product_data][name]'] ?? '',
      };
      sessions.set(session.id, session);
      if (typeof key === 'string') idempotency.set(`${account}:${key}`, { hash, sessionId: session.id });
      send(response, 200, sessionObject(session, baseUrl));
      return;
    }

    const sessionMatch = /^\/v1\/checkout\/sessions\/([^/]+)(\/expire)?$/u.exec(path);
    const session = sessionMatch ? sessions.get(decodeURIComponent(sessionMatch[1]!)) : undefined;
    if (!sessionMatch || !session || session.account !== account) {
      stripeError(response, 404, 'invalid_request_error', `No such checkout.session: '${sessionMatch?.[1] ?? ''}'`, 'resource_missing');
      return;
    }
    if (request.method === 'GET' && !sessionMatch[2]) {
      send(response, 200, sessionObject(session, baseUrl));
      return;
    }
    if (request.method === 'POST' && sessionMatch[2]) {
      if (session.status !== 'open') {
        stripeError(response, 400, 'invalid_request_error', 'Only Checkout Sessions with a status in ["open"] can be expired.', 'checkout_session_unexpirable');
        return;
      }
      session.status = 'expired';
      void deliver('checkout.session.expired', sessionObject(session, baseUrl), session.account);
      send(response, 200, sessionObject(session, baseUrl));
      return;
    }
    stripeError(response, 404, 'invalid_request_error', 'Unrecognized request URL.');
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://simulador.local');
    let raw: string;
    try {
      raw = await readBody(request);
    } catch {
      stripeError(response, 413, 'invalid_request_error', 'Request too large.');
      return;
    }
    const form = Object.fromEntries(new URLSearchParams(raw).entries());
    const headers: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(request.headers)) headers[name] = Array.isArray(value) ? value.join(',') : value;
    requests.push({ method: request.method ?? 'GET', path: url.pathname, headers, form });

    if (url.pathname.startsWith('/__sim/')) {
      await handleSim(url.pathname, response);
      return;
    }

    const description = form['line_items[0][price_data][product_data][name]'] ?? '';
    const wait = delayMs + (description.endsWith('lento') ? SLOW_MS : 0);
    const respond = async (): Promise<void> => {
      if (response.destroyed) return;
      if (failStatus !== null) {
        const status = failStatus;
        failStatus = null;
        stripeError(response, status, 'api_error', 'Falha simulada.');
        return;
      }
      if (breakBody) {
        breakBody = false;
        response.writeHead(200, { 'content-type': 'application/json' }).end('<html>não é json</html>');
        return;
      }
      if (description.endsWith('falha')) {
        stripeError(response, 503, 'api_error', 'Falha simulada.');
        return;
      }
      await handleApi(request, url.pathname, form, response);
    };
    if (wait > 0) {
      const timer = setTimeout(() => void respond(), wait);
      response.on('close', () => clearTimeout(timer));
    } else {
      await respond();
    }
  };

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) stripeError(response, 500, 'api_error', 'Erro interno do simulador.');
    });
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  const hostForUrl = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  baseUrl = `http://${hostForUrl}:${address.port}`;

  return {
    url: baseUrl,
    requests,
    sessionCount(chargeId: string) {
      return [...sessions.values()].filter((session) => session.metadata.chargeId === chargeId).length;
    },
    setDelay(ms: number) {
      delayMs = Math.min(Math.max(ms, 0), MAX_DELAY_MS);
    },
    failNext(status: number) {
      failStatus = status;
    },
    breakNextBody() {
      breakBody = true;
    },
    close: () => new Promise<void>((resolvePromise) => {
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) {
  const port = Number(process.env.STRIPE_CARD_SIMULATOR_PORT ?? '4650');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('STRIPE_CARD_SIMULATOR_PORT inválida');
  const simulator = await startStripeCheckoutSimulator({
    port,
    ...(process.env.STRIPE_CARD_SIMULATOR_WEBHOOK_SECRET ? { webhookSecret: process.env.STRIPE_CARD_SIMULATOR_WEBHOOK_SECRET } : {}),
    ...(process.env.STRIPE_CARD_SIMULATOR_WEBHOOK_URL ? { webhookUrl: process.env.STRIPE_CARD_SIMULATOR_WEBHOOK_URL } : {}),
  });
  process.stdout.write(`Simulador do Stripe Checkout (conta conectada) em ${simulator.url} — dados SINTÉTICOS; use PAYMENT_CARD_PROVIDER=simulador STRIPE_CARD_SIMULATOR_URL=${simulator.url}\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
