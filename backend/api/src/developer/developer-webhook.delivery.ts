import { createHmac, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import { Agent, fetch as undiciFetch } from 'undici';

import { isPublicIpAddress } from '../security/ip-address-policy.js';

import type { LookupFunction } from 'node:net';

export type DeveloperWebhookDeliveryResult = {
  ok: boolean;
  status: number;
  durationMs: number;
  responseSnippet: string;
};

export class DeveloperWebhookDeliveryError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'DeveloperWebhookDeliveryError';
  }
}

/** Regras de rede de uma tentativa. O padrão é o único do produto; a exceção para servidor local só existe injetada pelo teste. */
export interface WebhookNetwork {
  protocols: readonly string[];
  isAllowed(address: string): boolean;
  resolve(hostname: string): Promise<Array<{ address: string; family: number }>>;
}

const PUBLIC_NETWORK: WebhookNetwork = {
  protocols: ['https:'],
  // Mesma regra de rede das demais chamadas de saída (security/ip-address-policy.ts).
  isAllowed: isPublicIpAddress,
  resolve: (hostname) => lookup(hostname, { all: true, verbatim: true }),
};

export interface SignedWebhookMessage {
  url: string;
  secret: string;
  event: string;
  eventId: string;
  deliveryId: string;
  /** O texto exato que é assinado e enviado. */
  body: string;
  timeoutMs: number;
  fetcher?: typeof fetch;
  network?: WebhookNetwork;
  now?: () => Date;
}

/** `sha256=` + HMAC-SHA256 de `horário.corpo` com o segredo do destino. */
export function signWebhookBody(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * F7-B5: uma tentativa. O endereço é resolvido e conferido AQUI, a cada chamada, e a conexão vai para o endereço conferido: não há segunda
 * consulta de nome para o DNS mudar no meio, nem o endereço guardado por 15 minutos de `fetchPinnedPublicUrl`. O tempo limite cobre a
 * consulta de nome, a conexão e a leitura da resposta. Redirecionamento não é seguido.
 */
export async function sendSignedWebhook(input: SignedWebhookMessage): Promise<DeveloperWebhookDeliveryResult> {
  const network = input.network ?? PUBLIC_NETWORK;
  const url = new URL(input.url);
  if (!network.protocols.includes(url.protocol) || url.username || url.password) {
    throw new DeveloperWebhookDeliveryError('DEVELOPER_WEBHOOK_URL_INVALID', 'Webhook delivery requires HTTPS.');
  }
  const timestamp = (input.now?.() ?? new Date()).toISOString();
  const startedAt = performance.now();
  const timeoutSignal = AbortSignal.timeout(input.timeoutMs);
  let agent: Agent | undefined;

  try {
    const address = await withSignal(checkedAddress(url.hostname, network), timeoutSignal);
    const init = {
      method: 'POST',
      redirect: 'manual' as const,
      signal: timeoutSignal,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'DZ23-Webhook/1.0',
        'x-dz23-event': input.event,
        'x-dz23-event-id': input.eventId,
        'x-dz23-delivery-id': input.deliveryId,
        'x-dz23-timestamp': timestamp,
        'x-dz23-signature': signWebhookBody(input.secret, timestamp, input.body),
      },
      body: input.body,
    };
    let response: BoundedResponse;
    if (input.fetcher) {
      response = await input.fetcher(url, init);
    } else {
      agent = pinnedAgent(address);
      response = await undiciFetch(url, { ...init, dispatcher: agent });
    }
    const responseText = await readBoundedResponseText(response);
    return {
      ok: response.ok,
      status: response.status,
      durationMs: Math.max(Math.round(performance.now() - startedAt), 0),
      responseSnippet: sanitizeSnippet(responseText),
    };
  } catch (error) {
    if (error instanceof DeveloperWebhookDeliveryError) throw error;
    return {
      ok: false,
      status: 0,
      durationMs: Math.max(Math.round(performance.now() - startedAt), 0),
      responseSnippet: timeoutSignal.aborted
        ? 'delivery_timeout'
        : 'delivery_failed',
    };
  } finally {
    void agent?.destroy().catch(() => undefined);
  }
}

const nativeFetch = globalThis.fetch;

/** O envio manual das rotas do portal (teste e disparo), pela mesma porta. */
export async function deliverDeveloperWebhook(input: {
  url: string;
  secret: string;
  event: string;
  payload: unknown;
  timeoutMs: number;
  deliveryId?: string;
  fetcher?: typeof fetch;
  resolveHost?: typeof lookup;
  now?: () => Date;
}): Promise<DeveloperWebhookDeliveryResult> {
  const { resolveHost } = input;
  const fetcher = input.fetcher ?? (globalThis.fetch === nativeFetch ? undefined : globalThis.fetch);
  const payloadId = (input.payload as { id?: unknown } | null)?.id;
  const deliveryId = input.deliveryId ?? randomUUID();
  return sendSignedWebhook({
    url: input.url,
    secret: input.secret,
    event: input.event,
    eventId: typeof payloadId === 'string' ? payloadId : deliveryId,
    deliveryId,
    body: JSON.stringify(input.payload),
    timeoutMs: input.timeoutMs,
    ...(fetcher ? { fetcher } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(resolveHost ? { network: { ...PUBLIC_NETWORK, resolve: (hostname: string) => resolveHost(hostname, { all: true, verbatim: true }) } } : {}),
  });
}

type CheckedAddress = { address: string; family: number };

async function checkedAddress(hostname: string, network: WebhookNetwork): Promise<CheckedAddress> {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
  if (normalized === 'localhost' || normalized.endsWith('.localhost') || normalized === 'metadata.google.internal') {
    throw blockedDestination();
  }
  const addresses = isIP(normalized)
    ? [{ address: normalized, family: isIP(normalized) }]
    : await network.resolve(normalized);
  const selected = addresses.find(({ family }) => family === 4) ?? addresses[0];
  if (!selected || addresses.some(({ address }) => !network.isAllowed(address))) {
    throw blockedDestination();
  }
  return selected;
}

/** Conexão que só sabe ir ao endereço conferido; o nome continua valendo para o certificado e o cabeçalho Host. */
function pinnedAgent(selected: CheckedAddress): Agent {
  const pinned: LookupFunction = (_hostname, options, callback) => {
    if (options.all) callback(null, [selected]);
    else callback(null, selected.address, selected.family);
  };
  return new Agent({ connect: { lookup: pinned } });
}

function withSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('delivery_timeout'));
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

interface BoundedResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: { cancel(): Promise<void>; getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>; cancel(): Promise<void>; releaseLock(): void } } | null;
}
const maxResponseBodyBytes = 8 * 1024;

async function readBoundedResponseText(response: BoundedResponse): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxResponseBodyBytes) {
    await response.body?.cancel().catch(() => undefined);
    return 'response_body_too_large';
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > maxResponseBodyBytes) {
        await reader.cancel().catch(() => undefined);
        return `${text} response_body_truncated`;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function blockedDestination(): DeveloperWebhookDeliveryError {
  return new DeveloperWebhookDeliveryError('DEVELOPER_WEBHOOK_DESTINATION_BLOCKED', 'Webhook destination is not publicly routable.');
}

function sanitizeSnippet(value: string): string {
  const printable = [...value].map((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? ' ' : character;
  }).join('');
  return printable.replace(/\s+/gu, ' ').trim().slice(0, 500);
}
