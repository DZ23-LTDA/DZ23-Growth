import { createHash } from 'node:crypto';

import { BoundedRotationVerifierAdapter, hashRotationVerifierAccount } from './rotation-verifier.runtime.js';

import type { RotationVerifierContext, RotationVerifierProbeEvidence } from './rotation-verifier.contracts.js';

export class QdrantRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'qdrant-provider';
  readonly scope = 'qdrant' as const;
  readonly componentKeys = ['QDRANT_API_KEY'] as const;
  readonly providerAccountHash: string;

  private readonly baseUrl: URL;

  constructor(
    private readonly apiKey: string,
    baseUrl: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    super();
    this.baseUrl = safeQdrantUrl(baseUrl);
    if (!/^\S{16,4096}$/u.test(apiKey)) throw new Error('QDRANT_API_KEY_INVALID');
    this.providerAccountHash = hashRotationVerifierAccount(this.baseUrl.origin);
  }

  protected async probe(signal: AbortSignal, _context: RotationVerifierContext): Promise<RotationVerifierProbeEvidence> {
    const response = await this.fetcher(new URL('/collections', this.baseUrl), {
      method: 'GET',
      headers: { accept: 'application/json', 'api-key': this.apiKey },
      redirect: 'error',
      signal,
    });
    const body = await boundedJson(response);
    if (!response.ok) throw new Error('QDRANT_API_KEY_REJECTED');
    return {
      code: 'QDRANT_API_KEY_VERIFIED',
      evidenceMaterialHash: createHash('sha256').update(body).digest('hex'),
    };
  }
}

function safeQdrantUrl(value: string): URL {
  const url = new URL(value);
  const dockerServiceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && dockerServiceName))
    || url.username || url.password || url.search || url.hash) {
    throw new Error('QDRANT_URL_INVALID');
  }
  return url;
}

async function boundedJson(response: Response): Promise<string> {
  const length = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(length) && length > 65_536) throw new Error('QDRANT_RESPONSE_TOO_LARGE');
  if (!(response.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) throw new Error('QDRANT_RESPONSE_INVALID');
  const raw = await response.text();
  if (Buffer.byteLength(raw, 'utf8') > 65_536) throw new Error('QDRANT_RESPONSE_TOO_LARGE');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') throw new Error('QDRANT_RESPONSE_INVALID');
  return raw;
}
