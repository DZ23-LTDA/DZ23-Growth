// F1-J2 — provedores externos FALSOS do cadastro (Stripe e Resend) para o teste de primeiro uso.
//
// O cadastro do DZ23 é o teste grátis do checkout público: o backend cria a sessão no Stripe, o
// Stripe chama o webhook assinado, o backend provisiona a conta e manda o e-mail de primeiro
// acesso pelo Resend. Nada disso pode sair da máquina, então:
//   - https (backend → "api.stripe.com" e "api.resend.com", redirecionados pelo
//     backend-network-guard.mjs): API mínima do Stripe (criar sessão, ler assinatura) e do Resend
//     (guardar o e-mail numa caixa local);
//   - http (navegador): a "página do Stripe" de teste, que conclui a sessão sem cartão, chama o
//     webhook do backend com a assinatura HMAC do segredo de teste e volta ao success_url; e a
//     caixa de e-mail local, que o teste lê para abrir o link de primeiro acesso.
// Os segredos são os do backend local, gerados a cada execução pelo first-use-stack.mjs.
import { createHmac, randomBytes } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

import { handleCnpjRequest } from './cnpj-stub.mjs';

const sessions = new Map();
const subscriptions = new Map();
const mailbox = [];

function id(prefix) {
  return `${prefix}_test_${randomBytes(12).toString('hex')}`;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

/** Corpo form-urlencoded do SDK do Stripe → objeto (só um nível de colchetes, o que a sessão usa). */
const CHAVE_SEGURA = /^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_]+$/u;
function parseStripeForm(raw) {
  // Map em vez de objeto: o nome da chave vem do pedido e não pode virar propriedade arbitrária.
  const result = new Map();
  for (const [key, value] of new URLSearchParams(raw)) {
    const match = /^([^[]+)\[([^\]]+)\](.*)$/u.exec(key);
    if (!match) {
      if (CHAVE_SEGURA.test(key)) result.set(key, value);
      continue;
    }
    const [, outer, inner, rawRest] = match;
    const rest = rawRest.replace(/^\[|\]$/gu, '');
    if (!CHAVE_SEGURA.test(outer) || !CHAVE_SEGURA.test(inner) || (rest && !CHAVE_SEGURA.test(rest))) continue;
    if (!(result.get(outer) instanceof Map)) result.set(outer, new Map());
    const nivel = result.get(outer);
    if (rest) {
      if (!(nivel.get(inner) instanceof Map)) nivel.set(inner, new Map());
      nivel.get(inner).set(rest, value);
    } else {
      nivel.set(inner, value);
    }
  }
  return paraObjeto(result);
}

