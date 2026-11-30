import { createHash } from 'node:crypto';

import { fetchPinnedPublicUrl } from '../public-network-fetch.js';
import { requireProviderWebhookEvidence } from './provider-webhook-evidence.client.js';
import { BoundedRotationVerifierAdapter, hashRotationVerifierAccount } from './rotation-verifier.runtime.js';

import type { ProviderWebhookEvidenceClient } from './provider-webhook-evidence.client.js';
import type { RotationVerifierContext, RotationVerifierProbeEvidence } from './rotation-verifier.contracts.js';

type EvolutionInstance = { name?: unknown; instanceName?: unknown; instance?: { instanceName?: unknown } };

export class EvolutionRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'evolution-provider';
  readonly scope = 'evolution' as const;
  readonly componentKeys: readonly string[];
  readonly providerAccountHash: string;
  private readonly baseUrl: string;
  private readonly internalOrigin: boolean;

  constructor(
    private readonly env: Readonly<Record<string, string | undefined>>,
    private readonly webhookEvidence: ProviderWebhookEvidenceClient,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    super();
    this.componentKeys = ['EVOLUTION_API_KEY', 'EVOLUTION_WEBHOOK_SECRET'].filter((key) => Boolean(env[key]?.trim()));
    if (this.componentKeys.length === 0) throw new Error('EVOLUTION_PROVIDER_CREDENTIALS_REQUIRED');
    required(env, 'EVOLUTION_API_KEY');
    const target = evolutionTarget(env);
    this.baseUrl = target.baseUrl;
    this.internalOrigin = target.internalOrigin;
    this.providerAccountHash = hashRotationVerifierAccount(`evolution:${new URL(this.baseUrl).hostname}`);
  }

  protected async probe(signal: AbortSignal, context: RotationVerifierContext): Promise<RotationVerifierProbeEvidence> {
    const url = new URL('/instance/fetchInstances', `${this.baseUrl}/`);
    const init: RequestInit = {
      method: 'GET',
      headers: { apikey: required(this.env, 'EVOLUTION_API_KEY'), accept: 'application/json' },
      redirect: 'error',
      signal,
    };
    const response = this.internalOrigin
      ? await this.fetcher(url, init)
      : await fetchPinnedPublicUrl(url, init, this.fetcher);
    const instances = await boundedInstances(response);
    const configuredInstance = this.env.EVOLUTION_INSTANCE_DEFAULT?.trim();
    if (configuredInstance && !instances.some((instance) => instanceName(instance) === configuredInstance)) {
      throw new Error('EVOLUTION_INSTANCE_NOT_FOUND');
    }
    const webhookProof = this.env.EVOLUTION_WEBHOOK_SECRET?.trim()
      ? await requireProviderWebhookEvidence(this.webhookEvidence, 'evolution', ['EVOLUTION_WEBHOOK_SECRET'], context)
      : [];
    return {
      code: 'EVOLUTION_API_AND_WEBHOOK_VERIFIED',
      evidenceMaterialHash: createHash('sha256').update(JSON.stringify({
        hostHash: createHash('sha256').update(new URL(this.baseUrl).hostname).digest('hex'),
        instanceCount: instances.length,
        configuredInstanceHash: configuredInstance ? createHash('sha256').update(configuredInstance).digest('hex') : null,
        webhookProof,
      })).digest('hex'),
    };
  }
}

function evolutionTarget(env: Readonly<Record<string, string | undefined>>): { baseUrl: string; internalOrigin: boolean } {
  const raw = env.EVOLUTION_API_URL?.trim() || env.EVOLUTION_URL?.trim();
  if (!raw) throw new Error('EVOLUTION_CONFIGURATION_REQUIRED_EVOLUTION_API_URL');
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('EVOLUTION_API_URL_INVALID'); }
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new Error('EVOLUTION_API_URL_INVALID');
  }
  const origin = url.origin;
  if (url.protocol === 'http:') {
    const allowedOrigin = env.ROTATION_VERIFIER_EVOLUTION_INTERNAL_ORIGIN?.trim();
    if (!allowedOrigin || allowedOrigin !== origin || !/^[a-z0-9][a-z0-9-]{5,127}$/u.test(url.hostname)) {
      throw new Error('EVOLUTION_INTERNAL_ORIGIN_NOT_ALLOWLISTED');
    }
    return { baseUrl: origin, internalOrigin: true };
  }
  if (url.hostname.toLowerCase() === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1') {
    throw new Error('EVOLUTION_API_URL_INVALID');
  }
  return { baseUrl: origin, internalOrigin: false };
}

function required(env: Readonly<Record<string, string | undefined>>, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`EVOLUTION_CONFIGURATION_REQUIRED_${key}`);
  return value;
}

function instanceName(instance: EvolutionInstance): string | undefined {
  const value = instance.name ?? instance.instanceName ?? instance.instance?.instanceName;
  return typeof value === 'string' && value.trim() ? value : undefined;
}

async function boundedInstances(response: Response): Promise<EvolutionInstance[]> {
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    throw new Error('EVOLUTION_API_PROBE_REJECTED');
  }
  const raw = await response.text();
  if (Buffer.byteLength(raw, 'utf8') > 262_144) throw new Error('EVOLUTION_API_RESPONSE_TOO_LARGE');
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('EVOLUTION_API_RESPONSE_INVALID');
  return parsed.filter((entry): entry is EvolutionInstance => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry));
}
