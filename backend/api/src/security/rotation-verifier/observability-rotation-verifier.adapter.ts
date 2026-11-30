import { createHash } from 'node:crypto';

import { BoundedRotationVerifierAdapter, hashRotationVerifierAccount } from './rotation-verifier.runtime.js';

import type { RotationVerifierContext, RotationVerifierProbeEvidence } from './rotation-verifier.contracts.js';

export class ObservabilityRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'observability-providers';
  readonly scope = 'observability' as const;
  readonly componentKeys: readonly ('GRAFANA_API_TOKEN' | 'SENTRY_AUTH_TOKEN')[];
  readonly providerAccountHash: string;
  private readonly grafanaUrl?: URL;

  constructor(
    private readonly config: { grafanaUrl?: string; grafanaToken?: string; sentryAuthToken?: string },
    private readonly fetcher: typeof fetch = fetch,
  ) {
    super();
    const components: Array<'GRAFANA_API_TOKEN' | 'SENTRY_AUTH_TOKEN'> = [];
    if (config.grafanaToken?.trim()) {
      if (!config.grafanaUrl?.trim()) throw new Error('GRAFANA_URL_REQUIRED');
      this.grafanaUrl = safeHttpsUrl(config.grafanaUrl, 'GRAFANA_URL_INVALID');
      if (!/^\S{16,4096}$/u.test(config.grafanaToken)) throw new Error('GRAFANA_API_TOKEN_INVALID');
      components.push('GRAFANA_API_TOKEN');
    }
    if (config.sentryAuthToken?.trim()) {
      if (!/^\S{16,4096}$/u.test(config.sentryAuthToken)) throw new Error('SENTRY_AUTH_TOKEN_INVALID');
      components.push('SENTRY_AUTH_TOKEN');
    }
    if (components.length === 0) throw new Error('OBSERVABILITY_CREDENTIALS_REQUIRED');
    this.componentKeys = components;
    this.providerAccountHash = hashRotationVerifierAccount(`observability:${components.join(',')}`);
  }

  protected async probe(signal: AbortSignal, _context: RotationVerifierContext): Promise<RotationVerifierProbeEvidence> {
    const evidence: Array<{ component: string; bodySha256: string }> = [];
    if (this.grafanaUrl && this.config.grafanaToken) {
      const response = await this.fetcher(new URL('/api/org', this.grafanaUrl), {
        method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${this.config.grafanaToken}` }, redirect: 'error', signal,
      });
      if (!response.ok) throw new Error('GRAFANA_API_TOKEN_REJECTED');
      evidence.push({ component: 'GRAFANA_API_TOKEN', bodySha256: createHash('sha256').update(await boundedJson(response, 'GRAFANA')).digest('hex') });
    }
    if (this.config.sentryAuthToken) {
      const response = await this.fetcher('https://sentry.io/api/0/organizations/', {
        method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${this.config.sentryAuthToken}` }, redirect: 'error', signal,
      });
      if (!response.ok) throw new Error('SENTRY_AUTH_TOKEN_REJECTED');
      evidence.push({ component: 'SENTRY_AUTH_TOKEN', bodySha256: createHash('sha256').update(await boundedJson(response, 'SENTRY')).digest('hex') });
    }
    return {
      code: 'OBSERVABILITY_CREDENTIALS_VERIFIED',
      evidenceMaterialHash: createHash('sha256').update(JSON.stringify(evidence)).digest('hex'),
    };
  }
}

function safeHttpsUrl(value: string, code: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error(code);
  return url;
}

async function boundedJson(response: Response, prefix: string): Promise<string> {
  const length = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(length) && length > 65_536) throw new Error(`${prefix}_RESPONSE_TOO_LARGE`);
  if (!(response.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) throw new Error(`${prefix}_RESPONSE_INVALID`);
  const raw = await response.text();
  if (Buffer.byteLength(raw, 'utf8') > 65_536) throw new Error(`${prefix}_RESPONSE_TOO_LARGE`);
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') throw new Error(`${prefix}_RESPONSE_INVALID`);
  return raw;
}