function paraObjeto(mapa) {
  return Object.fromEntries([...mapa].map(([chave, valor]) => [chave, valor instanceof Map ? paraObjeto(valor) : valor]));
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const TRIAL_SECONDS = 14 * 24 * 60 * 60;

/** `paidDays`: assinatura já paga por esse prazo, em vez do teste grátis. */
function subscriptionObject(subscription, paidDays) {
  const end = subscription.start + (paidDays ? paidDays * 24 * 60 * 60 : TRIAL_SECONDS);
  return {
    id: subscription.id,
    object: 'subscription',
    status: paidDays ? 'active' : 'trialing',
    customer: subscription.customer,
    cancel_at_period_end: false,
    trial_start: paidDays ? null : subscription.start,
    trial_end: paidDays ? null : end,
    metadata: subscription.metadata,
    items: {
      object: 'list',
      data: [{ id: subscription.itemId, object: 'subscription_item', current_period_start: subscription.start, current_period_end: end }],
    },
  };
}

/** API do Stripe e do Resend (https, só o backend chega aqui). */
async function handleProviderApi(request, response, options) {
  const url = new URL(request.url ?? '/', 'https://127.0.0.1');
  if (handleCnpjRequest(request, response)) return;

  if (request.method === 'POST' && url.pathname === '/v1/checkout/sessions') {
    const form = parseStripeForm(await readBody(request));
    const sessionId = id('cs');
    const session = {
      id: sessionId,
      object: 'checkout.session',
      mode: form.mode ?? 'subscription',
      status: 'open',
      payment_status: 'unpaid',
      customer_email: form.customer_email ?? null,
      success_url: form.success_url,
      cancel_url: form.cancel_url,
      metadata: form.metadata ?? {},
      subscriptionMetadata: form.subscription_data?.metadata ?? form.metadata ?? {},
      url: `${options.browserBaseUrl}/checkout/${sessionId}`,
    };
    sessions.set(sessionId, session);
    const { subscriptionMetadata: _ignored, ...publicSession } = session;
    json(response, 200, publicSession);
    return;
  }

  const subscriptionMatch = /^\/v1\/subscriptions\/([^/]+)$/u.exec(url.pathname);
  if (request.method === 'GET' && subscriptionMatch) {
    const subscription = subscriptions.get(decodeURIComponent(subscriptionMatch[1]));
    if (!subscription) {
      json(response, 404, { error: { type: 'invalid_request_error', message: 'No such subscription' } });
      return;
    }
    json(response, 200, subscriptionObject(subscription, options.paidDays));
    return;
  }

  if (request.method === 'POST' && url.pathname === '/emails') {
    const body = JSON.parse((await readBody(request)) || '{}');
    const message = { id: id('email'), to: Array.isArray(body.to) ? body.to : [body.to], subject: body.subject, text: body.text, at: new Date().toISOString() };
    mailbox.push(message);
    json(response, 200, { id: message.id });
    return;
  }

  json(response, 404, { error: { type: 'invalid_request_error', message: `stub: ${request.method} ${url.pathname} não existe` } });
}

function checkoutPage(session) {
  const email = String(session.customer_email ?? '').replace(/[<>&"]/gu, '');
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stripe (teste local)</title></head>
<body style="font-family:sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem">
<h1>Pagamento de teste (local)</h1>
<p>Conta: ${email}</p><p>14 dias grátis, sem cartão.</p>
<form method="post" action="/checkout/${session.id}/complete"><button type="submit">Começar teste grátis</button></form>
</body></html>`;
}

/** Conclui a sessão: cria cliente e assinatura em teste e entrega o webhook assinado. */
async function completeCheckout(session, options) {
  const customer = id('cus');
  const subscription = { id: id('sub'), itemId: id('si'), customer, start: nowSeconds(), metadata: session.subscriptionMetadata };
  subscriptions.set(subscription.id, subscription);
  session.status = 'complete';
  session.payment_status = 'no_payment_required';
  const event = {
    id: id('evt'),
    object: 'event',
    type: 'checkout.session.completed',
    created: nowSeconds(),
    livemode: false,
    data: {
      object: {
        id: session.id,
        object: 'checkout.session',
        mode: session.mode,
        status: session.status,
        payment_status: session.payment_status,
        customer,
        subscription: subscription.id,
        customer_email: session.customer_email,
        metadata: session.metadata,
      },
    },
  };
  const payload = JSON.stringify(event);
  const timestamp = nowSeconds();
  const signature = createHmac('sha256', options.stripeWebhookSecret).update(`${timestamp}.${payload}`).digest('hex');
  const delivery = await fetch(`${options.apiBaseUrl}/api/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${timestamp},v1=${signature}` },
    body: payload,
  });
  const text = await delivery.text();
  if (!delivery.ok) throw new Error(`webhook recusado: HTTP ${delivery.status} ${text.slice(0, 300)}`);
}

/** Página do Stripe e caixa de e-mail (http, para o navegador e o teste). */
async function handleBrowser(request, response, options) {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const pageMatch = /^\/checkout\/([^/]+)$/u.exec(url.pathname);
  const completeMatch = /^\/checkout\/([^/]+)\/complete$/u.exec(url.pathname);

  if (request.method === 'GET' && pageMatch) {
    const session = sessions.get(pageMatch[1]);
    if (!session) return json(response, 404, { error: 'sessão desconhecida' });
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(checkoutPage(session));
    return;
  }

  if (request.method === 'POST' && completeMatch) {
    const session = sessions.get(completeMatch[1]);
    if (!session) return json(response, 404, { error: 'sessão desconhecida' });
    try {
      if (session.status !== 'complete') await completeCheckout(session, options);
    } catch (error) {
      console.error('[stub] falha ao concluir o checkout simulado:', error);
      response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('falha ao concluir o checkout simulado (detalhes no log do stub)');
      return;
    }
    response.writeHead(303, { location: String(session.success_url).replace('{CHECKOUT_SESSION_ID}', session.id) });
    response.end();
    return;
  }

  if (request.method === 'GET' && url.pathname === '/mailbox') {
    const to = (url.searchParams.get('to') ?? '').toLowerCase();
    return json(response, 200, mailbox.filter((message) => message.to.some((address) => String(address).toLowerCase() === to)));
  }

  if (request.method === 'GET' && url.pathname === '/health') return json(response, 200, { ok: true });
  return json(response, 404, { error: 'rota desconhecida no stub' });
}

export async function startProviderStubs({ httpsPort, httpPort, key, cert, apiBaseUrl, stripeWebhookSecret, browserHost = 'localhost', paidDays }) {
  const options = { apiBaseUrl, stripeWebhookSecret, paidDays, browserBaseUrl: `http://${browserHost}:${httpPort}` };
  const onError = (response, error) => {
    console.error('[stub] erro interno:', error);
    if (!response.headersSent) json(response, 500, { error: 'erro interno no stub (detalhes no log)' });
  };
  const api = createHttpsServer({ key, cert }, (request, response) => {
    handleProviderApi(request, response, options).catch((error) => onError(response, error));
  });
  const browser = createHttpServer((request, response) => {
    handleBrowser(request, response, options).catch((error) => onError(response, error));
  });
  await new Promise((resolve) => api.listen(httpsPort, '127.0.0.1', resolve));
  await new Promise((resolve) => browser.listen(httpPort, '127.0.0.1', resolve));
  return { api, browser, close: () => Promise.all([new Promise((r) => api.close(r)), new Promise((r) => browser.close(r))]) };
}
