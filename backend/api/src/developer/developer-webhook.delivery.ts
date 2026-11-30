import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { fetchPinnedPublicUrl } from '../security/public-network-fetch.js';
import { isPublicIpAddress } from '../security/ip-address-policy.js';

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

export async function deliverDeveloperWebhook(input: {
  url: string;
  secret: string;
  event: string;
  payload: unknown;
  timeoutMs: number;
  fetcher?: typeof fetch;
  resolveHost?: typeof lookup;
  now?: () => Date;
}): Promise<DeveloperWebhookDeliveryResult> {
  const url = new URL(input.url);
  if (url.protocol !== 'https:') {
    throw new DeveloperWebhookDeliveryError('DEVELOPER_WEBHOOK_URL_INVALID', 'Webhook delivery requires HTTPS.');
  }
  await assertPublicDestination(url.hostname, input.resolveHost ?? lookup);
  const body = JSON.stringify(input.payload);
  const timestamp = (input.now?.() ?? new Date()).toISOString();
  const signature = createHmac('sha256', input.secret).update(`${timestamp}.${body}`).digest('hex');
  const startedAt = performance.now();
  const timeoutSignal = AbortSignal.timeout(input.timeoutMs);

  try {
    const response = await fetchPinnedPublicUrl(url, {
      method: 'POST',
      redirect: 'manual',
      signal: timeoutSignal,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'DZ23-Webhook/1.0',
        'x-dz23-event': input.event,
        'x-dz23-timestamp': timestamp,
        'x-dz23-signature': `sha256=${signature}`,
      },
      body,
    }, input.fetcher ?? globalThis.fetch);
    const responseText = await readBoundedResponseText(response);
    return {
      ok: response.ok,
      status: response.status,
      durationMs: Math.max(Math.round(performance.now() - startedAt), 0),
      responseSnippet: sanitizeSnippet(responseText),
    };
  } catch {
    return {
      ok: false,
      status: 0,
      durationMs: Math.max(Math.round(performance.now() - startedAt), 0),
      responseSnippet: timeoutSignal.aborted
        ? 'delivery_timeout'
        : 'delivery_failed',
    };
  }
}

const maxResponseBodyBytes = 8 * 1024;

async function readBoundedResponseText(response: Response): Promise<string> {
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

async function assertPublicDestination(hostname: string, resolver: typeof lookup): Promise<void> {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
  if (normalized === 'localhost' || normalized.endsWith('.localhost') || normalized === 'metadata.google.internal') {
    throw blockedDestination();
  }
  const addresses = isIP(normalized)
    ? [{ address: normalized, family: isIP(normalized) }]
    : await resolver(normalized, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw blockedDestination();
  }
}

// Mesma regra de rede das demais chamadas de saída (security/ip-address-policy.ts).
function isPrivateAddress(address: string): boolean {
  return !isPublicIpAddress(address);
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
