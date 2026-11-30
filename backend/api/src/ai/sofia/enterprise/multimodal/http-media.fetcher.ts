import type { SofiaEnterpriseInput } from '../sofia-enterprise.types.js';
import type { SofiaFetchedMedia, SofiaMediaFetcher } from './sofia-multimodal.types.js';
import { fetchPinnedPublicUrl } from '../../../../security/public-network-fetch.js';

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const ALLOWED_MIME_PREFIXES = ['audio/', 'image/', 'video/'];
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/json',
  'application/octet-stream',
  'text/csv',
  'text/plain',
]);

type HttpSofiaMediaFetcherOptions = {
  allowedOrigins?: string[];
  maxBytes?: number;
  timeoutMs?: number;
};

export class CompositeSofiaMediaFetcher implements SofiaMediaFetcher {
  constructor(private readonly fetchers: SofiaMediaFetcher[]) {}

  async fetch(input: SofiaEnterpriseInput): Promise<SofiaFetchedMedia | undefined> {
    for (const fetcher of this.fetchers) {
      try {
        const media = await fetcher.fetch(input);
        if (media) {
          return media;
        }
      } catch {
        continue;
      }
    }

    return undefined;
  }
}

export class HttpSofiaMediaFetcher implements SofiaMediaFetcher {
  private readonly allowedOrigins: Set<string>;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    options: HttpSofiaMediaFetcherOptions = {},
  ) {
    this.allowedOrigins = new Set(
      (options.allowedOrigins ?? [])
        .map(normalizeOrigin)
        .filter((origin): origin is string => Boolean(origin)),
    );
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async fetch(input: SofiaEnterpriseInput): Promise<SofiaFetchedMedia | undefined> {
    const media = input.message.media as (typeof input.message.media & { url?: string }) | undefined;
    const candidateUrl = media?.url ?? (media?.id && isHttpUrl(media.id) ? media.id : undefined);
    if (!candidateUrl || !isHttpUrl(candidateUrl)) {
      return undefined;
    }

    const response = await this.fetchWithPolicy(candidateUrl);
    if (!response.ok) {
      return undefined;
    }

    const mimeType = normalizeMimeType(
      media?.mimeType ?? response.headers.get('content-type') ?? 'application/octet-stream',
    );
    if (!isAllowedMimeType(mimeType)) {
      return undefined;
    }

    return {
      bytes: await readLimitedBody(response, this.maxBytes),
      mimeType,
      filename: media?.filename ?? `${input.message.messageId}.bin`,
      sourceProvider: 'http',
      mediaId: media?.id ?? candidateUrl,
    };
  }

  private async fetchWithPolicy(candidateUrl: string): Promise<Response> {
    let currentUrl = new URL(candidateUrl);

    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
      assertSafeMediaUrl(currentUrl, this.allowedOrigins);
      const response = await fetchPinnedPublicUrl(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      }, this.fetchImpl);

      if (!isRedirect(response.status)) {
        const declaredLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > this.maxBytes) {
          throw new Error('SOFIA_MEDIA_TOO_LARGE');
        }
        return response;
      }

      const location = response.headers.get('location');
      if (!location || redirectCount === MAX_REDIRECTS) {
        throw new Error('SOFIA_MEDIA_REDIRECT_REJECTED');
      }
      currentUrl = new URL(location, currentUrl);
    }

    throw new Error('SOFIA_MEDIA_REDIRECT_REJECTED');
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

function normalizeOrigin(value: string): string | undefined {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function assertSafeMediaUrl(url: URL, allowedOrigins: Set<string>): void {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('SOFIA_MEDIA_URL_PROTOCOL_REJECTED');
  }
  if (url.username || url.password) {
    throw new Error('SOFIA_MEDIA_URL_CREDENTIALS_REJECTED');
  }
  if (allowedOrigins.size > 0 && !allowedOrigins.has(url.origin)) {
    throw new Error('SOFIA_MEDIA_URL_ORIGIN_REJECTED');
  }

  // F0-B8: sem o(s) ponto(s) final(is) — `localhost.` e `cam.local.` são os mesmos hosts privados.
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/u, '');
  if (isPrivateHostname(hostname)) {
    throw new Error('SOFIA_MEDIA_URL_PRIVATE_HOST_REJECTED');
  }
}

function isPrivateHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    return true;
  }

  const ipv4 = hostname.split('.').map(Number);
  if (ipv4.length === 4 && ipv4.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
    const [a, b] = ipv4 as [number, number, number, number];
    return a === 0
      || a === 10
      || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || a >= 224;
  }

  return hostname === '::1'
    || hostname === '::'
    || hostname.startsWith('fc')
    || hostname.startsWith('fd')
    || hostname.startsWith('fe8')
    || hostname.startsWith('fe9')
    || hostname.startsWith('fea')
    || hostname.startsWith('feb');
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function normalizeMimeType(value: string): string {
  return value.split(';', 1)[0]!.trim().toLowerCase();
}

function isAllowedMimeType(value: string): boolean {
  return ALLOWED_MIME_TYPES.has(value) || ALLOWED_MIME_PREFIXES.some((prefix) => value.startsWith(prefix));
}

async function readLimitedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array();
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel('SOFIA_MEDIA_TOO_LARGE');
      throw new Error('SOFIA_MEDIA_TOO_LARGE');
    }
    chunks.push(value);
  }

  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
